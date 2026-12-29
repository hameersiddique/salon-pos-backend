// Staff profiles, portal logins, reusable roles and per-person permission overrides.
import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseEnumPipe, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { PartialType } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, MaxLength, Min, Max, MinLength, ValidateBy, ValidateNested } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import { CurrentActor, Perms, type Actor } from '../common/auth';
import { scopeOf } from '../common/branch';
import { DateField, isSafeImage, isSafeImageUpTo, MAX_AMOUNT, Trim } from '../common/http';
import { Audit } from '../common/shared';
import { ALL_PERMISSIONS, can, effectivePermissions } from '../core/permissions';
import type { Role, Staff, StaffDay, StaffDocumentKind } from '../core/types';
import { normalizeCnic, passwordProblem } from '../core/util';
import { RolePermission, RoleRow, StaffDocument, StaffRole, StaffRow, User, UserPermission } from '../database/entities';
import { hashPassword } from './auth';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DOCUMENT_KINDS: StaffDocumentKind[] = ['cnic_front', 'cnic_back'];
/** A phone photo of a card, after the web app has shrunk it. */
const MAX_DOCUMENT_BYTES = 400_000;

class StaffDayDto {
  @IsInt() @Min(0) @Max(6) day: number;
  @Matches(HHMM, { message: 'Start time must look like 09:30' }) start: string;
  @Matches(HHMM, { message: 'End time must look like 18:00' }) end: string;
}

class StaffDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(100) name: string;
  @Transform(({ value }) => (typeof value === 'string' ? normalizeCnic(value) ?? value.trim() : value))
  @IsString() @Matches(/^\d{5}-\d{7}-\d$/, { message: 'CNIC must be 13 digits, such as 35202-1234567-1' }) cnic: string;
  @Trim() @IsString() @MinLength(3) @MaxLength(30) phone: string;
  @Trim() @IsEmail() @MaxLength(200) email: string;
  @IsOptional() @IsString() @MaxLength(300) address?: string;
  @IsOptional() @IsString() @ValidateBy({ name: 'image', validator: { validate: isSafeImage, defaultMessage: () => 'Profile picture must be a PNG or JPEG under 200 KB' } }) photo?: string;
  @Trim() @IsString() @MinLength(1) @MaxLength(100) designation: string;
  @DateField() joiningDate: string;
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT) salary?: number | null;
  @IsOptional() @IsIn(['active', 'inactive', 'suspended', 'terminated']) status?: Staff['status'];
  /** Null follows the salon's working days and hours. */
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(7) @ValidateNested({ each: true }) @Type(() => StaffDayDto) schedule?: StaffDayDto[] | null;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsUUID('all', { each: true }) roleIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsIn(ALL_PERMISSIONS, { each: true }) grants?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsIn(ALL_PERMISSIONS, { each: true }) denies?: string[];
  /** The branches they work at. Left out when creating: the branch chosen at the top of the screen. */
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @IsUUID('all', { each: true }) branchIds?: string[];
}
class UpdateStaffDto extends PartialType(StaffDto) {}
class DocumentDto {
  @IsString() @ValidateBy({ name: 'document', validator: { validate: (v: string) => !!v && isSafeImageUpTo(v, MAX_DOCUMENT_BYTES), defaultMessage: () => 'The card image must be a PNG or JPEG under 400 KB' } }) data: string;
}
class AccessDto {
  @IsBoolean() enabled: boolean;
  @IsOptional() @IsString() @MaxLength(128) password?: string;
}
class RoleDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(60) name: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsArray() @ArrayMaxSize(200) @IsIn(ALL_PERMISSIONS, { each: true }) permissions: string[];
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** One entry per weekday, each with a real length of time. */
function cleanSchedule(schedule: StaffDayDto[] | null | undefined): StaffDay[] | null {
  if (!schedule) return null;
  if (new Set(schedule.map((d) => d.day)).size !== schedule.length) throw new BadRequestException('Each working day can be listed only once.');
  if (schedule.some((d) => d.start === d.end)) throw new BadRequestException('A working day needs different start and end times.');
  return schedule.map(({ day, start, end }) => ({ day, start, end })).sort((a, b) => a.day - b.day);
}

