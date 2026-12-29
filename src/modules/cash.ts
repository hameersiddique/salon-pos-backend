// Day-end cash closing. The counter counts the drawer; the system works out what it should hold since the last
// closing and keeps the difference on record. The latest closing can be voided and redone, and a super admin can
// correct what was counted; every correction is kept.
import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsInt, IsObject, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import { CurrentActor, Perms, type Actor } from '../common/auth';
import { assertInScope, scopeOf, workingBranch } from '../common/branch';
import { lockDrawer } from '../common/drawer';
import { FilterQuery, MAX_AMOUNT, Trim } from '../common/http';
import { Audit, Notifier, SettingsStore } from '../common/shared';
import { formatMoney } from '../core/money';
import { can } from '../core/permissions';
import type { CashClosing, CashClosingEdit, CashDrawer, CashFigures, Settings } from '../core/types';
import { addDays, dayKey, localToUtc } from '../core/util';

/** The payment method whose money goes into the drawer. */
const CASH = 'cash';

class CloseDto {
  /** The closing the person was shown as the last one, so two closings at once (or a double click) cannot both count. */
  @IsOptional() @IsUUID() previousId?: string | null;
  @IsInt() @Min(0) @Max(MAX_AMOUNT) counted: number;
  /** Cash taken out of the drawer at closing (to the bank or the owner). The rest stays for tomorrow. */
  @IsInt() @Min(0) @Max(MAX_AMOUNT) takenOut: number;
  /** Only before the first closing ever: the cash that was in the drawer at the start. */
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT) openingFloat?: number;
  @IsOptional() @IsObject() denominations?: Record<string, number>;
  @IsOptional() @Trim() @IsString() @MaxLength(500) note?: string;
}
class VoidDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(300) reason: string;
}
class EditDto {
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT) counted?: number;
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT) takenOut?: number;
  /** Sent with a new amount counted; left out, the old breakdown is dropped when the amount changes. */
  @IsOptional() @IsObject() denominations?: Record<string, number>;
  @IsOptional() @Trim() @IsString() @MaxLength(500) note?: string;
  @Trim() @IsString() @MinLength(1) @MaxLength(300) reason: string;
}

/** The counted side of a closing, as kept in its edit history. */
const counts = (c: CashClosing) => ({ counted: c.counted, difference: c.difference, takenOut: c.takenOut, kept: c.kept, note: c.note });

const toClosing = (r: any): CashClosing => ({
  id: r.id, from: new Date(r.period_from).toISOString(), closedAt: new Date(r.closed_at).toISOString(),
  branchId: r.branch_id, branchName: r.branch_name,
  openingFloat: Number(r.opening_float), cashSales: Number(r.cash_sales), cashRefunds: Number(r.cash_refunds),
  cashCancelled: Number(r.cash_cancelled), cashExpenses: Number(r.cash_expenses), expected: Number(r.expected),
  counted: Number(r.counted), difference: Number(r.difference), takenOut: Number(r.taken_out), kept: Number(r.kept),
  otherMethods: r.other_methods, salesCount: r.sales_count, denominations: r.denominations, note: r.note,
  closedByName: r.closed_by_name, voided: r.voided, voidReason: r.void_reason, voidedByName: r.voided_by_name,
  editCount: r.edit_count ?? 0,
});
const SELECT = `SELECT c.*, b.name AS branch_name,
  (SELECT count(*)::int FROM cash_closing_edits e WHERE e.closing_id = c.id) AS edit_count
  FROM cash_closings c JOIN branches b ON b.id = c.branch_id`;

/** Counted notes and coins: positive whole counts of positive values, adding up to the amount counted. */
function cleanDenominations(input: Record<string, number> | undefined, counted: number) {
  if (!input) return {};
  const entries = Object.entries(input).filter(([, n]) => n !== 0);
  if (entries.length > 30) throw new BadRequestException('Too many kinds of notes and coins.');
  let sum = 0;
  for (const [value, n] of entries) {
    if (!/^\d{1,12}$/.test(value) || Number(value) <= 0 || !Number.isInteger(n) || n < 0 || n > 100_000) {
      throw new BadRequestException('Each note or coin count must be a whole number.');
    }
    sum += Number(value) * n;
  }
  if (entries.length && sum !== counted) throw new BadRequestException('The notes and coins do not add up to the amount counted.');
  return Object.fromEntries(entries);
}

@Injectable()
export class CashService {
  constructor(
    @InjectDataSource() private readonly db: DataSource, private readonly audit: Audit,
    private readonly notifier: Notifier, private readonly settings: SettingsStore,
  ) {}

