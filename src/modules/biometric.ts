// Fingerprint devices. Only the device's own user number is stored, never fingerprint data.
import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, Headers, HttpCode, Inject, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Req, UnauthorizedException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsISO8601, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { createHash, randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { DataSource, type EntityManager } from 'typeorm';
import { CurrentActor, DeviceRoute, Perms, Public, type Actor } from '../common/auth';
import { scopeOf, workingBranch } from '../common/branch';
import { Raw, Trim } from '../common/http';
import { Audit, Notifier, SettingsStore } from '../common/shared';
import { CONFIG, type Config } from '../config';
import type { Device } from '../core/types';
import { localToUtc, zonedParts } from '../core/util';
import { AttendanceModule, AttendanceService, type ScanResult } from './attendance';

/** A device that has been silent this long is reported as disconnected. */
const OFFLINE_AFTER_MS = 3 * 60_000;
/** Older events are not turned into attendance (a new device may replay its whole memory). */
const MAX_EVENT_AGE_MS = 7 * 86_400_000;
const MAX_CLOCK_AHEAD_MS = 10 * 60_000;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const newKey = () => `sk_${randomBytes(24).toString('base64url')}`;

class CreateDeviceDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(80) name: string;
  @IsIn(['generic', 'zkteco', 'simulator']) type: Device['type'];
  @Trim() @Matches(/^[A-Za-z0-9_\-.:]{1,64}$/, { message: 'Serial number may contain letters, digits, - _ . and :' }) serialNumber: string;
  /** The branch the device hangs in. Defaults to the branch chosen at the top of the screen. */
  @IsOptional() @IsUUID() branchId?: string;
}
class UpdateDeviceDto {
  @IsOptional() @Trim() @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsUUID() branchId?: string;
}
class MappingDto {
  @IsUUID() staffId: string;
  @Trim() @Matches(/^[A-Za-z0-9_-]{1,32}$/, { message: 'Device user number may contain letters, digits, - and _' }) deviceUserId: string;
}
class EventDto {
  @Matches(/^[A-Za-z0-9_-]{1,32}$/) deviceUserId: string;
  /** ISO 8601 with a time zone, for example 2026-01-31T09:02:00+03:00. */
  @IsISO8601({ strict: true }) @Matches(/(Z|[+-]\d{2}:?\d{2})$/, { message: 'timestamp must include a time zone' }) timestamp: string;
}
class EventsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => EventDto) events: EventDto[];
}

type DeviceRecord = { id: string; name: string; type: Device['type']; serial_number: string; active: boolean; offline_notified: boolean; branch_id: string };
type Incoming = { deviceUserId: string; at: Date };

