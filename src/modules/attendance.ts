// Check-in and check-out: fingerprint events, self service and manual corrections.
import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import { CurrentActor, Perms, type Actor } from '../common/auth';
import { scopeOf } from '../common/branch';
import { DateField, FilterQuery, TimeField, Trim } from '../common/http';
import { Audit, Notifier, SettingsStore } from '../common/shared';
import { decideScan, shiftFor, summarizeDays, summarizeStaff } from '../core/attendance';
import type { AttendanceRecord, Staff } from '../core/types';
import { addDays, datesBetween, dayKey, localToUtc, zonedParts } from '../core/util';
import { StaffModule, StaffService } from './staff';

class SimulateDto {
  @IsUUID() staffId: string;
  @IsUUID() deviceId: string;
}
class ManualTimesDto {
  @DateField() date: string;
  @TimeField() checkIn: string;
  @TimeField() checkOut?: string | null;
  @Trim() @IsString() @MinLength(1) @MaxLength(300) reason: string;
  @IsOptional() @IsString() @MaxLength(500) remarks?: string;
}
class ManualDto extends ManualTimesDto {
  @IsUUID() staffId: string;
}

export type ScanResult = {
  outcome: 'check_in' | 'check_out' | 'ignored'; reason: string; staffName: string; at: Date; timeZone: string;
};

const MAX_RANGE_DAYS = 1830;
const iso = (value: string | Date | null) => (value === null ? null : new Date(value).toISOString());

@Injectable()
export class AttendanceService {
  constructor(
    @InjectDataSource() private readonly db: DataSource, private readonly audit: Audit, private readonly notifier: Notifier,
    private readonly settings: SettingsStore, private readonly staff: StaffService,
  ) {}