/** Only people who may edit staff see a full CNIC. */
const maskCnic = (cnic: string) => (cnic ? `${cnic.slice(0, 5)}-*******-${cnic.slice(-1)}` : '');

/** Nobody may hand out a permission they do not hold themselves. */
function assertMayGrant(actor: Actor, permissions: string[]) {
  const extra = [...new Set(permissions.filter((p) => !can(actor, p)))];
  if (extra.length) throw new ForbiddenException(`You cannot grant permissions you do not have: ${extra.join(', ')}.`);
}

@Injectable()
export class StaffService {
  constructor(@InjectDataSource() private readonly db: DataSource, private readonly audit: Audit) {}

  async all(m: EntityManager = this.db.manager): Promise<Staff[]> {
    // One after another: inside a transaction there is only one connection to share.
    const rows = await m.find(StaffRow, { order: { name: 'ASC' } });
    const users = await m.find(User);
    const roles = await m.find(StaffRole);
    const overrides = await m.find(UserPermission);
    const branches: { staff_id: string; branch_id: string }[] = await m.query('SELECT staff_id, branch_id FROM staff_branches');
    const documents: { staff_id: string; kind: StaffDocumentKind }[] = await m.query('SELECT staff_id, kind FROM staff_documents');
    const has = (id: string, kind: StaffDocumentKind) => documents.some((d) => d.staff_id === id && d.kind === kind);
    return rows.map((s) => ({
      id: s.id, name: s.name, phone: s.phone, email: s.email, address: s.address, photo: s.photo, cnic: s.cnic, designation: s.designation,
      joiningDate: s.joiningDate, salary: s.salary, status: s.status, schedule: s.schedule ?? null,
      hasCnicFront: has(s.id, 'cnic_front'), hasCnicBack: has(s.id, 'cnic_back'),
      userId: users.find((u) => u.staffId === s.id)?.id ?? null, portalEnabled: s.portalEnabled,
      roleIds: roles.filter((r) => r.staffId === s.id).map((r) => r.roleId),
      grants: overrides.filter((o) => o.staffId === s.id && o.effect === 'allow').map((o) => o.permissionKey),
      denies: overrides.filter((o) => o.staffId === s.id && o.effect === 'deny').map((o) => o.permissionKey),
      branchIds: branches.filter((b) => b.staff_id === s.id).map((b) => b.branch_id),
      createdAt: s.createdAt.toISOString(),
    }));
  }

  private async find(id: string, m: EntityManager = this.db.manager, actor?: Actor): Promise<Staff> {
    const found = (await this.all(m)).find((s) => s.id === id);
    if (!found || (actor && !this.visible(actor, found))) throw new NotFoundException('Staff member not found.');
    return found;
  }

  /** People see the staff of their own branches; those with every branch see everyone. */
  private visible(actor: Actor, s: Staff) {
    return actor.allBranches || s.branchIds.some((id) => actor.branches.some((b) => b.id === id));
  }

  /**
   * Saves where someone works. Branches the editor cannot see are left as they were, and a person cannot be placed
   * in a branch the editor does not work in.
   */
  private async saveBranches(actor: Actor, m: EntityManager, staffId: string, wanted: string[], before: string[]) {
    const mine = new Set(actor.branches.map((b) => b.id));
    if (wanted.some((id) => !mine.has(id))) throw new BadRequestException('You can only choose branches you work at.');
    const next = [...new Set([...before.filter((id) => !mine.has(id)), ...wanted])];
    if (!next.length) throw new BadRequestException('Choose at least one branch.');
    await m.query('DELETE FROM staff_branches WHERE staff_id = $1', [staffId]);
    for (const branchId of next) await m.query('INSERT INTO staff_branches (staff_id, branch_id) VALUES ($1,$2)', [staffId, branchId]);
  }

  private async rolePermissions(roleIds: string[], m: EntityManager): Promise<string[]> {
    if (!roleIds.length) return [];
    const rows = await m.query('SELECT permission_key FROM role_permissions WHERE role_id = ANY($1)', [roleIds]);
    return rows.map((r: { permission_key: string }) => r.permission_key);
  }