@Injectable()
export class BiometricService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly warned = new Map<string, number>();
  constructor(
    @InjectDataSource() private readonly db: DataSource, private readonly audit: Audit, private readonly notifier: Notifier,
    private readonly settings: SettingsStore, private readonly attendance: AttendanceService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.checkOffline().catch(() => {}), 60_000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** At most one warning of a kind every ten minutes, so a stray device cannot flood the screen. */
  private async warn(key: string, title: string, body: string, branchId: string | null = null) {
    const now = Date.now();
    if (now - (this.warned.get(key) ?? 0) < 10 * 60_000) return;
    if (this.warned.size > 500) this.warned.clear();
    this.warned.set(key, now);
    await this.notifier.push('device', title, body, 'devices.manage', branchId);
  }

  async checkOffline() {
    const [rows] = await this.db.query(
      `UPDATE biometric_devices SET offline_notified = true
       WHERE active AND type <> 'simulator' AND NOT offline_notified AND last_seen_at < $1 RETURNING name, branch_id`,
      [new Date(Date.now() - OFFLINE_AFTER_MS)]);
    for (const device of rows) await this.notifier.push('device', 'Fingerprint device disconnected', device.name, 'devices.manage', device.branch_id);
  }

  private async seen(device: DeviceRecord) {
    await this.db.query('UPDATE biometric_devices SET last_seen_at = now(), offline_notified = false WHERE id = $1', [device.id]);
    if (device.offline_notified) await this.notifier.push('device', 'Fingerprint device reconnected', device.name, 'devices.manage', device.branch_id);
  }

  // ---- Administration ----
  async list(actor: Actor, id?: string): Promise<Device[]> {
    const rows = await this.db.query(
      `SELECT d.id, d.name, d.type, d.serial_number, d.active, d.last_seen_at, d.branch_id, br.name AS branch_name,
         (SELECT count(*)::int FROM biometric_identifiers b WHERE b.device_id = d.id) AS mappings
       FROM biometric_devices d JOIN branches br ON br.id = d.branch_id
       WHERE d.branch_id = ANY($1) ${id ? 'AND d.id = $2' : ''} ORDER BY br.position, d.created_at`, id ? [scopeOf(actor), id] : [scopeOf(actor)]);
    return rows.map((d: any) => ({
      id: d.id, name: d.name, type: d.type, serialNumber: d.serial_number, active: d.active, branchId: d.branch_id, branchName: d.branch_name,
      lastSeenAt: d.last_seen_at?.toISOString() ?? null, mappingCount: d.mappings,
      online: d.active && (d.type === 'simulator' || (!!d.last_seen_at && Date.now() - d.last_seen_at.getTime() < OFFLINE_AFTER_MS)),
    }));
  }

  private async find(actor: Actor, id: string): Promise<Device> {
    // Any of the person's branches, not only the chosen one, so a device can be moved between them.
    const [device] = await this.list({ ...actor, branch: null }, id);
    if (!device) throw new NotFoundException('Device not found.');
    return device;
  }

  async create(actor: Actor, dto: CreateDeviceDto) {
    const branchId = dto.branchId ? this.ownBranch(actor, dto.branchId) : workingBranch(actor);
    const apiKey = newKey();
    const rows = await this.db.query(
      `INSERT INTO biometric_devices (name, type, serial_number, api_key_hash, branch_id) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (serial_number) DO NOTHING RETURNING id`,
      [dto.name, dto.type, dto.serialNumber, sha256(apiKey), branchId]);
    if (!rows.length) throw new ConflictException('A device with this serial number exists.');
    const device = await this.find(actor, rows[0].id);
    await this.audit.log(actor, 'devices', 'create', device.id, undefined, device);
    return { ...device, apiKey };
  }

  private ownBranch(actor: Actor, branchId: string) {
    if (!actor.branches.some((b) => b.id === branchId)) throw new BadRequestException('You can only choose branches you work at.');
    return branchId;
  }

  async update(actor: Actor, id: string, dto: UpdateDeviceDto) {
    const before = await this.find(actor, id);
    const branchId = dto.branchId ? this.ownBranch(actor, dto.branchId) : before.branchId;
    await this.db.query(
      `UPDATE biometric_devices SET name = $1, active = $2, offline_notified = false, last_seen_at = CASE WHEN $2 THEN last_seen_at END, branch_id = $4
       WHERE id = $3`,
      [dto.name ?? before.name, dto.active ?? before.active, id, branchId]);
    const after = await this.find(actor, id);
    await this.audit.log(actor, 'devices', 'update', id, before, after);
    return after;
  }

  async rotateKey(actor: Actor, id: string) {
    await this.find(actor, id);
    const apiKey = newKey();
    await this.db.query('UPDATE biometric_devices SET api_key_hash = $1 WHERE id = $2', [sha256(apiKey), id]);
    await this.audit.log(actor, 'devices', 'rotate_key', id);
    return { id, apiKey };
  }

  async mappings(actor: Actor, id: string) {
    await this.find(actor, id);
    return this.db.query(
      `SELECT b.id, b.device_user_id AS "deviceUserId", b.staff_id AS "staffId", s.name AS "staffName"
       FROM biometric_identifiers b JOIN staff s ON s.id = b.staff_id WHERE b.device_id = $1 ORDER BY s.name`, [id]);
  }

  private async queue(deviceId: string, command: string, m: EntityManager = this.db.manager) {
    await m.query('INSERT INTO device_commands (device_id, command) VALUES ($1,$2)', [deviceId, command]);
  }

  /** ZKTeco: put the staff member's name on the device; the finger itself is enrolled at the device. */
  private userCommand(pin: string, name: string) {
    return `DATA UPDATE USERINFO PIN=${pin}\tName=${name.replace(/[\t\r\n=]/g, ' ').slice(0, 24)}\tPri=0`;
  }

  async map(actor: Actor, id: string, dto: MappingDto) {
    const device = await this.find(actor, id);
    if (device.type === 'zkteco' && !/^\d{1,9}$/.test(dto.deviceUserId)) throw new BadRequestException('A ZKTeco user number is digits only.');
    const [person] = await this.db.query('SELECT name FROM staff WHERE id = $1', [dto.staffId]);
    if (!person) throw new NotFoundException('Staff member not found.');
    const rows = await this.db.query(
      'INSERT INTO biometric_identifiers (device_id, device_user_id, staff_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id',
      [id, dto.deviceUserId, dto.staffId]);
    if (!rows.length) throw new ConflictException('That number or staff member is already linked on this device.');
    if (device.type === 'zkteco') await this.queue(id, this.userCommand(dto.deviceUserId, person.name));
    const mapping = { id: rows[0].id, deviceId: id, deviceUserId: dto.deviceUserId, staffId: dto.staffId };
    await this.audit.log(actor, 'devices', 'map', id, undefined, mapping);
    return mapping;
  }

  async unmap(actor: Actor, id: string, mappingId: string) {
    const device = await this.find(actor, id);
    const [rows] = await this.db.query('DELETE FROM biometric_identifiers WHERE id = $1 AND device_id = $2 RETURNING device_user_id, staff_id', [mappingId, id]);
    if (!rows.length) throw new NotFoundException('Link not found.');
    if (device.type === 'zkteco') await this.queue(id, `DATA DELETE USERINFO PIN=${rows[0].device_user_id}`);
    await this.audit.log(actor, 'devices', 'unmap', id, rows[0]);
    return { ok: true };
  }

  async sync(actor: Actor, id: string) {
    const device = await this.find(actor, id);
    if (device.type !== 'zkteco') return { queued: 0 };
    const mappings: { deviceUserId: string; staffName: string }[] = await this.mappings(actor, id);
    for (const mapping of mappings) await this.queue(id, this.userCommand(mapping.deviceUserId, mapping.staffName));
    await this.audit.log(actor, 'devices', 'sync', id, undefined, { queued: mappings.length });
    return { queued: mappings.length };
  }

  // ---- Events from hardware ----
  async deviceByKey(key: string | undefined): Promise<DeviceRecord> {
    if (!key || key.length > 100) throw new UnauthorizedException('A device key is required.');
    const [device] = await this.db.query('SELECT * FROM biometric_devices WHERE api_key_hash = $1 AND active', [sha256(key)]);
    if (!device) throw new UnauthorizedException('Unknown or disabled device key.');
    return device;
  }

  async deviceBySerial(serial: string | undefined): Promise<DeviceRecord> {
    const [device] = await this.db.query("SELECT * FROM biometric_devices WHERE serial_number = $1 AND type = 'zkteco' AND active", [String(serial ?? '')]);
    if (!device) {
      const safe = String(serial ?? '').replace(/[^\w\-.:]/g, '').slice(0, 64) || 'without a serial number';
      await this.warn(`serial:${safe}`, 'Unregistered device tried to connect', `Serial ${safe}. Add it under Devices if it is yours.`);
      throw new ForbiddenException('Unknown device.');
    }
    return device;
  }

  /** Each event is stored once; sending the same one again changes nothing. */
  async receive(device: DeviceRecord, events: Incoming[]) {
    await this.seen(device);
    const results: { deviceUserId: string; timestamp: string; outcome: string; staffName?: string }[] = [];
    for (const event of [...events].sort((a, b) => a.at.getTime() - b.at.getTime())) {
      const result = { deviceUserId: event.deviceUserId, timestamp: event.at.toISOString() };
      const age = Date.now() - event.at.getTime();
      if (age > MAX_EVENT_AGE_MS) { results.push({ ...result, outcome: 'too_old' }); continue; }
      if (-age > MAX_CLOCK_AHEAD_MS) {
        await this.warn(`clock:${device.id}`, 'Check the fingerprint device clock', `${device.name} sent a time in the future.`, device.branch_id);
        results.push({ ...result, outcome: 'in_future' });
        continue;
      }
      const saved = await this.db.transaction(async (m): Promise<{ outcome: string; scan?: ScanResult }> => {
        const fresh = await m.query(
          `INSERT INTO biometric_events (device_id, device_user_id, occurred_at, outcome) VALUES ($1,$2,$3,'received')
           ON CONFLICT (device_id, device_user_id, occurred_at) DO NOTHING RETURNING id`,
          [device.id, event.deviceUserId, event.at]);
        if (!fresh.length) return { outcome: 'duplicate' };
        const [link] = await m.query('SELECT staff_id FROM biometric_identifiers WHERE device_id = $1 AND device_user_id = $2', [device.id, event.deviceUserId]);
        const scan = link ? await this.attendance.scan(m, link.staff_id, 'biometric', device.name, event.at, device.branch_id) : undefined;
        const outcome = scan?.outcome ?? 'unknown_user';
        await m.query('UPDATE biometric_events SET outcome = $1 WHERE id = $2', [outcome, fresh[0].id]);
        return { outcome, scan };
      });
      if (saved.scan) await this.attendance.announce(saved.scan);
      if (saved.outcome === 'unknown_user') {
        await this.warn(`user:${device.id}:${event.deviceUserId}`, 'Unrecognised fingerprint user', `${device.name}: user number ${event.deviceUserId} is not linked to any staff member.`, device.branch_id);
      }
      results.push({ ...result, outcome: saved.outcome, staffName: saved.scan?.staffName });
    }
    return { results };
  }

  async heartbeat(device: DeviceRecord) {
    await this.seen(device);
    return { ok: true, serverTime: new Date().toISOString() };
  }

  // ---- ZKTeco push (ADMS / "iclock") ----
  async handshake(device: DeviceRecord) {
    await this.seen(device);
    const { timezone } = await this.settings.get();
    const local = zonedParts(new Date(), timezone);
    const offset = Math.round((Date.parse(`${local.date}T${local.time}:00Z`) - Date.now()) / 3_600_000);
    return [
      `GET OPTION FROM: ${device.serial_number}`, 'ATTLOGStamp=None', 'OPERLOGStamp=9999', 'ErrorDelay=30', 'Delay=10',
      'TransTimes=00:00;12:00', 'TransInterval=1', 'TransFlag=TransData AttLog', `TimeZone=${offset}`, 'Realtime=1', 'Encrypt=None', '',
    ].join('\n');
  }

  async attLog(device: DeviceRecord, body: string) {
    const { timezone } = await this.settings.get();
    const events: Incoming[] = [];
    for (const line of body.split(/\r?\n/).slice(0, 2000)) {
      const [pin, when] = line.split('\t');
      const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(when?.trim() ?? '');
      if (!/^\d{1,9}$/.test(pin?.trim() ?? '') || !match) continue;
      const at = localToUtc(match[1], match[2], timezone);
      if (!Number.isNaN(at.getTime())) events.push({ deviceUserId: pin.trim(), at });
    }
    await this.receive(device, events);
    return `OK: ${events.length}`;
  }

  async nextCommands(device: DeviceRecord) {
    await this.seen(device);
    const rows = await this.db.query('SELECT id, command FROM device_commands WHERE device_id = $1 AND sent_at IS NULL ORDER BY id LIMIT 20', [device.id]);
    if (!rows.length) return 'OK';
    await this.db.query('UPDATE device_commands SET sent_at = now() WHERE id = ANY($1)', [rows.map((r: { id: number }) => r.id)]);
    return rows.map((r: { id: number; command: string }) => `C:${r.id}:${r.command}`).join('\n') + '\n';
  }

  async commandResults(device: DeviceRecord, body: string) {
    await this.seen(device);
    for (const line of body.split(/\r?\n/).slice(0, 200)) {
      const values = new URLSearchParams(line.trim());
      const id = Number(values.get('ID'));
      const code = values.get('Return');
      if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647 || code === null) continue;
      const [rows] = await this.db.query('UPDATE device_commands SET result = $1 WHERE id = $2 AND device_id = $3 RETURNING id', [code.slice(0, 20), id, device.id]);
      if (rows.length && Number(code) < 0) await this.warn(`sync:${device.id}`, 'Staff sync to fingerprint device failed', `${device.name} returned code ${code.slice(0, 20)}.`, device.branch_id);
    }
    return 'OK';
  }
}

