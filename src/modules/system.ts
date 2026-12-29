// Settings, notifications (with a live stream), the audit trail and a health check.
import { BadRequestException, Body, Controller, Get, HttpCode, Injectable, Module, Patch, Post, Query, Req, Res, type OnModuleDestroy } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateBy, ValidateNested } from 'class-validator';
import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { CurrentActor, Perms, Public, SignedIn, type Actor } from '../common/auth';
import { isSafeImage, likeTerm, PageQuery, pageOf, Raw, Trim } from '../common/http';
import { Audit, Notifier, SettingsStore } from '../common/shared';
import type { Settings } from '../core/types';

const isTimeZone = (value: unknown) => {
  try {
    return typeof value === 'string' && !!new Intl.DateTimeFormat('en', { timeZone: value });
  } catch {
    return false;
  }
};
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

class PaymentMethodDto {
  @IsString() @MaxLength(40) code: string;
  @Trim() @IsString() @MinLength(1) @MaxLength(60) name: string;
  @IsBoolean() active: boolean;
}

class SettingsDto {
  @IsOptional() @Trim() @IsString() @MinLength(1) @MaxLength(100) salonName?: string;
  @IsOptional() @IsString() @ValidateBy({ name: 'logo', validator: { validate: isSafeImage, defaultMessage: () => 'Logo must be a PNG or JPEG under 200 KB' } }) logo?: string;
  @IsOptional() @IsString() @MaxLength(300) address?: string;
  @IsOptional() @IsString() @MaxLength(50) phone?: string;
  @IsOptional() @IsString() @MaxLength(200) email?: string;
  @IsOptional() @Matches(/^[A-Z]{3}$/, { message: 'Currency must be a three-letter code such as KWD' }) currency?: string;
  @IsOptional() @IsIn([2, 3]) precision?: number;
  @IsOptional() @Matches(/^[1-9]\d{0,3}$/, { message: 'Country code must be digits, for example 965' }) countryCode?: string;
  @IsOptional() @ValidateBy({ name: 'tz', validator: { validate: isTimeZone, defaultMessage: () => 'Unknown time zone' } }) timezone?: string;
  @IsOptional() @IsInt() @Min(0) @Max(10000) taxRate?: number;
  @IsOptional() @IsBoolean() taxInclusive?: boolean;
  @IsOptional() @IsString() @MaxLength(30) taxLabel?: string;
  @IsOptional() @IsIn([58, 80]) receiptWidth?: 58 | 80;
  @IsOptional() @IsString() @MaxLength(500) receiptFooter?: string;
  @IsOptional() @IsBoolean() receiptShowPhone?: boolean;
  @IsOptional() @IsBoolean() receiptShowStaff?: boolean;
  @IsOptional() @IsString() @MaxLength(500) whatsappMessage?: string;
  @IsOptional() @IsArray() @ArrayUnique() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) workingDays?: number[];
  @IsOptional() @Matches(HHMM, { message: 'Opening time must look like 10:00' }) workStart?: string;
  @IsOptional() @Matches(HHMM, { message: 'Closing time must look like 22:00' }) workEnd?: string;
  @IsOptional() @IsInt() @Min(0) @Max(240) graceMinutes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(240) earlyGraceMinutes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(120) duplicateScanMinutes?: number;
  @IsOptional() @IsInt() @Min(1) @Max(24) maxShiftHours?: number;
  @IsOptional() @IsBoolean() allowMultipleShifts?: boolean;
  @IsOptional() @IsIn(['after_deal', 'before_deal']) customerDiscountOrder?: Settings['customerDiscountOrder'];
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => PaymentMethodDto) paymentMethods?: PaymentMethodDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) @MaxLength(60, { each: true }) expenseCategories?: string[];
}

class AuditQuery extends PageQuery {
  @IsOptional() @IsString() @MaxLength(40) module?: string;
}

@Injectable()
export class SystemService implements OnModuleDestroy {
  private readonly streams = new Map<Response, string>();
  constructor(@InjectDataSource() private readonly db: DataSource, private readonly audit: Audit, private readonly settings: SettingsStore, private readonly notifier: Notifier) {}

  onModuleDestroy() {
    for (const res of this.streams.keys()) res.end();
  }