  /** A person cannot manage someone more powerful than themselves, or else they could take over that account. */
  private async assertMayManage(actor: Actor, target: Staff, m: EntityManager) {
    if (actor.isSuperAdmin) return;
    const theirs = effectivePermissions(await this.rolePermissions(target.roleIds, m), target.grants, target.denies);
    if (theirs.some((p) => !can(actor, p))) {
      throw new ForbiddenException('This person has permissions you do not have, so only an administrator can change their account.');
    }
  }

  private async saveAccess(m: EntityManager, staffId: string, roleIds: string[], grants: string[], denies: string[]) {
    if (roleIds.length && (await m.query('SELECT count(*)::int AS n FROM roles WHERE id = ANY($1)', [roleIds]))[0].n !== new Set(roleIds).size) {
      throw new BadRequestException('One of the selected roles no longer exists.');
    }
    await m.delete(StaffRole, { staffId });
    await m.delete(UserPermission, { staffId });
    for (const roleId of new Set(roleIds)) await m.insert(StaffRole, { staffId, roleId });
    const overrides = new Map<string, 'allow' | 'deny'>([...grants.map((p) => [p, 'allow'] as const), ...denies.map((p) => [p, 'deny'] as const)]);
    for (const [permissionKey, effect] of overrides) await m.insert(UserPermission, { staffId, permissionKey, effect });
  }

  /** Salary and the full CNIC are only for people who may edit staff. */
  private shown(actor: Actor, s: Staff): Staff {
    return can(actor, 'staff.update') ? s : { ...s, salary: null, cnic: maskCnic(s.cnic) };
  }

  /** Staff of the chosen branch, or of every branch the person can see. */
  async scoped(actor: Actor, m: EntityManager = this.db.manager) {
    const scope = scopeOf(actor);
    return (await this.all(m)).filter((s) => s.branchIds.some((id) => scope.includes(id)));
  }

  /** May this person look at that staff member's records? */
  async canSee(actor: Actor, staffId: string, m: EntityManager = this.db.manager) {
    const [row] = await m.query('SELECT 1 FROM staff_branches WHERE staff_id = $1 AND branch_id = ANY($2) LIMIT 1', [staffId, actor.branches.map((b) => b.id)]);
    return !!row || actor.allBranches;
  }

  list(actor: Actor) {
    return this.scoped(actor).then((list) => list.map((s) => this.shown(actor, s)));
  }

  private async assertCnicFree(cnic: string, exceptId: string | null, m: EntityManager) {
    const [clash] = await m.query('SELECT name FROM staff WHERE cnic = $1 AND ($2::uuid IS NULL OR id <> $2::uuid)', [cnic, exceptId]);
    if (clash) throw new ConflictException(`${clash.name} is already registered with this CNIC.`);
  }

  /** Names for pick lists: the staff of the chosen branch (or of all the person's branches). */
  async options(actor: Actor) {
    const [staff, users] = await Promise.all([
      this.db.query(`SELECT id, name FROM staff s WHERE status = 'active'
        AND EXISTS (SELECT 1 FROM staff_branches sb WHERE sb.staff_id = s.id AND sb.branch_id = ANY($1)) ORDER BY name`, [scopeOf(actor)]),
      this.db.query('SELECT id, name FROM users ORDER BY name'),
    ]);
    return { staff, users };
  }

  create(actor: Actor, dto: StaffDto) {
    return this.db.transaction(async (m) => {
      const roleIds = dto.roleIds ?? [];
      const grants = dto.grants ?? [];
      assertMayGrant(actor, [...(await this.rolePermissions(roleIds, m)), ...grants]);
      await this.assertCnicFree(dto.cnic, null, m);
      const { identifiers } = await m.insert(StaffRow, {
        name: dto.name, phone: dto.phone, email: dto.email.toLowerCase(), address: dto.address ?? '', photo: dto.photo ?? '',
        cnic: dto.cnic, designation: dto.designation, joiningDate: dto.joiningDate, salary: can(actor, 'staff.update') ? dto.salary ?? null : null,
        status: dto.status ?? 'active', schedule: cleanSchedule(dto.schedule), portalEnabled: false,
      });
      const id = identifiers[0].id as string;
      await this.saveAccess(m, id, roleIds, grants, dto.denies ?? []);
      const home = dto.branchIds ?? (actor.branch ? [actor.branch] : actor.branches.length === 1 ? [actor.branches[0].id] : []);
      if (!home.length) throw new BadRequestException('Choose the branches this person works at.');
      await this.saveBranches(actor, m, id, home, []);
      await this.audit.log(actor, 'staff', 'create', id, undefined, { ...dto }, m);
      return this.shown(actor, await this.find(id, m));
    });
  }

