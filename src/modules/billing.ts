// Billing: the server prices every bill itself, saves it once, and never edits it afterwards.
import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { createHash } from 'node:crypto';
import { DataSource, type EntityManager } from 'typeorm';
import { CurrentActor, Perms, type Actor } from '../common/auth';
import { FilterQuery, MAX_AMOUNT, pageOf, Trim } from '../common/http';
import { assertInScope, scopeOf, workingBranch } from '../common/branch';
import { drawerMoment } from '../common/drawer';
import { Audit, Notifier, SettingsStore } from '../common/shared';
import { formatMoney } from '../core/money';
import { canRedeem, earnsStamp, isLoyaltyOn } from '../core/loyalty';
import { can } from '../core/permissions';
import { buildQuote } from '../core/pricing';
import type { Customer, Quote, Transaction } from '../core/types';
import { addDays, dayKey, localToUtc } from '../core/util';
import { CustomerRow } from '../database/entities';
import { CatalogModule, CatalogService } from './catalog';
import { toCustomer } from './customers';
import { TransactionStore } from './transaction-store';

class CartItemDto {
  @IsIn(['service', 'deal']) type: 'service' | 'deal';
  @IsUUID() id: string;
  @IsInt() @Min(1) @Max(99) quantity: number;
}
class ManualDiscountDto {
  @IsIn(['fixed', 'percent']) type: 'fixed' | 'percent';
  @IsInt() @Min(0) @Max(MAX_AMOUNT) value: number;
  @Trim() @IsString() @MaxLength(300) reason: string;
}
export class QuoteDto {
  @IsOptional() @IsUUID() customerId?: string | null;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => CartItemDto) items: CartItemDto[];
  @IsOptional() @ValidateNested() @Type(() => ManualDiscountDto) manualDiscount?: ManualDiscountDto | null;
  /** Use the customer's loyalty stamps for the free reward service. */
  @IsOptional() @IsBoolean() redeemLoyalty?: boolean;
}
export class CreateTransactionDto extends QuoteDto {
  @IsString() @MinLength(8) @MaxLength(100) idempotencyKey: string;
  @IsString() @MaxLength(50) paymentMethod: string;
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT) amountReceived?: number;
  @IsOptional() @Trim() @IsString() @MaxLength(100) reference?: string;
  @IsInt() @Min(0) expectedTotal: number;
  /** Who did the service. Left out: the signed-in user's own staff profile. Null: nobody chosen. */
  @IsOptional() @IsUUID() servedByStaffId?: string | null;
}
class RefundDto {
  @IsInt() @Min(1) @Max(MAX_AMOUNT) amount: number;
  @Trim() @IsString() @MinLength(1) @MaxLength(300) reason: string;
}
class CancelDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(300) reason: string;
}

/** A retried request must describe exactly the same bill as the first one. */
const fingerprint = (dto: CreateTransactionDto) => createHash('sha256').update(JSON.stringify([
  dto.customerId ?? null, dto.items.map((i) => [i.type, i.id, i.quantity]),
  dto.manualDiscount?.value ? [dto.manualDiscount.type, dto.manualDiscount.value, dto.manualDiscount.reason] : null,
  dto.paymentMethod, dto.amountReceived ?? null, dto.reference ?? '', dto.expectedTotal,
  dto.servedByStaffId === undefined ? 'self' : dto.servedByStaffId, !!dto.redeemLoyalty,
])).digest('hex');

@Injectable()
export class BillingService {
  constructor(
    @InjectDataSource() private readonly db: DataSource, private readonly audit: Audit, private readonly notifier: Notifier,
    private readonly settings: SettingsStore, private readonly catalog: CatalogService, private readonly store: TransactionStore,
  ) {}

