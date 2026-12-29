// The loyalty stamp card: setting it up, each customer's stamps, and corrections made by hand.
import { BadRequestException, Body, Controller, Get, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength, NotEquals } from 'class-validator';
import { DataSource } from 'typeorm';
import { CurrentActor, Perms, type Actor } from '../common/auth';
import { Trim } from '../common/http';
import { Audit, SettingsStore } from '../common/shared';
import type { LoyaltyProgram, StampEntry } from '../core/types';
import { CatalogModule, CatalogService } from './catalog';

class ProgramDto {
  @IsBoolean() enabled: boolean;
  @IsInt() @Min(1) @Max(100) stampsRequired: number;
  @IsOptional() @IsUUID() rewardServiceId: string | null;
  @IsArray() @ArrayMaxSize(200) @IsUUID('all', { each: true }) qualifyingServiceIds: string[];
}
class AdjustDto {
  @IsInt() @Min(-100) @Max(100) @NotEquals(0) change: number;
  @Trim() @IsString() @MinLength(1) @MaxLength(300) reason: string;
}

@Injectable()
export class LoyaltyService {
  constructor(
    @InjectDataSource() private readonly db: DataSource, private readonly audit: Audit,
    private readonly settings: SettingsStore, private readonly catalog: CatalogService,
  ) {}

  async program() {
    const { loyalty } = await this.settings.get();
    const [counts] = await this.db.query(
      `SELECT count(*) FILTER (WHERE loyalty_stamps > 0)::int AS collecting, count(*) FILTER (WHERE loyalty_stamps >= $1)::int AS ready
       FROM customers WHERE status <> 'blocked'`, [loyalty.stampsRequired]);
    const ready = await this.db.query(
      `SELECT id, name, phone, loyalty_stamps AS stamps, last_visit_at AS "lastVisitAt" FROM customers
       WHERE status <> 'blocked' AND loyalty_stamps >= $1 ORDER BY loyalty_stamps DESC, last_visit_at DESC NULLS LAST LIMIT 100`,
      [loyalty.stampsRequired]);
    return { program: loyalty, collecting: counts.collecting, readyCount: counts.ready, ready };
  }

  async save(actor: Actor, dto: ProgramDto): Promise<LoyaltyProgram> {
    const services = await this.catalog.services();
    const known = (id: string) => services.some((s) => s.id === id);
    if (dto.enabled && !dto.rewardServiceId) throw new BadRequestException('Choose the service given free.');
    if (dto.rewardServiceId && !known(dto.rewardServiceId)) throw new BadRequestException('The reward service was not found.');
    if (dto.qualifyingServiceIds.some((id) => !known(id))) throw new BadRequestException('A service that earns stamps was not found.');
    const program: LoyaltyProgram = {
      enabled: dto.enabled, stampsRequired: dto.stampsRequired, rewardServiceId: dto.rewardServiceId ?? null,
      qualifyingServiceIds: [...new Set(dto.qualifyingServiceIds)],
    };
    return this.db.transaction(async (m) => {
      await m.query('SELECT 1 FROM system_settings WHERE id = 1 FOR UPDATE');
      const before = await this.settings.get(m);
      await m.query('UPDATE system_settings SET data = $1 WHERE id = 1', [JSON.stringify({ ...before, loyalty: program })]);
      await this.audit.log(actor, 'loyalty', 'update', 'program', before.loyalty, program, m);
      return program;
    });
  }

  async history(customerId: string): Promise<{ stamps: number; entries: StampEntry[] }> {
    const [customer] = await this.db.query('SELECT loyalty_stamps FROM customers WHERE id = $1', [customerId]);
    if (!customer) throw new NotFoundException('Customer not found.');
    const rows = await this.db.query(
      `SELECT s.id, s.change, s.kind, s.reason, s.by_name, s.created_at, r.receipt_no FROM loyalty_stamps s
       LEFT JOIN receipts r ON r.transaction_id = s.transaction_id WHERE s.customer_id = $1 ORDER BY s.created_at DESC LIMIT 200`, [customerId]);
    return {
      stamps: customer.loyalty_stamps,
      entries: rows.map((r: any) => ({
        id: r.id, change: r.change, kind: r.kind, reason: r.reason, receiptNo: r.receipt_no, byName: r.by_name,
        createdAt: new Date(r.created_at).toISOString(),
      })),
    };
  }

  /** For example to carry over a paper card, or to fix a stamp given by mistake. */
  async adjust(actor: Actor, customerId: string, dto: AdjustDto) {
    await this.db.transaction(async (m) => {
      const [row] = await m.query('SELECT loyalty_stamps FROM customers WHERE id = $1 FOR UPDATE', [customerId]);
      if (!row) throw new NotFoundException('Customer not found.');
      if (row.loyalty_stamps + dto.change < 0) throw new BadRequestException(`This customer has only ${row.loyalty_stamps} stamps.`);
      await m.query('UPDATE customers SET loyalty_stamps = loyalty_stamps + $1 WHERE id = $2', [dto.change, customerId]);
      await m.query(
        "INSERT INTO loyalty_stamps (customer_id, change, kind, reason, by_user_id, by_name) VALUES ($1,$2,'adjust',$3,$4,$5)",
        [customerId, dto.change, dto.reason, actor.id, actor.name]);
      await this.audit.log(actor, 'loyalty', 'adjust', customerId, { stamps: row.loyalty_stamps },
        { stamps: row.loyalty_stamps + dto.change, reason: dto.reason }, m);
    });
    return this.history(customerId);
  }
}

@Controller('loyalty')
class LoyaltyController {
  constructor(private readonly loyalty: LoyaltyService) {}
  @Perms('loyalty.manage') @Get() program() { return this.loyalty.program(); }
  @Perms('loyalty.manage') @Patch() save(@CurrentActor() a: Actor, @Body() dto: ProgramDto) { return this.loyalty.save(a, dto); }
}

@Controller('customers')
class CustomerStampsController {
  constructor(private readonly loyalty: LoyaltyService) {}
  @Perms('customers.view', 'transactions.create') @Get(':id/stamps') history(@Param('id', ParseUUIDPipe) id: string) { return this.loyalty.history(id); }
  @Perms('loyalty.adjust') @Post(':id/stamps') adjust(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AdjustDto) {
    return this.loyalty.adjust(a, id, dto);
  }
}

@Module({ imports: [CatalogModule], controllers: [LoyaltyController, CustomerStampsController], providers: [LoyaltyService] })
export class LoyaltyModule {}