  update(actor: Actor, id: string, dto: UpdateStaffDto) {
    return this.db.transaction(async (m) => {
      const before = await this.find(id, m, actor);
      await this.assertMayManage(actor, before, m);
      const roleIds = dto.roleIds ?? before.roleIds;
      const grants = dto.grants ?? before.grants;
      const denies = dto.denies ?? before.denies;
      const accessChanged = !sameSet(roleIds, before.roleIds) || !sameSet(grants, before.grants) || !sameSet(denies, before.denies);
      const own = before.userId === actor.id;
      const branchesChanged = !!dto.branchIds && !sameSet(dto.branchIds, before.branchIds);
      if (own && !actor.isSuperAdmin && (accessChanged || branchesChanged || (dto.status && dto.status !== before.status))) {
        throw new ForbiddenException('You cannot change your own access.');
      }
      if (branchesChanged) await this.saveBranches(actor, m, id, dto.branchIds!, before.branchIds);
      if (accessChanged) {
        assertMayGrant(actor, [...(await this.rolePermissions(roleIds, m)), ...grants]);
        await this.saveAccess(m, id, roleIds, grants, denies);
      }
      // null clears the optional fields; for required fields it means "leave as is".
      const changes: Partial<StaffRow> = {};
      if (dto.name != null) changes.name = dto.name;
      if (dto.phone != null) changes.phone = dto.phone;
      if (dto.email != null) changes.email = dto.email.toLowerCase();
      if (dto.address != null) changes.address = dto.address;
      if (dto.photo != null) changes.photo = dto.photo;
      if (dto.cnic != null && dto.cnic !== before.cnic) {
        await this.assertCnicFree(dto.cnic, id, m);
        changes.cnic = dto.cnic;
      }
      if (dto.designation != null) changes.designation = dto.designation;
      if (dto.joiningDate != null) changes.joiningDate = dto.joiningDate;
      if (dto.status != null) changes.status = dto.status;
      if (dto.salary !== undefined) changes.salary = dto.salary;
      if (dto.schedule !== undefined) changes.schedule = cleanSchedule(dto.schedule);
      if (Object.keys(changes).length) await m.update(StaffRow, id, changes);
      if (before.userId) {
        await m.update(User, before.userId, { ...(changes.name ? { name: changes.name } : {}), ...(changes.email ? { email: changes.email } : {}), staffId: id });
        if (changes.status && changes.status !== 'active') await this.revoke(before.userId, m);
      }
      const after = await this.find(id, m);
      await this.audit.log(actor, 'staff', 'update', id, before, after, m);
      return this.shown(actor, after);
    });
  }

  private async revoke(userId: string, m: EntityManager): Promise<number> {
    const result = await m.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'revoked_by_admin' WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
    return result[1] ?? 0;
  }

  private async target(actor: Actor, id: string, m: EntityManager) {
    const staff = await this.find(id, m, actor);
    if (staff.userId === actor.id && !actor.isSuperAdmin) throw new ForbiddenException('You cannot change your own access.');
    await this.assertMayManage(actor, staff, m);
    return staff;
  }