  /** "Branch name: " at the start of a message, once the salon has more than one branch. */
  private async at(branchName: string) {
    const [{ n }] = await this.db.query('SELECT count(*)::int AS n FROM branches');
    return n > 1 ? `${branchName}: ` : '';
  }

  private async latest(m: EntityManager, branchId: string) {
    const [row] = await m.query('SELECT * FROM cash_closings WHERE branch_id = $1 AND NOT voided ORDER BY closed_at DESC LIMIT 1', [branchId]);
    return row ?? null;
  }

  /** Where the current period starts: the last closing, or the start of today before the first one. */
  private async period(m: EntityManager, settings: Settings, branchId: string) {
    const last = await this.latest(m, branchId);
    if (last) return { last, from: new Date(last.closed_at), openingFloat: Number(last.kept) };
    return { last: null, from: new Date(localToUtc(dayKey(new Date(), settings.timezone), '00:00', settings.timezone)), openingFloat: null };
  }

  /** Cash in and out between two moments (after `from`, up to and including `to`). */
  private async figures(m: EntityManager, settings: Settings, branchId: string, from: Date, to: Date, openingFloat: number): Promise<CashFigures> {
    const range = [from, to, branchId];
    // Refunds and cancellations belong to the branch of the sale they pay back.
    const [sales] = await m.query(
      `SELECT coalesce(sum(p.amount), 0) AS amount, count(*)::int AS n FROM transactions t JOIN payments p ON p.transaction_id = t.id
       WHERE p.method = '${CASH}' AND t.branch_id = $3 AND t.created_at > $1 AND t.created_at <= $2`, range);
    const [refunds] = await m.query(
      `SELECT coalesce(sum(r.amount), 0) AS amount FROM refunds r JOIN payments p ON p.transaction_id = r.transaction_id
       JOIN transactions t ON t.id = r.transaction_id
       WHERE p.method = '${CASH}' AND t.branch_id = $3 AND r.created_at > $1 AND r.created_at <= $2`, range);
    const [cancelled] = await m.query(
      `SELECT coalesce(sum(p.amount), 0) AS amount FROM transactions t JOIN payments p ON p.transaction_id = t.id
       WHERE p.method = '${CASH}' AND t.branch_id = $3 AND t.cancelled_at > $1 AND t.cancelled_at <= $2`, range);
    const [expenses] = await m.query(
      'SELECT coalesce(sum(amount), 0) AS amount FROM expenses WHERE paid_from_drawer AND NOT voided AND branch_id = $3 AND created_at > $1 AND created_at <= $2', range);
    const others: { method: string; amount: string }[] = await m.query(
      `SELECT method, sum(amount) AS amount FROM (
         SELECT p.method, p.amount FROM transactions t JOIN payments p ON p.transaction_id = t.id
           WHERE t.branch_id = $3 AND t.created_at > $1 AND t.created_at <= $2
         UNION ALL SELECT p.method, -r.amount FROM refunds r JOIN payments p ON p.transaction_id = r.transaction_id JOIN transactions t ON t.id = r.transaction_id
           WHERE t.branch_id = $3 AND r.created_at > $1 AND r.created_at <= $2
         UNION ALL SELECT p.method, -p.amount FROM transactions t JOIN payments p ON p.transaction_id = t.id
           WHERE t.branch_id = $3 AND t.cancelled_at > $1 AND t.cancelled_at <= $2
       ) x WHERE method <> '${CASH}' GROUP BY method ORDER BY method`, range);
    const [count] = await m.query(
      'SELECT count(*)::int AS n FROM transactions WHERE branch_id = $3 AND created_at > $1 AND created_at <= $2', range);

    const f = {
      openingFloat, cashSales: Number(sales.amount), cashRefunds: Number(refunds.amount),
      cashCancelled: Number(cancelled.amount), cashExpenses: Number(expenses.amount),
    };
    return {
      ...f,
      expected: f.openingFloat + f.cashSales - f.cashRefunds - f.cashCancelled - f.cashExpenses,
      otherMethods: others.map((o) => ({
        method: o.method, name: settings.paymentMethods.find((p) => p.code === o.method)?.name ?? o.method, amount: Number(o.amount),
      })),
      salesCount: count.n,
    };
  }

  async drawer(actor: Actor): Promise<CashDrawer> {
    const branchId = workingBranch(actor);
    const settings = await this.settings.get();
    const m = this.db.manager;
    const { last, from, openingFloat } = await this.period(m, settings, branchId);
    const drawer: CashDrawer = {
      branchId, branchName: actor.branches.find((b) => b.id === branchId)!.name,
      previousId: last?.id ?? null, from: from.toISOString(), needsOpeningFloat: !last,
    };
    if (can(actor, 'cash.view')) drawer.figures = await this.figures(m, settings, branchId, from, new Date(), openingFloat ?? 0);
    return drawer;
  }