  async records(filter: { from?: string; to?: string; staffId?: string; id?: string; branchIds?: string[]; recentFor?: { staffId: string; since: Date } }, m: EntityManager = this.db.manager): Promise<AttendanceRecord[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];
    const bind = (v: unknown) => `$${params.push(v)}`;
    if (filter.from) clauses.push(`a.date >= ${bind(filter.from)}`);
    if (filter.to) clauses.push(`a.date <= ${bind(filter.to)}`);
    if (filter.staffId) clauses.push(`a.staff_id = ${bind(filter.staffId)}`);
    if (filter.id) clauses.push(`a.id = ${bind(filter.id)}`);
    // People are seen through the branches they work at, wherever they happened to check in.
    if (filter.branchIds) clauses.push(`EXISTS (SELECT 1 FROM staff_branches sb WHERE sb.staff_id = a.staff_id AND sb.branch_id = ANY(${bind(filter.branchIds)}))`);
    if (filter.recentFor) clauses.push(`a.staff_id = ${bind(filter.recentFor.staffId)} AND a.check_in > ${bind(filter.recentFor.since)}`);
    const rows = await m.query(
      `SELECT a.*, to_char(a.date, 'YYYY-MM-DD') AS day, s.name AS staff_name, b.name AS branch_name
       FROM attendance a JOIN staff s ON s.id = a.staff_id LEFT JOIN branches b ON b.id = a.branch_id
       ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY a.check_in DESC`, params);
    return rows.map((r: any) => ({
      id: r.id, staffId: r.staff_id, staffName: r.staff_name, date: r.day, checkIn: iso(r.check_in)!, checkOut: iso(r.check_out),
      source: r.source, outSource: r.out_source, remarks: r.remarks, reason: r.reason, createdByName: r.created_by_name,
      branchId: r.branch_id, branchName: r.branch_name ?? null,
    }));
  }

  private async range(q: FilterQuery) {
    const { timezone } = await this.settings.get();
    const to = q.to ?? dayKey(new Date(), timezone);
    const from = q.from ?? addDays(to, -29);
    if (from > to) throw new BadRequestException('The start date is after the end date.');
    if (datesBetween(from, to).length > MAX_RANGE_DAYS) throw new BadRequestException('Choose a range of five years or less.');
    return { from, to };
  }

  async data(actor: Actor, q: FilterQuery, staffId = q.staffId, own = false) {
    const { from, to } = await this.range(q);
    const branchIds = own ? undefined : scopeOf(actor);
    const [records, people, settings] = await Promise.all([
      this.records({ from, to, staffId, branchIds }), own ? this.staff.all() : this.staff.scoped(actor), this.settings.get()]);
    const shown = staffId ? people.filter((s) => s.id === staffId) : people;
    return { records, days: summarizeDays(records, people, settings), summary: summarizeStaff(records, shown, settings, from, to) };
  }

  async mine(actor: Actor, q: FilterQuery) {
    if (!actor.staffId) return { records: [], days: [], summary: [], open: false };
    const settings = await this.settings.get();
    const data = await this.data(actor, q, actor.staffId, true);
    const since = new Date(Date.now() - settings.maxShiftHours * 3_600_000);
    const recent = await this.records({ recentFor: { staffId: actor.staffId, since } });
    return { ...data, open: recent.some((r) => !r.checkOut) };
  }

  async today(actor: Actor) {
    const settings = await this.settings.get();
    const today = dayKey(new Date(), settings.timezone);
    const [records, people] = await Promise.all([this.records({ from: today, to: today, branchIds: scopeOf(actor) }), this.staff.scoped(actor)]);
    const days = summarizeDays(records, people, settings);
    return people.filter((s) => s.status === 'active').map((s: Staff) => {
      const day = days.find((d) => d.staffId === s.id);
      const shift = shiftFor(s, today, settings);
      return {
        staffId: s.id, staffName: s.name, designation: s.designation,
        // "off": not expected in today, and not in.
        status: day ? (day.lastOut ? 'out' : 'in') : shift ? 'absent' : 'off',
        shiftStart: shift?.start ?? null, shiftEnd: shift?.end ?? null,
        firstIn: day?.firstIn ?? null, lastOut: day?.lastOut ?? null, lateMinutes: day?.lateMinutes ?? 0,
        earlyMinutes: day?.earlyMinutes ?? 0, minutes: day?.minutes ?? 0,
      };
    });
  }

  /** Serialise everything that touches one person's attendance. */
  private async lockStaff(staffId: string, m: EntityManager) {
    const [row] = await m.query('SELECT id, name, status FROM staff WHERE id = $1 FOR UPDATE', [staffId]);
    if (!row) throw new NotFoundException('Staff member not found.');
    return row as { id: string; name: string; status: string };
  }

  /** Decide whether this moment is a check-in or a check-out, and save it. Must run inside a transaction. */
  async scan(m: EntityManager, staffId: string, source: 'biometric' | 'self', byName: string, at: Date, branchId: string | null): Promise<ScanResult> {
    const person = await this.lockStaff(staffId, m);
    const settings = await this.settings.get(m);
    const base = { staffName: person.name, at, timeZone: settings.timezone };
    if (person.status !== 'active') return { ...base, outcome: 'ignored', reason: `${person.name} is not an active staff member` };
    const recent = await this.records({ recentFor: { staffId, since: new Date(at.getTime() - 3 * 86_400_000) } }, m);
    const decision = decideScan(recent, at, settings);
    if (decision.action === 'ignore') return { ...base, outcome: 'ignored', reason: decision.reason };
    if (decision.action === 'check_in') {
      await m.query('INSERT INTO attendance (staff_id, date, check_in, source, created_by_name, branch_id) VALUES ($1,$2,$3,$4,$5,$6)',
        [staffId, decision.date, at, source, byName, branchId]);
    } else {
      await m.query('UPDATE attendance SET check_out = $1, out_source = $2 WHERE id = $3 AND check_out IS NULL', [at, source, decision.recordId]);
    }
    return { ...base, outcome: decision.action, reason: '' };
  }

  /** Tell every open screen. Call after the scan has been committed. */
  async announce(result: ScanResult) {
    if (result.outcome === 'ignored') return;
    const event = result.outcome === 'check_in' ? 'Check-in' : 'Check-out';
    await this.notifier.push('attendance', `${event}: ${result.staffName}`,
      `${zonedParts(result.at, result.timeZone).time}, successfully recorded`, 'notifications.attendance');
  }

  private async record(staffId: string, source: 'biometric' | 'self', byName: string, branchId: string | null) {
    const result = await this.db.transaction((m) => this.scan(m, staffId, source, byName, new Date(), branchId));
    await this.announce(result);
    return { outcome: result.outcome, staffName: result.staffName, reason: result.reason };
  }

  async simulate(actor: Actor, dto: SimulateDto) {
    const [device] = await this.db.query("SELECT branch_id FROM biometric_devices WHERE id = $1 AND type = 'simulator' AND active AND branch_id = ANY($2)",
      [dto.deviceId, scopeOf(actor)]);
    if (!device) throw new BadRequestException('Scans can only be simulated on an active simulator device.');
    const result = await this.record(dto.staffId, 'biometric', 'Simulator', device.branch_id);
    await this.audit.log(actor, 'attendance', 'simulated_scan', dto.staffId, undefined, result);
    return result;
  }

  async self(actor: Actor) {
    if (!actor.staffId) throw new BadRequestException('Your login is not linked to a staff profile.');
    const result = await this.record(actor.staffId, 'self', actor.name, actor.branch);
    if (result.outcome === 'ignored') throw new ConflictException(result.reason);
    await this.audit.log(actor, 'attendance', `self_${result.outcome}`, actor.staffId);
    return result;
  }

  private async manualTimes(m: EntityManager, staffId: string, dto: ManualTimesDto, skipId?: string) {
    const settings = await this.settings.get(m);
    if (!dto.date || !dto.checkIn) throw new BadRequestException('Date and check-in time are required.');
    const checkIn = localToUtc(dto.date, dto.checkIn, settings.timezone);
    // A check-out at or before the check-in time belongs to the next day.
    const checkOut = dto.checkOut
      ? localToUtc(dto.checkOut <= dto.checkIn ? addDays(dto.date, 1) : dto.date, dto.checkOut, settings.timezone) : null;
    if (checkIn.getTime() > Date.now() || (checkOut && checkOut.getTime() > Date.now())) throw new BadRequestException('Attendance cannot be in the future.');
    if (checkOut && checkOut.getTime() - checkIn.getTime() > settings.maxShiftHours * 3_600_000) throw new BadRequestException('That is longer than the maximum shift.');
    const end = checkOut ?? new Date(checkIn.getTime() + 1);
    const clash = await m.query(
      `SELECT 1 FROM attendance WHERE staff_id = $1 AND ($4::uuid IS NULL OR id <> $4::uuid)
         AND check_in < $3 AND coalesce(check_out, check_in + interval '1 millisecond') > $2 LIMIT 1`,
      [staffId, checkIn, end, skipId ?? null]);
    if (clash.length) throw new ConflictException('This overlaps an existing entry for the same person.');
    return { date: dto.date, checkIn, checkOut };
  }

  async createManual(actor: Actor, dto: ManualDto) {
    const { record, staffName } = await this.db.transaction(async (m) => {
      if (!(await this.staff.canSee(actor, dto.staffId, m))) throw new NotFoundException('Staff member not found.');
      const person = await this.lockStaff(dto.staffId, m);
      const times = await this.manualTimes(m, person.id, dto);
      const [{ id }] = await m.query(
        `INSERT INTO attendance (staff_id, date, check_in, check_out, source, out_source, remarks, reason, created_by, created_by_name, branch_id)
         VALUES ($1,$2,$3,$4,'manual',$5,$6,$7,$8,$9,$10) RETURNING id`,
        [person.id, times.date, times.checkIn, times.checkOut, times.checkOut ? 'manual' : null, dto.remarks ?? '', dto.reason, actor.id, actor.name, actor.branch]);
      const [saved] = await this.records({ id }, m);
      await this.audit.log(actor, 'attendance', 'manual_create', id, undefined, saved, m);
      return { record: saved, staffName: person.name };
    });
    await this.notifier.push('attendance', `Manual attendance: ${staffName}`, `Recorded by ${actor.name}`, 'attendance.view');
    return record;
  }

  async updateManual(actor: Actor, id: string, dto: ManualTimesDto) {
    const { record, staffName } = await this.db.transaction(async (m) => {
      const [found] = await this.records({ id }, m);
      if (!found || !(await this.staff.canSee(actor, found.staffId, m))) throw new NotFoundException('Attendance entry not found.');
      await this.lockStaff(found.staffId, m);
      const [before] = await this.records({ id }, m);
      const times = await this.manualTimes(m, before.staffId, dto, id);
      await m.query(
        `UPDATE attendance SET date = $1, check_in = $2, check_out = $3, source = 'manual', out_source = $4,
           remarks = $5, reason = $6, created_by = $7, created_by_name = $8 WHERE id = $9`,
        [times.date, times.checkIn, times.checkOut, times.checkOut ? 'manual' : null, dto.remarks ?? before.remarks, dto.reason, actor.id, actor.name, id]);
      const [saved] = await this.records({ id }, m);
      await this.audit.log(actor, 'attendance', 'manual_update', id, before, saved, m);
      return { record: saved, staffName: before.staffName };
    });
    await this.notifier.push('attendance', `Attendance corrected: ${staffName}`, `Changed by ${actor.name}`, 'attendance.view');
    return record;
  }
}