  setAccess(actor: Actor, id: string, dto: AccessDto) {
    return this.db.transaction(async (m) => {
      const staff = await this.target(actor, id, m);
      const password = dto.password ?? '';
      if (password) {
        const problem = passwordProblem(password);
        if (problem) throw new BadRequestException(problem);
      }
      let userId = staff.userId;
      if (dto.enabled && !userId) {
        if (!password) throw new BadRequestException('Set a password to create the login.');
        const clash = await m.getRepository(User).createQueryBuilder('u').where('lower(u.email) = :email', { email: staff.email }).getExists();
        if (clash) throw new ConflictException('Another login already uses this email.');
        const { identifiers } = await m.insert(User, { name: staff.name, email: staff.email, passwordHash: await hashPassword(password), isSuperAdmin: false, staffId: id, failedAttempts: 0 });
        userId = identifiers[0].id as string;
      } else if (userId && password) {
        await m.update(User, userId, { passwordHash: await hashPassword(password), failedAttempts: 0, lockedUntil: null });
        await this.revoke(userId, m);
      }
      await m.update(StaffRow, id, { portalEnabled: dto.enabled });
      if (!dto.enabled && userId) await this.revoke(userId, m);
      await this.audit.log(actor, 'staff', dto.enabled ? (password ? 'access_password_set' : 'access_enabled') : 'access_disabled', id, undefined, undefined, m);
      return this.find(id, m);
    });
  }

  revokeSessions(actor: Actor, id: string) {
    return this.db.transaction(async (m) => {
      const staff = await this.target(actor, id, m);
      const revoked = staff.userId ? await this.revoke(staff.userId, m) : 0;
      await this.audit.log(actor, 'staff', 'sessions_revoked', id, undefined, { revoked }, m);
      return { revoked };
    });
  }

  async activity(actor: Actor, id: string) {
    const staff = await this.find(id, undefined, actor);
    await this.assertMayManage(actor, staff, this.db.manager);
    const rows = await this.db.query(
      `SELECT id::text, created_at, user_name, module, action, record_id, ip FROM audit_logs
       WHERE user_id = $1 ORDER BY id DESC LIMIT 100`, [staff.userId]);
    return rows.map((r: any) => ({ id: r.id, createdAt: r.created_at, userName: r.user_name, module: r.module, action: r.action, recordId: r.record_id, ip: r.ip }));
  }

  // ---- CNIC card images: kept apart from the profile so staff lists stay small ----
  async document(actor: Actor, id: string, kind: StaffDocumentKind) {
    const staff = await this.find(id, undefined, actor);
    await this.assertMayManage(actor, staff, this.db.manager);
    const row = await this.db.getRepository(StaffDocument).findOneBy({ staffId: id, kind });
    if (!row) throw new NotFoundException('No image has been uploaded.');
    return { kind, data: row.data, uploadedByName: row.uploadedByName, createdAt: row.createdAt.toISOString() };
  }

  saveDocument(actor: Actor, id: string, kind: StaffDocumentKind, dto: DocumentDto) {
    return this.db.transaction(async (m) => {
      const staff = await this.find(id, m, actor);
      await this.assertMayManage(actor, staff, m);
      const replaced = kind === 'cnic_front' ? staff.hasCnicFront : staff.hasCnicBack;
      await m.query(
        `INSERT INTO staff_documents (staff_id, kind, data, uploaded_by, uploaded_by_name) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (staff_id, kind) DO UPDATE SET data = EXCLUDED.data, uploaded_by = EXCLUDED.uploaded_by,
           uploaded_by_name = EXCLUDED.uploaded_by_name, created_at = now()`,
        [id, kind, dto.data, actor.id, actor.name]);
      await this.audit.log(actor, 'staff', replaced ? 'document_replaced' : 'document_uploaded', id, undefined, { kind }, m);
      return this.shown(actor, await this.find(id, m));
    });
  }

  removeDocument(actor: Actor, id: string, kind: StaffDocumentKind) {
    return this.db.transaction(async (m) => {
      const staff = await this.find(id, m, actor);
      await this.assertMayManage(actor, staff, m);
      await m.delete(StaffDocument, { staffId: id, kind });
      await this.audit.log(actor, 'staff', 'document_removed', id, undefined, { kind }, m);
      return this.shown(actor, await this.find(id, m));
    });
  }

  // ---- Roles ----
  async roles(): Promise<Role[]> {
    const [roles, links] = await Promise.all([this.db.getRepository(RoleRow).find({ order: { name: 'ASC' } }), this.db.getRepository(RolePermission).find()]);
    return roles.map((r) => ({ id: r.id, name: r.name, description: r.description, permissions: links.filter((l) => l.roleId === r.id).map((l) => l.permissionKey) }));
  }