  async close(actor: Actor, dto: CloseDto) {
    if (dto.takenOut > dto.counted) throw new BadRequestException('You cannot take out more cash than you counted.');
    const denominations = cleanDenominations(dto.denominations, dto.counted);
    const branchId = workingBranch(actor);
    const settings = await this.settings.get();
    const closing = await this.db.transaction(async (m) => {
      const closedAt = await lockDrawer(m);
      const { last, from, openingFloat } = await this.period(m, settings, branchId);
      if ((last?.id ?? null) !== (dto.previousId ?? null)) {
        throw new ConflictException('The drawer was closed by someone else in the meantime. Reload and count again.');
      }
      const opening = openingFloat ?? dto.openingFloat;
      if (opening === undefined) throw new BadRequestException('Enter the cash that was in the drawer at the start.');
      const f = await this.figures(m, settings, branchId, from, closedAt, opening);
      const [row] = await m.query(
        `INSERT INTO cash_closings (previous_id, period_from, closed_at, opening_float, cash_sales, cash_refunds, cash_cancelled, cash_expenses,
           expected, counted, difference, taken_out, kept, other_methods, sales_count, denominations, note, closed_by, closed_by_name, branch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
        [last?.id ?? null, from, closedAt, f.openingFloat, f.cashSales, f.cashRefunds, f.cashCancelled, f.cashExpenses,
          f.expected, dto.counted, dto.counted - f.expected, dto.takenOut, dto.counted - dto.takenOut,
          JSON.stringify(f.otherMethods), f.salesCount, JSON.stringify(denominations), dto.note ?? '', actor.id, actor.name, branchId]);
      const saved = await this.get(row.id, m);
      await this.audit.log(actor, 'cash', 'close', saved.id, undefined,
        { expected: saved.expected, counted: saved.counted, difference: saved.difference, takenOut: saved.takenOut, kept: saved.kept }, m);
      return saved;
    }).catch((error) => {
      // Someone else's closing got saved first.
      if (error?.code === '23505') throw new ConflictException('The drawer was closed by someone else in the meantime. Reload and count again.');
      throw error;
    });

    if (closing.difference !== 0) {
      const money = (v: number) => formatMoney(Math.abs(v), settings.currency, settings.precision);
      await this.notifier.push('admin', closing.difference < 0 ? 'Cash short at closing' : 'Cash over at closing',
        `${await this.at(closing.branchName)}${money(closing.difference)} ${closing.difference < 0 ? 'short' : 'over'}, counted by ${actor.name}`, 'cash.view', branchId);
    }
    return this.shown(actor, closing);
  }

  /** People doing a blind count see what they entered, not what the drawer should have held. */
  private shown(actor: Actor, c: CashClosing) {
    if (can(actor, 'cash.view')) return c;
    const { id, from, closedAt, counted, takenOut, kept, closedByName, branchId, branchName } = c;
    return { id, from, closedAt, counted, takenOut, kept, closedByName, branchId, branchName };
  }

  async list(actor: Actor, q: FilterQuery) {
    const { timezone } = await this.settings.get();
    const to = q.to ?? dayKey(new Date(), timezone);
    const from = q.from ?? addDays(to, -29);
    const rows = await this.db.query(`${SELECT} WHERE c.closed_at >= $1 AND c.closed_at < $2 AND c.branch_id = ANY($3) ORDER BY c.closed_at DESC`,
      [localToUtc(from, '00:00', timezone), localToUtc(addDays(to, 1), '00:00', timezone), scopeOf(actor)]);
    return rows.map(toClosing);
  }

  async get(id: string, m: EntityManager = this.db.manager, actor?: Actor): Promise<CashClosing> {
    const [row] = await m.query(`${SELECT} WHERE c.id = $1`, [id]);
    if (!row) throw new NotFoundException('Cash closing not found.');
    if (actor) assertInScope(actor, row.branch_id, 'Cash closing');
    const edits = await m.query('SELECT * FROM cash_closing_edits WHERE closing_id = $1 ORDER BY created_at', [id]);
    return {
      ...toClosing(row),
      edits: edits.map((e: any): CashClosingEdit => ({
        at: new Date(e.created_at).toISOString(), byName: e.by_name, reason: e.reason, before: e.before, after: e.after,
      })),
    };
  }

  /** A super admin corrects what was counted. What the drawer should have held is never changed. */
  async edit(actor: Actor, id: string, dto: EditDto) {
    if (!actor.isSuperAdmin) throw new ForbiddenException('Only a super admin can correct a cash closing.');
    const settings = await this.settings.get();
    const after = await this.db.transaction(async (m) => {
      await lockDrawer(m);
      const before = await this.get(id, m, actor);
      if (before.voided) throw new ConflictException('A voided closing cannot be corrected.');
      const counted = dto.counted ?? before.counted;
      const takenOut = dto.takenOut ?? before.takenOut;
      if (takenOut > counted) throw new BadRequestException('You cannot take out more cash than was counted.');
      const kept = counted - takenOut;
      if (kept !== before.kept && (await this.latest(m, before.branchId))?.id !== id) {
        throw new ConflictException('The next closing started from the cash left by this one, so the cash left cannot change. Correct the amount taken out together with the amount counted, or fix the latest closing instead.');
      }
      const denominations = dto.denominations !== undefined ? cleanDenominations(dto.denominations, counted)
        : counted === before.counted ? before.denominations : {};
      const note = dto.note ?? before.note;
      if (counted === before.counted && takenOut === before.takenOut && note === before.note
        && JSON.stringify(denominations) === JSON.stringify(before.denominations)) {
        throw new BadRequestException('Nothing was changed.');
      }
      // Tells the database guard that this transaction records the correction below.
      await m.query("SELECT set_config('salon.cash_closing_edit', $1, true)", [id]);
      await m.query(
        'UPDATE cash_closings SET counted = $1, difference = $1 - expected, taken_out = $2, kept = $3, denominations = $4, note = $5 WHERE id = $6',
        [counted, takenOut, kept, JSON.stringify(denominations), note, id]);
      const saved = await this.get(id, m);
      await m.query('INSERT INTO cash_closing_edits (closing_id, before, after, reason, by_user_id, by_name) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, JSON.stringify(counts(before)), JSON.stringify(counts(saved)), dto.reason, actor.id, actor.name]);
      await this.audit.log(actor, 'cash', 'edit', id, counts(before), { ...counts(saved), reason: dto.reason }, m);
      return this.get(id, m);
    });
    const money = (v: number) => formatMoney(v, settings.currency, settings.precision);
    await this.notifier.push('admin', 'Cash closing corrected',
      `${await this.at(after.branchName)}By ${actor.name}: counted ${money(after.counted)}, difference ${money(after.difference)}. ${dto.reason}`, 'cash.view', after.branchId);
    return after;
  }

  async void(actor: Actor, id: string, dto: VoidDto) {
    const closing = await this.db.transaction(async (m) => {
      await lockDrawer(m);
      const [row] = await m.query('SELECT * FROM cash_closings WHERE id = $1', [id]);
      if (!row) throw new NotFoundException('Cash closing not found.');
      assertInScope(actor, row.branch_id, 'Cash closing');
      if (row.voided) throw new ConflictException('This closing is already voided.');
      const last = await this.latest(m, row.branch_id);
      // The next closing started from this one's cash, so only the newest can be undone.
      if (last.id !== id) throw new ConflictException('Only the latest closing can be voided. Void the later ones first.');
      await m.query('UPDATE cash_closings SET voided = true, void_reason = $1, voided_by_name = $2, voided_at = now() WHERE id = $3',
        [dto.reason, actor.name, id]);
      await this.audit.log(actor, 'cash', 'void', id, { voided: false }, { voided: true, reason: dto.reason }, m);
      return this.get(id, m);
    });
    await this.notifier.push('admin', 'Cash closing voided', `${await this.at(closing.branchName)}By ${actor.name}: ${dto.reason}`, 'cash.view', closing.branchId);
    return closing;
  }
}

@Controller('cash')
class CashController {
  constructor(private readonly cash: CashService) {}
  @Perms('cash.close', 'cash.view') @Get('drawer') drawer(@CurrentActor() a: Actor) { return this.cash.drawer(a); }
  @Perms('cash.close') @Post('closings') close(@CurrentActor() a: Actor, @Body() dto: CloseDto) { return this.cash.close(a, dto); }
  @Perms('cash.view') @Get('closings') list(@CurrentActor() a: Actor, @Query() q: FilterQuery) { return this.cash.list(a, q); }
  @Perms('cash.view') @Get('closings/:id') get(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.cash.get(id, undefined, a); }
  /** Super admins only; checked in the service. */
  @Perms('cash.view') @Patch('closings/:id') edit(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: EditDto) {
    return this.cash.edit(a, id, dto);
  }
  @Perms('cash.void') @Post('closings/:id/void') @HttpCode(200) void(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: VoidDto) {
    return this.cash.void(a, id, dto);
  }
}

@Module({ controllers: [CashController], providers: [CashService] })
export class CashModule {}