  private async priceBill(actor: Actor, dto: QuoteDto, m: EntityManager) {
    let customer: Customer | null = null;
    if (dto.customerId) {
      const row = await m.findOneBy(CustomerRow, { id: dto.customerId });
      if (!row) throw new NotFoundException('Customer not found.');
      if (row.status === 'blocked') throw new ForbiddenException('This customer is blocked.');
      customer = toCustomer(row);
    }
    const manual = dto.manualDiscount?.value ? dto.manualDiscount : null;
    if (manual) {
      if (!can(actor, 'discounts.override')) throw new ForbiddenException('You do not have permission to give manual discounts.');
      if (!manual.reason) throw new BadRequestException('A reason for the manual discount is required.');
    }
    const settings = await this.settings.get(m);
    const services = await this.catalog.services(m);
    const deals = await this.catalog.deals(m);
    const rules = can(actor, 'discounts.apply') ? await this.catalog.rules(m) : [];
    let redeem: string | null = null;
    if (dto.redeemLoyalty) {
      if (!isLoyaltyOn(settings.loyalty)) throw new BadRequestException('The loyalty stamp card is switched off.');
      if (!customer) throw new BadRequestException('Choose the customer to use their stamps.');
      if (!canRedeem(settings.loyalty, customer.stamps)) {
        throw new BadRequestException(`${customer.name} has ${customer.stamps} of ${settings.loyalty.stampsRequired} stamps, not enough for the reward yet.`);
      }
      redeem = settings.loyalty.rewardServiceId;
    }
    const quote: Quote = buildQuote({
      items: dto.items, services, deals, rules, customer, manual, settings, today: dayKey(new Date(), settings.timezone), redeem,
    });
    await this.checkUsage(dto, deals, customer, m);
    return { customer, quote, settings, rules };
  }

  /** Deals can be limited in total and per customer. Cancelled bills do not count. */
  private async checkUsage(dto: QuoteDto, deals: Awaited<ReturnType<CatalogService['deals']>>, customer: Customer | null, m: EntityManager) {
    for (const id of new Set(dto.items.filter((i) => i.type === 'deal').map((i) => i.id))) {
      const deal = deals.find((d) => d.id === id);
      if (!deal || (deal.maxTotalUses === null && deal.maxUsesPerCustomer === null)) continue;
      const asked = dto.items.filter((i) => i.type === 'deal' && i.id === id).reduce((a, i) => a + i.quantity, 0);
      const [used] = await m.query(
        `SELECT coalesce(sum(i.quantity), 0)::int AS total,
                coalesce(sum(i.quantity) FILTER (WHERE t.customer_id = $2), 0)::int AS mine
         FROM transaction_items i JOIN transactions t ON t.id = i.transaction_id
         WHERE i.type = 'deal' AND i.ref_id = $1 AND t.status <> 'cancelled'`, [id, customer?.id ?? null]);
      if (deal.maxTotalUses !== null && used.total + asked > deal.maxTotalUses) throw new ConflictException(`"${deal.name}" has reached its usage limit.`);
      if (deal.maxUsesPerCustomer !== null && (customer ? used.mine : 0) + asked > deal.maxUsesPerCustomer) {
        throw new ConflictException(`This customer has already used "${deal.name}" the allowed number of times.`);
      }
    }
  }

  /** The staff member credited with doing the service. Choosing someone else needs its own permission. */
  private async servedBy(actor: Actor, requested: string | null | undefined, m: EntityManager) {
    if (requested !== undefined && requested !== actor.staffId && !can(actor, 'transactions.served_by')) {
      throw new ForbiddenException('You do not have permission to choose who served the sale.');
    }
    const id = requested === undefined ? actor.staffId : requested;
    if (!id) return { id: null, name: actor.name };
    const [row] = await m.query('SELECT id, name, status FROM staff WHERE id = $1', [id]);
    if (!row) throw new NotFoundException('The staff member who served was not found.');
    if (row.status !== 'active') throw new BadRequestException(`${row.name} is not an active staff member.`);
    return { id: row.id as string, name: row.name as string };
  }

  async quote(actor: Actor, dto: QuoteDto) {
    return (await this.priceBill(actor, dto, this.db.manager)).quote;
  }

