// Services, deals and the registered-customer discount rules.
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { PartialType } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { DataSource, In, IsNull, type EntityManager } from 'typeorm';
import { CurrentActor, Perms, Public, type Actor } from '../common/auth';
import { DateField, MAX_AMOUNT, Trim } from '../common/http';
import { Audit, SettingsStore } from '../common/shared';
import { isLoyaltyOn } from '../core/loyalty';
import { dealOriginal, dealPrice, isDealAvailable } from '../core/pricing';
import type { Deal, DiscountRule, Service } from '../core/types';
import { CustomerDiscountRule, DealRow, DealService, DiscountRuleRow, ServiceRow } from '../database/entities';

class ServiceDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(100) name: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsInt() @Min(0) @Max(MAX_AMOUNT) price: number;
  @IsOptional() @IsInt() @Min(1) @Max(1440) durationMin?: number | null;
  @IsOptional() @IsBoolean() active?: boolean;
}
class UpdateServiceDto extends PartialType(ServiceDto) {}

class DealItemDto {
  @IsUUID() serviceId: string;
  @IsInt() @Min(1) @Max(99) quantity: number;
}
class DealDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(100) name: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => DealItemDto) items: DealItemDto[];
  @IsIn(['none', 'fixed', 'percent', 'price']) discountType: Deal['discountType'];
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT) discountValue?: number | null;
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT) promoPrice?: number | null;
  @DateField() promoStart?: string | null;
  @DateField() promoEnd?: string | null;
  @DateField() startDate?: string | null;
  @DateField() endDate?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(1_000_000) maxTotalUses?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(1_000_000) maxUsesPerCustomer?: number | null;
  @IsOptional() @IsBoolean() active?: boolean;
}
class UpdateDealDto extends PartialType(DealDto) {}

const CONDITIONS = ['every', 'first_visit', 'min_visits', 'every_nth_visit', 'min_spend', 'selected_customers'] as const;
class RuleDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(80) name: string;
  @IsIn(['fixed', 'percent']) type: 'fixed' | 'percent';
  @IsInt() @Min(1) @Max(MAX_AMOUNT) value: number;
  @IsIn(CONDITIONS) condition: DiscountRule['condition'];
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT) threshold?: number | null;
  @IsOptional() @IsArray() @ArrayMaxSize(2000) @IsUUID('all', { each: true }) customerIds?: string[];
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT) minAmount?: number | null;
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT) maxDiscount?: number | null;
  @DateField() startDate?: string | null;
  @DateField() endDate?: string | null;
  @IsOptional() @IsInt() @Min(-1000) @Max(1000) priority?: number | null;
  @IsOptional() @IsBoolean() active?: boolean;
}
class UpdateRuleDto extends PartialType(RuleDto) {}

/** Apply only the fields that were sent. */
const merge = <T extends object>(current: T, patch: object): T =>
  ({ ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) }) as T;

const checkDates = (start: string | null | undefined, end: string | null | undefined, label: string) => {
  if (start && end && end < start) throw new BadRequestException(`The ${label} end date is before its start date.`);
};

@Injectable()
export class CatalogService {
  constructor(@InjectDataSource() private readonly db: DataSource, private readonly audit: Audit, private readonly settings: SettingsStore) {}

  private toService(s: ServiceRow): Service {
    return { id: s.id, name: s.name, description: s.description, price: s.price, durationMin: s.durationMin, active: s.active, createdAt: s.createdAt.toISOString(), updatedAt: s.updatedAt.toISOString() };
  }

  async services(m: EntityManager = this.db.manager): Promise<Service[]> {
    return (await m.find(ServiceRow, { where: { deletedAt: IsNull() }, order: { createdAt: 'ASC', name: 'ASC' } })).map((s) => this.toService(s));
  }

  async deals(m: EntityManager = this.db.manager): Promise<Deal[]> {
    const rows = await m.find(DealRow, { where: { deletedAt: IsNull() }, order: { createdAt: 'ASC', name: 'ASC' } });
    const items = rows.length ? await m.find(DealService, { where: { dealId: In(rows.map((d) => d.id)) }, order: { position: 'ASC' } }) : [];
    return rows.map((d) => ({
      id: d.id, name: d.name, description: d.description, discountType: d.discountType, discountValue: d.discountValue,
      promoPrice: d.promoPrice, promoStart: d.promoStart, promoEnd: d.promoEnd, startDate: d.startDate, endDate: d.endDate,
      maxTotalUses: d.maxTotalUses, maxUsesPerCustomer: d.maxUsesPerCustomer, active: d.active,
      items: items.filter((i) => i.dealId === d.id).map((i) => ({ serviceId: i.serviceId, quantity: i.quantity })),
    }));
  }