@Controller('attendance')
class AttendanceController {
  constructor(private readonly attendance: AttendanceService) {}
  @Perms('attendance.view') @Get() list(@CurrentActor() a: Actor, @Query() q: FilterQuery) { return this.attendance.data(a, q); }
  @Perms('attendance.view_own', 'attendance.self') @Get('me') me(@CurrentActor() a: Actor, @Query() q: FilterQuery) { return this.attendance.mine(a, q); }
  @Perms('attendance.view') @Get('today') today(@CurrentActor() a: Actor) { return this.attendance.today(a); }
  @Perms('devices.manage') @Post('simulate') @HttpCode(200) simulate(@CurrentActor() a: Actor, @Body() dto: SimulateDto) { return this.attendance.simulate(a, dto); }
  @Perms('attendance.self') @Post('self') @HttpCode(200) self(@CurrentActor() a: Actor) { return this.attendance.self(a); }
  @Perms('attendance.manage') @Post('manual') manual(@CurrentActor() a: Actor, @Body() dto: ManualDto) { return this.attendance.createManual(a, dto); }
  @Perms('attendance.manage') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ManualTimesDto) { return this.attendance.updateManual(a, id, dto); }
}

@Module({ imports: [StaffModule], controllers: [AttendanceController], providers: [AttendanceService], exports: [AttendanceService] })
export class AttendanceModule {}