@Controller('devices')
class DevicesController {
  constructor(private readonly biometric: BiometricService) {}
  @Perms('devices.manage') @Get() list(@CurrentActor() a: Actor) { return this.biometric.list(a); }
  @Perms('devices.manage') @Post() create(@CurrentActor() a: Actor, @Body() dto: CreateDeviceDto) { return this.biometric.create(a, dto); }
  @Perms('devices.manage') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateDeviceDto) { return this.biometric.update(a, id, dto); }
  @Perms('devices.manage') @Post(':id/rotate-key') @HttpCode(200) rotate(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.biometric.rotateKey(a, id); }
  @Perms('devices.manage') @Post(':id/sync') @HttpCode(200) sync(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.biometric.sync(a, id); }
  @Perms('devices.manage') @Get(':id/mappings') mappings(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.biometric.mappings(a, id); }
  @Perms('devices.manage') @Post(':id/mappings') map(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MappingDto) { return this.biometric.map(a, id, dto); }
  @Perms('devices.manage') @Delete(':id/mappings/:mappingId') unmap(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Param('mappingId', ParseUUIDPipe) mappingId: string) { return this.biometric.unmap(a, id, mappingId); }
}

/** For a bridge program or any device that can send JSON. Authenticated with the device's key. */
@Controller('biometric')
class DeviceEventsController {
  constructor(private readonly biometric: BiometricService) {}