  async rules(m: EntityManager = this.db.manager): Promise<DiscountRule[]> {
    const rows = await m.find(DiscountRuleRow, { where: { deletedAt: IsNull() }, order: { priority: 'DESC', createdAt: 'ASC' } });
    const links = await m.find(CustomerDiscountRule);
    const people: { id: string; name: string; phone: string }[] = links.length ? await m.query(
      'SELECT id, name, phone FROM customers WHERE id = ANY($1) ORDER BY lower(name)', [links.map((l) => l.customerId)]) : [];
    return rows.map((r) => ({
      id: r.id, name: r.name, type: r.type, value: r.value, condition: r.condition, threshold: r.threshold, minAmount: r.minAmount,
      maxDiscount: r.maxDiscount, startDate: r.startDate, endDate: r.endDate, priority: r.priority, active: r.active,
      customerIds: links.filter((l) => l.ruleId === r.id).map((l) => l.customerId),
      selectedCustomers: people.filter((c) => links.some((l) => l.ruleId === r.id && l.customerId === c.id)),
    }));
  }

  async dealViews() {
    const [deals, services, settings, today] = await Promise.all([this.deals(), this.services(), this.settings.get(), this.settings.today()]);
    return deals.map((d) => ({ ...d, original: dealOriginal(d, services), price: dealPrice(d, services, today, settings.precision), available: isDealAvailable(d, services, today) }));
  }

  // ---- Services ----
  private async serviceRow(id: string) {
    const row = await this.db.getRepository(ServiceRow).findOneBy({ id, deletedAt: IsNull() });
    if (!row) throw new NotFoundException('Service not found.');
    return row;
  }

  async createService(actor: Actor, dto: ServiceDto) {
    const { identifiers } = await this.db.getRepository(ServiceRow).insert({
      name: dto.name, description: dto.description ?? '', price: dto.price, durationMin: dto.durationMin ?? null, active: dto.active ?? true, updatedAt: new Date(),
    });
    const created = this.toService(await this.serviceRow(identifiers[0].id));
    await this.audit.log(actor, 'services', 'create', created.id, undefined, created);
    return created;
  }

  async updateService(actor: Actor, id: string, dto: UpdateServiceDto) {
    const before = this.toService(await this.serviceRow(id));
    const next = merge(before, dto);
    if (next.name == null || next.price == null) throw new BadRequestException('Name and price are required.');
    await this.db.getRepository(ServiceRow).update(id, { name: next.name, description: next.description ?? '', price: next.price, durationMin: next.durationMin, active: next.active ?? true, updatedAt: new Date() });
    const after = this.toService(await this.serviceRow(id));
    await this.audit.log(actor, 'services', 'update', id, before, after);
    return after;
  }

  async deleteService(actor: Actor, id: string) {
    const before = await this.serviceRow(id);
    const used = await this.db.query('SELECT 1 FROM deal_services ds JOIN deals d ON d.id = ds.deal_id WHERE ds.service_id = $1 AND d.deleted_at IS NULL LIMIT 1', [id]);
    if (used.length) throw new ConflictException('This service is part of a deal. Remove it from the deal or mark it inactive.');
    await this.db.getRepository(ServiceRow).update(id, { deletedAt: new Date(), active: false });
    await this.audit.log(actor, 'services', 'delete', id, this.toService(before));
    return { ok: true };
  }

  // ---- Deals ----
  private async findDeal(id: string, m: EntityManager = this.db.manager) {
    const deal = (await this.deals(m)).find((d) => d.id === id);
    if (!deal) throw new NotFoundException('Deal not found.');
    return deal;
  }