  async saveSettings(actor: Actor, dto: SettingsDto) {
    return this.db.transaction(async (m) => {
      await m.query('SELECT 1 FROM system_settings WHERE id = 1 FOR UPDATE');
      const before = await this.settings.get(m);
      const sent = Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined && v !== null));
      const next: Settings = { ...before, ...sent };
      if (dto.paymentMethods) {
        const used = new Set<string>();
        next.paymentMethods = dto.paymentMethods.map((p) => {
          // Past bills refer to a method by its code, so keep good codes and replace unusable ones (e.g. Arabic-only names).
          const code = /^[a-z0-9_]{1,40}$/.test(p.code) && /[a-z0-9]/.test(p.code) && !used.has(p.code) ? p.code : `method_${randomBytes(4).toString('hex')}`;
          used.add(code);
          return { code, name: p.name, active: p.active };
        });
      }
      if (!next.paymentMethods.some((p) => p.active)) throw new BadRequestException('Keep at least one payment method active.');
      await m.query('UPDATE system_settings SET data = $1 WHERE id = 1', [JSON.stringify(next)]);
      await this.audit.log(actor, 'settings', 'update', 'settings', before, next, m);
      return next;
    });
  }

  // ---- Notifications ----
  private visible(actor: Actor) {
    // $1 = sees everything, $2 = permissions held, $3 = branches they see (all of theirs, whichever one is chosen)
    return {
      clause: '(n.permission IS NULL OR $1::boolean OR n.permission = ANY($2::text[])) AND (n.branch_id IS NULL OR n.branch_id = ANY($3::uuid[]))',
      params: [actor.isSuperAdmin, actor.permissions, actor.branches.map((b) => b.id)],
    };
  }

  async notifications(actor: Actor) {
    const { clause, params } = this.visible(actor);
    const rows = await this.db.query(
      `SELECT n.id, n.type, n.title, n.body, n.created_at,
         n.created_at <= coalesce((SELECT read_at FROM notification_reads WHERE user_id = $4), '-infinity') AS read
       FROM notifications n WHERE ${clause} ORDER BY n.created_at DESC LIMIT 100`, [...params, actor.id]);
    return {
      items: rows.slice(0, 30).map((n: any) => ({ id: n.id, type: n.type, title: n.title, body: n.body, createdAt: n.created_at.toISOString(), read: n.read })),
      unread: rows.filter((n: any) => !n.read).length,
    };
  }

  async markRead(actor: Actor) {
    await this.db.query('INSERT INTO notification_reads (user_id, read_at) VALUES ($1, now()) ON CONFLICT (user_id) DO UPDATE SET read_at = now()', [actor.id]);
    return { ok: true };
  }

  /** Server-sent events: the stream only says "look again", so it can never leak data. */
  stream(actor: Actor, req: Request, res: Response) {
    const open = [...this.streams.entries()].filter(([, user]) => user === actor.id);
    if (open.length >= 10) open[0][0].end();
    res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write(': connected\n\n');
    this.streams.set(res, actor.id);
    const events = this.notifier.events.subscribe(() => res.write('data: changed\n\n'));
    const beat = setInterval(async () => {
      // Stop when the person has signed out or been disabled.
      const live = await this.db.query('SELECT 1 FROM sessions WHERE family = $1 AND revoked_at IS NULL AND expires_at > now() LIMIT 1', [actor.family]).catch(() => [1]);
      if (live.length) res.write(': ping\n\n');
      else res.end();
    }, 25_000);
    const close = () => {
      clearInterval(beat);
      events.unsubscribe();
      this.streams.delete(res);
    };
    req.on('close', close);
    res.on('close', close);
  }

  // ---- Audit ----
  async auditLog(q: AuditQuery) {
    const { page, pageSize, skip } = pageOf(q);
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (q.module) clauses.push(`module = $${params.push(q.module)}`);
    if (q.search?.trim()) {
      const n = params.push(likeTerm(q.search.trim()));
      clauses.push(`(user_name ILIKE $${n} OR action ILIKE $${n} OR module ILIKE $${n} OR record_id ILIKE $${n})`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const [{ n: total }] = await this.db.query(`SELECT count(*)::int AS n FROM audit_logs ${where}`, params);
    const rows = await this.db.query(
      `SELECT id::text, created_at, user_name, module, action, record_id, before, after, ip FROM audit_logs ${where}
       ORDER BY audit_logs.id ${q.order === 'asc' ? 'ASC' : 'DESC'} LIMIT $${params.push(pageSize)} OFFSET $${params.push(skip)}`, params);
    const items = rows.map((a: any) => ({
      id: a.id, createdAt: a.created_at.toISOString(), userName: a.user_name, module: a.module, action: a.action,
      recordId: a.record_id, before: a.before, after: a.after, ip: a.ip,
    }));
    return { items, total, page, pageSize };
  }

  async health() {
    await this.db.query('SELECT 1');
    return { status: 'ok' };
  }
}

@Controller()
class SystemController {
  constructor(private readonly system: SystemService, private readonly settings: SettingsStore) {}
  @SignedIn() @Get('settings') getSettings() { return this.settings.get(); }
  @Perms('settings.manage') @Patch('settings') saveSettings(@CurrentActor() a: Actor, @Body() dto: SettingsDto) { return this.system.saveSettings(a, dto); }
  @SignedIn() @Get('notifications') notifications(@CurrentActor() a: Actor) { return this.system.notifications(a); }
  @SignedIn() @Post('notifications/read') @HttpCode(200) read(@CurrentActor() a: Actor) { return this.system.markRead(a); }
  @SignedIn() @Raw() @Get('notifications/stream') stream(@CurrentActor() a: Actor, @Req() req: Request, @Res() res: Response) { this.system.stream(a, req, res); }
  @Perms('audit.view') @Get('audit') audit(@Query() q: AuditQuery) { return this.system.auditLog(q); }
  @Public() @Get('health') health() { return this.system.health(); }
}

@Module({ controllers: [SystemController], providers: [SystemService] })
export class SystemModule {}