  private async findRole(id: string): Promise<Role> {
    const role = (await this.roles()).find((r) => r.id === id);
    if (!role) throw new NotFoundException('Role not found.');
    return role;
  }

  async saveRole(actor: Actor, id: string | null, dto: RoleDto) {
    const before = id ? await this.findRole(id) : null;
    assertMayGrant(actor, [...dto.permissions, ...(before?.permissions ?? [])]);
    const roleId = await this.db.transaction(async (m) => {
      let target = id;
      const data = { name: dto.name, description: dto.description ?? '' };
      if (target) await m.update(RoleRow, target, data);
      else target = (await m.insert(RoleRow, data)).identifiers[0].id as string;
      await m.delete(RolePermission, { roleId: target });
      for (const permissionKey of new Set(dto.permissions)) await m.insert(RolePermission, { roleId: target, permissionKey });
      await this.audit.log(actor, 'roles', id ? 'update' : 'create', target, before ?? undefined, dto, m);
      return target;
    });
    return this.findRole(roleId);
  }

  async deleteRole(actor: Actor, id: string) {
    const role = await this.findRole(id);
    assertMayGrant(actor, role.permissions);
    if (await this.db.getRepository(StaffRole).countBy({ roleId: id })) throw new ConflictException('Staff still have this role. Reassign them first.');
    await this.db.getRepository(RoleRow).delete(id);
    await this.audit.log(actor, 'roles', 'delete', id, role);
    return { ok: true };
  }
}

@Controller('staff')
class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Perms('staff.view') @Get()
  list(@CurrentActor() actor: Actor) { return this.staff.list(actor); }

  /** Names only, for filter lists. */
  @Perms('dashboard.view', 'reports.view', 'attendance.view', 'attendance.manage', 'transactions.view', 'transactions.create', 'staff.view', 'devices.manage') @Get('options')
  options(@CurrentActor() actor: Actor) { return this.staff.options(actor); }

  @Perms('staff.create') @Post()
  create(@CurrentActor() actor: Actor, @Body() dto: StaffDto) { return this.staff.create(actor, dto); }

  @Perms('staff.update') @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateStaffDto) { return this.staff.update(actor, id, dto); }

  @Perms('staff.update') @Post(':id/access') @HttpCode(200)
  access(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AccessDto) { return this.staff.setAccess(actor, id, dto); }

  @Perms('staff.update') @Post(':id/revoke-sessions') @HttpCode(200)
  revoke(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.staff.revokeSessions(actor, id); }

  @Perms('staff.update') @Get(':id/documents/:kind')
  document(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @Param('kind', new ParseEnumPipe(DOCUMENT_KINDS)) kind: StaffDocumentKind) {
    return this.staff.document(actor, id, kind);
  }

  @Perms('staff.update') @Post(':id/documents/:kind') @HttpCode(200)
  saveDocument(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @Param('kind', new ParseEnumPipe(DOCUMENT_KINDS)) kind: StaffDocumentKind, @Body() dto: DocumentDto) {
    return this.staff.saveDocument(actor, id, kind, dto);
  }

  @Perms('staff.update') @Delete(':id/documents/:kind')
  removeDocument(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @Param('kind', new ParseEnumPipe(DOCUMENT_KINDS)) kind: StaffDocumentKind) {
    return this.staff.removeDocument(actor, id, kind);
  }

  @Perms('staff.update') @Get(':id/activity')
  activity(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.staff.activity(actor, id); }
}

@Controller('roles')
class RolesController {
  constructor(private readonly staff: StaffService) {}

  @Perms('roles.manage', 'staff.view') @Get()
  list() { return this.staff.roles(); }

  @Perms('roles.manage') @Post()
  create(@CurrentActor() actor: Actor, @Body() dto: RoleDto) { return this.staff.saveRole(actor, null, dto); }

  @Perms('roles.manage') @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RoleDto) { return this.staff.saveRole(actor, id, dto); }

  @Perms('roles.manage') @Delete(':id')
  remove(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.staff.deleteRole(actor, id); }
}

@Module({ controllers: [StaffController, RolesController], providers: [StaffService], exports: [StaffService] })
export class StaffModule {}