  async saveDeal(actor: Actor, id: string | null, dto: UpdateDealDto) {
    return this.db.transaction(async (m) => {
      const before = id ? await this.findDeal(id, m) : null;
      const next = merge(before ?? ({ description: '', discountValue: 0, promoPrice: null, promoStart: null, promoEnd: null, startDate: null, endDate: null, maxTotalUses: null, maxUsesPerCustomer: null, active: true } as unknown as Deal), dto);
      if (!next.name || !next.items?.length || !next.discountType) throw new BadRequestException('A deal needs a name, a discount type and at least one service.');
      const discountValue = next.discountValue ?? 0;
      if (next.discountType === 'percent' && discountValue > 10000) throw new BadRequestException('A discount cannot exceed 100%.');
      checkDates(next.startDate, next.endDate, 'deal');
      checkDates(next.promoStart, next.promoEnd, 'promotion');
      const ids = next.items.map((i) => i.serviceId);
      if (new Set(ids).size !== ids.length) throw new BadRequestException('A service is listed twice. Use its quantity instead.');
      if ((await m.countBy(ServiceRow, { id: In(ids), deletedAt: IsNull() })) !== ids.length) throw new BadRequestException('A selected service no longer exists.');
      const data = {
        name: next.name, description: next.description ?? '', discountType: next.discountType, discountValue, promoPrice: next.promoPrice,
        promoStart: next.promoStart, promoEnd: next.promoEnd, startDate: next.startDate, endDate: next.endDate,
        maxTotalUses: next.maxTotalUses, maxUsesPerCustomer: next.maxUsesPerCustomer, active: next.active ?? true, updatedAt: new Date(),
      };
      let dealId = id;
      if (dealId) await m.update(DealRow, dealId, data);
      else dealId = (await m.insert(DealRow, data)).identifiers[0].id as string;
      await m.delete(DealService, { dealId });
      for (const [position, item] of next.items.entries()) await m.insert(DealService, { dealId, serviceId: item.serviceId, quantity: item.quantity, position });
      const after = await this.findDeal(dealId, m);
      await this.audit.log(actor, 'deals', id ? 'update' : 'create', dealId, before ?? undefined, after, m);
      return after;
    });
  }

  async deleteDeal(actor: Actor, id: string) {
    const before = await this.findDeal(id);
    await this.db.getRepository(DealRow).update(id, { deletedAt: new Date(), active: false });
    await this.audit.log(actor, 'deals', 'delete', id, before);
    return { ok: true };
  }

  // ---- Customer discount rules ----
  private async findRule(id: string, m: EntityManager = this.db.manager) {
    const rule = (await this.rules(m)).find((r) => r.id === id);
    if (!rule) throw new NotFoundException('Discount rule not found.');
    return rule;
  }

  async saveRule(actor: Actor, id: string | null, dto: UpdateRuleDto) {
    return this.db.transaction(async (m) => {
      const before = id ? await this.findRule(id, m) : null;
      const next = merge(before ?? ({ threshold: 0, customerIds: [], minAmount: 0, maxDiscount: null, startDate: null, endDate: null, priority: 0, active: true } as unknown as DiscountRule), dto);
      if (!next.name || !next.type || !next.value || !next.condition) throw new BadRequestException('A rule needs a name, type, value and condition.');
      if (next.type === 'percent' && next.value > 10000) throw new BadRequestException('A discount cannot exceed 100%.');
      if (['min_visits', 'every_nth_visit', 'min_spend'].includes(next.condition) && !next.threshold) throw new BadRequestException('Set the number of visits or the spending amount for this rule.');
      checkDates(next.startDate, next.endDate, 'rule');
      const data = {
        name: next.name, type: next.type, value: next.value, condition: next.condition, threshold: next.threshold ?? 0, minAmount: next.minAmount ?? 0,
        maxDiscount: next.maxDiscount || null, startDate: next.startDate, endDate: next.endDate, priority: next.priority ?? 0, active: next.active ?? true, updatedAt: new Date(),
      };
      let ruleId = id;
      if (ruleId) await m.update(DiscountRuleRow, ruleId, data);
      else ruleId = (await m.insert(DiscountRuleRow, data)).identifiers[0].id as string;
      await m.delete(CustomerDiscountRule, { ruleId });
      if (next.condition === 'selected_customers') {
        for (const customerId of new Set(next.customerIds)) await m.insert(CustomerDiscountRule, { ruleId, customerId });
      }
      const after = await this.findRule(ruleId, m);
      await this.audit.log(actor, 'discounts', id ? 'update' : 'create', ruleId, before ?? undefined, after, m);
      return after;
    });
  }