  @Public() @DeviceRoute() @Post('events') @HttpCode(200)
  async events(@Headers('x-device-key') key: string, @Body() dto: EventsDto) {
    const device = await this.biometric.deviceByKey(key);
    return this.biometric.receive(device, dto.events.map((e) => ({ deviceUserId: e.deviceUserId, at: new Date(e.timestamp) })));
  }

  @Public() @DeviceRoute() @Post('heartbeat') @HttpCode(200)
  async heartbeat(@Headers('x-device-key') key: string) {
    return this.biometric.heartbeat(await this.biometric.deviceByKey(key));
  }
}

/**
 * ZKTeco's push protocol carries no password, only the serial number, so it is off unless
 * ZKTECO_ENABLED=true, and ZKTECO_ALLOWED_IPS should name the salon's public address.
 */
@ApiExcludeController()
@Controller('iclock')
export class IclockController {
  constructor(private readonly biometric: BiometricService, @Inject(CONFIG) private readonly config: Config) {}

  private async device(req: Request & { clientIp?: string }, serial: unknown) {
    if (!this.config.zktecoEnabled) throw new NotFoundException();
    if (this.config.zktecoAllowedIps.length && !this.config.zktecoAllowedIps.includes(req.clientIp ?? '')) throw new ForbiddenException('Address not allowed.');
    return this.biometric.deviceBySerial(typeof serial === 'string' ? serial : undefined);
  }