  async create(actor: Actor, dto: CreateTransactionDto): Promise<Transaction> {
    const branchId = workingBranch(actor);
    const hash = fingerprint(dto);
    const result = await this.db.transaction('READ COMMITTED', async (m) => {
      // Two copies of the same request wait for each other here, so only one bill is ever saved.
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [dto.idempotencyKey]);
      const [existing] = await m.query('SELECT id, request_hash, staff_user_id FROM transactions WHERE idempotency_key = $1', [dto.idempotencyKey]);
      if (existing) {
        if (existing.request_hash !== hash || existing.staff_user_id !== actor.id) throw new ConflictException('This request was already used for a different bill.');
        return { id: existing.id as string, created: false as const };
      }
      if (!dto.customerId) throw new BadRequestException('Register the customer before completing the transaction.');
      // Lock the customer (visit-based discounts) and any limited deals before pricing.
      await m.query('SELECT 1 FROM customers WHERE id = $1 FOR UPDATE', [dto.customerId]);
      const dealIds = [...new Set(dto.items.filter((i) => i.type === 'deal').map((i) => i.id))].sort();
      if (dealIds.length) await m.query('SELECT 1 FROM deals WHERE id = ANY($1) ORDER BY id FOR UPDATE', [dealIds]);

      const { customer, quote, settings, rules } = await this.priceBill(actor, dto, m);
      if (dto.expectedTotal !== quote.total) throw new ConflictException('Prices changed since the bill was shown. Review the new total.');
      const method = settings.paymentMethods.find((p) => p.code === dto.paymentMethod && p.active);
      if (!method) throw new BadRequestException('Choose a payment method.');
      const received = dto.amountReceived ?? quote.total;
      if (received < quote.total) throw new BadRequestException('The amount received is less than the total.');

      const [{ n }] = await m.query("SELECT nextval('receipt_seq')::int AS n");
      const number = `TXN-${dayKey(new Date(), settings.timezone).replace(/-/g, '')}-${String(n).padStart(5, '0')}`;
      const receiptNo = `R-${String(n).padStart(6, '0')}`;
      const manualReason = quote.manualDiscount ? dto.manualDiscount!.reason : '';
      const served = await this.servedBy(actor, dto.servedByStaffId, m);
      // The stamp card: using the reward spends the stamps; any other qualifying visit adds one.
      const program = settings.loyalty;
      const loyaltyOn = isLoyaltyOn(program);
      const used = quote.loyaltyDiscount > 0 ? program.stampsRequired : 0;
      const earned = loyaltyOn && earnsStamp(program, quote.lines, used > 0);
      const stampsAfter = loyaltyOn ? customer!.stamps - used + (earned ? 1 : 0) : null;
      const at = await drawerMoment(m);
      const [{ id }] = await m.query(
        `INSERT INTO transactions (number, idempotency_key, request_hash, customer_id, customer_name, customer_phone, staff_user_id, staff_name,
           served_by_staff_id, served_by_name,
           subtotal, deal_discount, customer_discount, manual_discount, customer_rule_id, customer_rule_name, discount_order,
           tax, tax_rate, tax_inclusive, total, status, manual_reason, created_at,
           loyalty_discount, loyalty_reward_name, loyalty_stamps_after, loyalty_required, loyalty_earned, loyalty_used, branch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,'completed',$22,$23,$24,$25,$26,$27,$28,$29,$30)
         RETURNING id`,
        [number, dto.idempotencyKey, hash, customer!.id, customer!.name, customer!.phone, actor.id, actor.name, served.id, served.name,
          quote.subtotal, quote.dealDiscount, quote.customerDiscount, quote.manualDiscount, quote.customerRuleId, quote.customerRuleName,
          quote.discountOrder, quote.tax, quote.taxRate, quote.taxInclusive, quote.total, manualReason, at,
          quote.loyaltyDiscount, quote.loyaltyRewardName, stampsAfter, loyaltyOn ? program.stampsRequired : null, earned, used, branchId]);

      for (const [position, line] of quote.lines.entries()) {
        await m.query(
          `INSERT INTO transaction_items (transaction_id, position, type, ref_id, name, quantity, unit_price, original, deal_discount, loyalty_discount, net, components)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [id, position, line.type, line.refId, line.name, line.quantity, line.unitPrice, line.original, line.dealDiscount, line.loyaltyDiscount,
            line.net, JSON.stringify(line.components)]);
      }

      // How each discount was worked out, kept with the bill.
      const rule = rules.find((r) => r.id === quote.customerRuleId);
      const discounts = [
        { kind: 'deal', amount: quote.dealDiscount, ruleId: null, ruleName: null, reason: null,
          details: { lines: quote.lines.filter((l) => l.dealDiscount > 0).map((l) => ({ deal: l.name, original: l.original, discount: l.dealDiscount })) } },
        { kind: 'customer', amount: quote.customerDiscount, ruleId: quote.customerRuleId, ruleName: quote.customerRuleName, reason: null,
          details: { rule, order: quote.discountOrder, subtotal: quote.subtotal, visitNumber: customer!.totalVisits + 1, spentBefore: customer!.totalSpent } },
        { kind: 'loyalty', amount: quote.loyaltyDiscount, ruleId: null, ruleName: quote.loyaltyRewardName, reason: null,
          details: { stampsUsed: used } },
        { kind: 'manual', amount: quote.manualDiscount, ruleId: null, ruleName: null, reason: manualReason,
          details: { type: dto.manualDiscount?.type, value: dto.manualDiscount?.value } },
      ];
      for (const d of discounts.filter((x) => x.amount > 0)) {
        await m.query(
          `INSERT INTO transaction_discounts (transaction_id, kind, amount, rule_id, rule_name, details, applied_by, applied_by_name, reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [id, d.kind, d.amount, d.ruleId, d.ruleName, JSON.stringify(d.details), actor.id, actor.name, d.reason]);
      }

      await m.query(
        `INSERT INTO payments (transaction_id, method, amount, amount_received, change, reference, status)
         VALUES ($1,$2,$3,$4,$5,$6,'paid')`,
        [id, method.code, quote.total, received, received - quote.total, dto.reference ?? '']);
      await m.query('INSERT INTO receipts (transaction_id, receipt_no) VALUES ($1,$2)', [id, receiptNo]);
      await m.query(
        'UPDATE customers SET total_visits = total_visits + 1, total_spent = total_spent + $1, last_visit_at = now(), loyalty_stamps = loyalty_stamps + $3 WHERE id = $2',
        [quote.total, customer!.id, (earned ? 1 : 0) - used]);
      const stamp = (change: number, kind: string, reason: string) => m.query(
        'INSERT INTO loyalty_stamps (customer_id, transaction_id, change, kind, reason, by_user_id, by_name, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [customer!.id, id, change, kind, reason, actor.id, actor.name, at]);
      if (used) await stamp(-used, 'redeem', `Free ${quote.loyaltyRewardName}`);
      if (earned) await stamp(1, 'earn', '');
      await this.audit.log(actor, 'transactions', 'create', id, undefined,
        { number, total: quote.total, customerDiscount: quote.customerDiscount, manualDiscount: quote.manualDiscount, manualReason, servedBy: served.name,
          ...(loyaltyOn ? { stampsUsed: used, stampEarned: earned, stampsAfter } : {}) }, m);
      return { id: id as string, created: true as const, receiptNo, customerName: customer!.name, total: quote.total, settings, branchId };
    });

    if (result.created) {
      const { settings } = result;
      await this.notifier.push('transaction', 'Transaction completed',
        `${result.receiptNo} for ${result.customerName}: ${formatMoney(result.total, settings.currency, settings.precision)}`, 'transactions.view', result.branchId);
    }
    return (await this.store.get(result.id))!;
  }

  async list(actor: Actor, q: FilterQuery) {
    const { page, pageSize, skip } = pageOf(q);
    const { timezone } = await this.settings.get();
    const today = dayKey(new Date(), timezone);
    const to = q.to ?? today;
    const from = q.from ?? addDays(to, -29);
    const where = {
      from: localToUtc(from, '00:00', timezone), until: localToUtc(addDays(to, 1), '00:00', timezone),
      staffUserId: q.staffUserId, servedById: q.servedById, method: q.method, status: q.status, serviceId: q.serviceId, dealId: q.dealId,
      customerId: q.customerId, search: q.search?.trim() || undefined, branchIds: scopeOf(actor),
    };
    const [items, total] = await Promise.all([
      this.store.load(where, { limit: pageSize, offset: skip, ascending: q.order === 'asc' }), this.store.count(where),
    ]);
    return { items, total, page, pageSize };
  }

  /** Someone who may only create bills can reopen their own, to print the receipt. */
  async open(actor: Actor, id: string): Promise<Transaction> {
    const tx = await this.store.get(id);
    if (!tx) throw new NotFoundException('Transaction not found.');
    assertInScope(actor, tx.branchId, 'Transaction');
    if (!can(actor, 'transactions.view') && tx.staffUserId !== actor.id) throw new ForbiddenException('You can only open receipts you created.');
    return tx;
  }

  async print(actor: Actor, id: string) {
    await this.open(actor, id);
    return this.db.transaction(async (m) => {
      await m.query('INSERT INTO receipt_prints (transaction_id, user_id, user_name) VALUES ($1,$2,$3)', [id, actor.id, actor.name]);
      await m.query('UPDATE receipts SET print_count = print_count + 1 WHERE transaction_id = $1', [id]);
      const [{ print_count: printCount }] = await m.query('SELECT print_count FROM receipts WHERE transaction_id = $1', [id]);
      await this.audit.log(actor, 'receipts', printCount > 1 ? 'reprint' : 'print', id, undefined, { printCount }, m);
      return { printCount };
    });
  }

  /** The receipt picture was handed to WhatsApp for the customer. The portal cannot see whether it was sent. */
  async sent(actor: Actor, id: string) {
    const tx = await this.open(actor, id);
    if (!tx.customerPhone) throw new BadRequestException('This customer has no phone number.');
    return this.db.transaction(async (m) => {
      await m.query("INSERT INTO receipt_prints (transaction_id, user_id, user_name, channel) VALUES ($1,$2,$3,'whatsapp')", [id, actor.id, actor.name]);
      const [{ sent_count: sentCount }] = await m.query(
        'UPDATE receipts SET sent_count = sent_count + 1 WHERE transaction_id = $1 RETURNING sent_count', [id]).then(([rows]) => rows);
      await this.audit.log(actor, 'receipts', 'whatsapp', id, undefined, { sentCount, to: tx.customerPhone }, m);
      return { sentCount };
    });
  }

  /**
   * A cancelled sale gives back the stamps it used and takes back the stamp it added. Stamps already spent since are
   * not clawed back below zero. Refunds leave the stamps as they are.
   */
  private async reverseStamps(actor: Actor, id: string, customerId: string, number: string, at: Date, m: EntityManager) {
    const [{ net }] = await m.query('SELECT coalesce(sum(change), 0)::int AS net FROM loyalty_stamps WHERE transaction_id = $1', [id]);
    if (!net) return;
    const [{ loyalty_stamps: balance }] = await m.query('SELECT loyalty_stamps FROM customers WHERE id = $1 FOR UPDATE', [customerId]);
    const change = net > 0 ? -Math.min(net, balance) : -net;
    if (!change) return;
    await m.query('UPDATE customers SET loyalty_stamps = loyalty_stamps + $1 WHERE id = $2', [change, customerId]);
    await m.query(
      `INSERT INTO loyalty_stamps (customer_id, transaction_id, change, kind, reason, by_user_id, by_name, created_at)
       VALUES ($1,$2,$3,'reverse',$4,$5,$6,$7)`, [customerId, id, change, `Sale ${number} cancelled`, actor.id, actor.name, at]);
  }

  /** Lock the bill so two refunds cannot both pass the "enough left to refund" check. */
  private async lockBill(actor: Actor, id: string, m: EntityManager) {
    const [row] = await m.query('SELECT status, total, refunded, customer_id, number, branch_id FROM transactions WHERE id = $1 FOR UPDATE', [id]);
    if (!row) throw new NotFoundException('Transaction not found.');
    assertInScope(actor, row.branch_id, 'Transaction');
    return {
      status: row.status as Transaction['status'], total: Number(row.total), refunded: Number(row.refunded),
      customerId: row.customer_id as string, number: row.number as string, branchId: row.branch_id as string,
    };
  }

  async refund(actor: Actor, id: string, dto: RefundDto) {
    const bill = await this.db.transaction(async (m) => {
      const bill = await this.lockBill(actor, id, m);
      if (bill.status === 'cancelled') throw new ConflictException('This transaction is cancelled.');
      if (dto.amount > bill.total - bill.refunded) throw new BadRequestException('The refund is larger than the amount still paid.');
      const repeat = await m.query(
        "SELECT 1 FROM refunds WHERE transaction_id = $1 AND amount = $2 AND reason = $3 AND by_user_id = $4 AND created_at > now() - interval '10 seconds'",
        [id, dto.amount, dto.reason, actor.id]);
      if (repeat.length) throw new ConflictException('This refund was just recorded.');
      const at = await drawerMoment(m);
      await m.query('INSERT INTO refunds (transaction_id, amount, reason, by_user_id, by_name, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, dto.amount, dto.reason, actor.id, actor.name, at]);
      const refunded = bill.refunded + dto.amount;
      const status = refunded === bill.total ? 'refunded' : 'partially_refunded';
      await m.query('UPDATE transactions SET refunded = $1, status = $2 WHERE id = $3', [refunded, status, id]);
      await m.query('UPDATE payments SET status = $1 WHERE transaction_id = $2', [status, id]);
      await m.query('UPDATE customers SET total_spent = greatest(0, total_spent - $1) WHERE id = $2', [dto.amount, bill.customerId]);
      await this.audit.log(actor, 'transactions', 'refund', id, { refunded: bill.refunded, status: bill.status }, { refunded, status, amount: dto.amount, reason: dto.reason }, m);
      return bill;
    });
    await this.notifier.push('admin', 'Refund recorded', `${bill.number}, by ${actor.name}`, 'transactions.refund', bill.branchId);
    return (await this.store.get(id))!;
  }

  async cancel(actor: Actor, id: string, dto: CancelDto) {
    const bill = await this.db.transaction(async (m) => {
      const bill = await this.lockBill(actor, id, m);
      if (bill.status !== 'completed') throw new ConflictException('Only a completed transaction with no refunds can be cancelled.');
      const at = await drawerMoment(m);
      await m.query("UPDATE transactions SET status = 'cancelled', cancel_reason = $1, cancelled_at = $3 WHERE id = $2", [dto.reason, id, at]);
      await m.query("UPDATE payments SET status = 'voided' WHERE transaction_id = $1", [id]);
      await m.query(
        `UPDATE customers SET total_visits = greatest(0, total_visits - 1), total_spent = greatest(0, total_spent - $1),
           last_visit_at = (SELECT max(created_at) FROM transactions WHERE customer_id = $2 AND status <> 'cancelled')
         WHERE id = $2`, [bill.total, bill.customerId]);
      await this.reverseStamps(actor, id, bill.customerId, bill.number, at, m);
      await this.audit.log(actor, 'transactions', 'cancel', id, { status: bill.status }, { status: 'cancelled', reason: dto.reason }, m);
      return bill;
    });
    await this.notifier.push('admin', 'Transaction cancelled', `${bill.number}, by ${actor.name}`, 'transactions.refund', bill.branchId);
    return (await this.store.get(id))!;
  }
}

@Controller('billing')
class BillingController {
  constructor(private readonly billing: BillingService) {}
  @Perms('transactions.create') @Post('quote') @HttpCode(200) quote(@CurrentActor() a: Actor, @Body() dto: QuoteDto) { return this.billing.quote(a, dto); }
}

@Controller('transactions')
class TransactionsController {
  constructor(private readonly billing: BillingService) {}
  @Perms('transactions.create') @Post() create(@CurrentActor() a: Actor, @Body() dto: CreateTransactionDto) { return this.billing.create(a, dto); }
  @Perms('transactions.view') @Get() list(@CurrentActor() a: Actor, @Query() q: FilterQuery) { return this.billing.list(a, q); }
  @Perms('transactions.view', 'transactions.create') @Get(':id') get(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.billing.open(a, id); }
  @Perms('receipts.print') @Post(':id/whatsapp') @HttpCode(200) sent(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.billing.sent(a, id); }
  @Perms('receipts.print') @Post(':id/print') @HttpCode(200) print(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.billing.print(a, id); }
  @Perms('transactions.refund') @Post(':id/refund') @HttpCode(200) refund(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RefundDto) { return this.billing.refund(a, id, dto); }
  @Perms('transactions.refund') @Post(':id/cancel') @HttpCode(200) cancel(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelDto) { return this.billing.cancel(a, id, dto); }
}

@Module({ imports: [CatalogModule], controllers: [BillingController, TransactionsController], providers: [BillingService] })
export class BillingModule {}