  async deleteRule(actor: Actor, id: string) {
    const before = await this.findRule(id);
    await this.db.getRepository(DiscountRuleRow).update(id, { deletedAt: new Date(), active: false });
    await this.audit.log(actor, 'discounts', 'delete', id, before);
    return { ok: true };
  }
}

/** What the salon's public website may show. Only active services and deals on offer today; nothing internal. */
@Controller('public')
class PublicController {
  constructor(private readonly catalog: CatalogService, private readonly settings: SettingsStore, @InjectDataSource() private readonly db: DataSource) {}
  @Public() @Get('salon') async salon() {
    const [settings, services, deals, branches] = await Promise.all([
      this.settings.get(), this.catalog.services(), this.catalog.dealViews(),
      this.db.query('SELECT name, address, phone, email, working_days, work_start, work_end, map_url FROM branches WHERE active ORDER BY position, lower(name)'),
    ]);
    const name = (id: string) => services.find((s) => s.id === id)?.name ?? '';
    return {
      name: settings.salonName, address: settings.address, phone: settings.phone, email: settings.email, logo: settings.logo,
      currency: settings.currency, precision: settings.precision, timezone: settings.timezone, countryCode: settings.countryCode,
      workingDays: settings.workingDays, workStart: settings.workStart, workEnd: settings.workEnd,
      services: services.filter((s) => s.active).map((s) => ({ id: s.id, name: s.name, description: s.description, price: s.price, durationMin: s.durationMin })),
      deals: deals.filter((d) => d.available).map((d) => ({
        id: d.id, name: d.name, description: d.description, original: d.original, price: d.price, endDate: d.endDate,
        services: d.items.map((i) => ({ name: name(i.serviceId), quantity: i.quantity })),
      })),
      // The stamp card, when it is on and its reward is still on the price list.
      loyalty: isLoyaltyOn(settings.loyalty) && services.some((s) => s.id === settings.loyalty.rewardServiceId && s.active) ? {
        stampsRequired: settings.loyalty.stampsRequired, reward: name(settings.loyalty.rewardServiceId!),
        earnedWith: settings.loyalty.qualifyingServiceIds.map(name).filter(Boolean),
      } : null,
      // Open branches only: where to find them and when.
      branches: branches.map((b: any) => ({
        name: b.name, address: b.address, phone: b.phone, email: b.email, workingDays: b.working_days,
        workStart: b.work_start, workEnd: b.work_end, mapUrl: b.map_url,
      })),
    };
  }
}

@Controller('services')
class ServicesController {
  constructor(private readonly catalog: CatalogService) {}
  @Perms('catalog.view', 'transactions.create') @Get() list() { return this.catalog.services(); }
  @Perms('catalog.create') @Post() create(@CurrentActor() a: Actor, @Body() dto: ServiceDto) { return this.catalog.createService(a, dto); }
  @Perms('catalog.update') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateServiceDto) { return this.catalog.updateService(a, id, dto); }
  @Perms('catalog.delete') @Delete(':id') remove(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.catalog.deleteService(a, id); }
}

@Controller('deals')
class DealsController {
  constructor(private readonly catalog: CatalogService) {}
  @Perms('catalog.view', 'transactions.create') @Get() list() { return this.catalog.dealViews(); }
  @Perms('catalog.create') @Post() create(@CurrentActor() a: Actor, @Body() dto: DealDto) { return this.catalog.saveDeal(a, null, dto); }
  @Perms('catalog.update') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateDealDto) { return this.catalog.saveDeal(a, id, dto); }
  @Perms('catalog.delete') @Delete(':id') remove(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.catalog.deleteDeal(a, id); }
}

@Controller('discount-rules')
class RulesController {
  constructor(private readonly catalog: CatalogService) {}
  @Perms('discounts.manage') @Get() list() { return this.catalog.rules(); }
  @Perms('discounts.manage') @Post() create(@CurrentActor() a: Actor, @Body() dto: RuleDto) { return this.catalog.saveRule(a, null, dto); }
  @Perms('discounts.manage') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateRuleDto) { return this.catalog.saveRule(a, id, dto); }
  @Perms('discounts.manage') @Delete(':id') remove(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.catalog.deleteRule(a, id); }
}

@Module({ controllers: [PublicController, ServicesController, DealsController, RulesController], providers: [CatalogService], exports: [CatalogService] })
export class CatalogModule {}