  @Public() @DeviceRoute() @Raw() @Get(['cdata', 'cdata.aspx']) @Header('Content-Type', 'text/plain')
  async options(@Req() req: Request, @Query('SN') serial: string) {
    return this.biometric.handshake(await this.device(req, serial));
  }

  @Public() @DeviceRoute() @Raw() @Post(['cdata', 'cdata.aspx']) @HttpCode(200) @Header('Content-Type', 'text/plain')
  async data(@Req() req: Request, @Query('SN') serial: string, @Query('table') table: string, @Body() body: unknown) {
    const device = await this.device(req, serial);
    // Only attendance lines are used. Anything else (including templates) is acknowledged and discarded.
    return table === 'ATTLOG' && typeof body === 'string' ? this.biometric.attLog(device, body) : 'OK';
  }

  @Public() @DeviceRoute() @Raw() @Get(['getrequest', 'getrequest.aspx']) @Header('Content-Type', 'text/plain')
  async commands(@Req() req: Request, @Query('SN') serial: string) {
    return this.biometric.nextCommands(await this.device(req, serial));
  }

  @Public() @DeviceRoute() @Raw() @Post(['devicecmd', 'devicecmd.aspx']) @HttpCode(200) @Header('Content-Type', 'text/plain')
  async result(@Req() req: Request, @Query('SN') serial: string, @Body() body: unknown) {
    const device = await this.device(req, serial);
    return this.biometric.commandResults(device, typeof body === 'string' ? body : '');
  }
}

@Module({ imports: [AttendanceModule], controllers: [DevicesController, DeviceEventsController, IclockController], providers: [BiometricService], exports: [BiometricService] })
export class BiometricModule {}
