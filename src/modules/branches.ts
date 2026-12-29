// The salon's branches: their names, addresses and hours. Each one keeps its own sales, cash, stock and attendance.
import { BadRequestException, Body, ConflictException, Controller, Get, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsEmail, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import { CurrentActor, Perms, SignedIn, type Actor } from '../common/auth';
import { Trim } from '../common/http';
import { Audit } from '../common/shared';
import type { Branch } from '../core/types';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

class CreateBranchDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(80) name: string;
  @IsOptional() @Trim() @IsString() @MaxLength(300) address?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @Trim() @ValidateIf((_, v) => v !== '') @IsEmail({}, { message: 'Enter a valid email address' }) @MaxLength(120) email?: string;
  @IsOptional() @IsArray() @ArrayUnique() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) workingDays?: number[];
  @IsOptional() @Matches(HHMM, { message: 'Opening time must look like 10:00' }) workStart?: string;
  @IsOptional() @Matches(HHMM, { message: 'Closing time must look like 22:00' }) workEnd?: string;
  @IsOptional() @Trim() @Matches(/^(https:\/\/\S{1,490})?$/, { message: 'The map link must start with https://' }) mapUrl?: string;
  @IsOptional() @IsInt() @Min(0) @Max(1000) position?: number;
}
class UpdateBranchDto extends CreateBranchDto {
  @IsOptional() @Trim() @IsString() @MinLength(1) @MaxLength(80) declare name: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

export const toBranch = (r: any): Branch => ({
  id: r.id, name: r.name, address: r.address, phone: r.phone, email: r.email, workingDays: r.working_days,
  workStart: r.work_start, workEnd: r.work_end, mapUrl: r.map_url, active: r.active, position: r.position,
});

@Injectable()
export class BranchesService {
  constructor(@InjectDataSource() private readonly db: DataSource, private readonly audit: Audit) {}

  /** Every branch for those who manage them, otherwise the ones the person works at. */
  async list(actor: Actor): Promise<Branch[]> {
    const all = actor.allBranches || actor.permissions.includes('branches.manage');
    const rows = await this.db.query('SELECT * FROM branches WHERE $1 OR id = ANY($2) ORDER BY position, lower(name)',
      [all, actor.branches.map((b) => b.id)]);
    return rows.map(toBranch);
  }

  /** Open branches, for the salon's website. */
  async open(): Promise<Branch[]> {
    return (await this.db.query('SELECT * FROM branches WHERE active ORDER BY position, lower(name)')).map(toBranch);
  }

  private async find(id: string, m: EntityManager = this.db.manager): Promise<Branch> {
    const [row] = await m.query('SELECT * FROM branches WHERE id = $1', [id]);
    if (!row) throw new NotFoundException('Branch not found.');
    return toBranch(row);
  }

  private async assertNameFree(name: string, exceptId: string | null, m: EntityManager) {
    const [clash] = await m.query('SELECT 1 FROM branches WHERE lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2::uuid)', [name, exceptId]);
    if (clash) throw new ConflictException('A branch with this name exists.');
  }

  async create(actor: Actor, dto: CreateBranchDto) {
    const branch = await this.db.transaction(async (m) => {
      await m.query('LOCK TABLE branches IN SHARE ROW EXCLUSIVE MODE');
      await this.assertNameFree(dto.name, null, m);
      const [{ next }] = await m.query('SELECT coalesce(max(position), -1) + 1 AS next FROM branches');
      const [{ id }] = await m.query(
        `INSERT INTO branches (name, address, phone, email, working_days, work_start, work_end, map_url, position)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [dto.name, dto.address ?? '', dto.phone ?? '', dto.email ?? '', JSON.stringify(dto.workingDays ?? [0, 1, 2, 3, 4, 6]),
          dto.workStart ?? '10:00', dto.workEnd ?? '22:00', dto.mapUrl ?? '', dto.position ?? next]);
      // Whoever opens a branch works there, so they can see it straight away.
      if (!actor.allBranches && actor.staffId) await m.query('INSERT INTO staff_branches (staff_id, branch_id) VALUES ($1,$2)', [actor.staffId, id]);
      const saved = await this.find(id, m);
      await this.audit.log(actor, 'branches', 'create', id, undefined, saved, m);
      return saved;
    });
    return branch;
  }

  async update(actor: Actor, id: string, dto: UpdateBranchDto) {
    return this.db.transaction(async (m) => {
      await m.query('LOCK TABLE branches IN SHARE ROW EXCLUSIVE MODE');
      const before = await this.find(id, m);
      if (dto.name !== undefined) await this.assertNameFree(dto.name, id, m);
      if (dto.active === false && before.active) {
        const [{ n }] = await m.query('SELECT count(*)::int AS n FROM branches WHERE active AND id <> $1', [id]);
        if (!n) throw new BadRequestException('This is the only open branch. Open another one before closing it.');
      }
      const next = { ...before, ...Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined)) } as Branch;
      if (next.workStart === next.workEnd) throw new BadRequestException('Opening and closing times cannot be the same.');
      await m.query(
        `UPDATE branches SET name = $1, address = $2, phone = $3, email = $4, working_days = $5, work_start = $6, work_end = $7,
           map_url = $8, position = $9, active = $10 WHERE id = $11`,
        [next.name, next.address, next.phone, next.email, JSON.stringify(next.workingDays), next.workStart, next.workEnd,
          next.mapUrl, next.position, next.active, id]);
      const after = await this.find(id, m);
      await this.audit.log(actor, 'branches', 'update', id, before, after, m);
      return after;
    });
  }
}

@Controller('branches')
class BranchesController {
  constructor(private readonly branches: BranchesService) {}
  @SignedIn() @Get() list(@CurrentActor() a: Actor) { return this.branches.list(a); }
  @Perms('branches.manage') @Post() create(@CurrentActor() a: Actor, @Body() dto: CreateBranchDto) { return this.branches.create(a, dto); }
  @Perms('branches.manage') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateBranchDto) {
    return this.branches.update(a, id, dto);
  }
}

@Module({ controllers: [BranchesController], providers: [BranchesService], exports: [BranchesService] })
export class BranchesModule {}
