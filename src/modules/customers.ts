// Customer records. The normalised contact number is what identifies a person.
import { BadRequestException, Body, ConflictException, Controller, Get, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import { CurrentActor, Perms, type Actor } from '../common/auth';
import { likeTerm, PageQuery, pageOf, Trim } from '../common/http';
import { Audit, Notifier, SettingsStore } from '../common/shared';
import type { Customer } from '../core/types';
import { normalizePhone } from '../core/util';
import { CustomerRow } from '../database/entities';
import { TransactionStore } from './transaction-store';

class CustomerQuery extends PageQuery {
  @IsOptional() @IsIn(['recent', 'name', 'visits', 'spent', 'registered']) sort?: 'recent' | 'name' | 'visits' | 'spent' | 'registered';
}
class LookupQuery {
  @IsString() @MaxLength(30) phone: string;
}
class CreateCustomerDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(100) name: string;
  @IsString() @MaxLength(30) phone: string;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}
class UpdateCustomerDto {
  @IsOptional() @Trim() @IsString() @MinLength(1) @MaxLength(100) name?: string;
  @IsOptional() @IsString() @MaxLength(30) phone?: string;
  @IsOptional() @IsIn(['active', 'inactive', 'blocked']) status?: Customer['status'];
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

const SORTS = {
  recent: ['coalesce(c.last_visit_at, c.created_at)', 'DESC'], name: ['lower(c.name)', 'ASC'],
  visits: ['c.total_visits', 'DESC'], spent: ['c.total_spent', 'DESC'], registered: ['c.created_at', 'DESC'],
} as const;

export const toCustomer = (c: CustomerRow): Customer => ({
  id: c.id, name: c.name, phone: c.phone, status: c.status, notes: c.notes, totalVisits: c.totalVisits,
  totalSpent: c.totalSpent, stamps: c.loyaltyStamps, lastVisitAt: c.lastVisitAt?.toISOString() ?? null, createdAt: c.createdAt.toISOString(),
});

@Injectable()
export class CustomersService {
  constructor(
    @InjectDataSource() private readonly db: DataSource, private readonly audit: Audit, private readonly notifier: Notifier,
    private readonly settings: SettingsStore, private readonly store: TransactionStore,
  ) {}

  private async phoneOf(input: string): Promise<string> {
    const phone = normalizePhone(input, (await this.settings.get()).countryCode);
    if (!phone) throw new BadRequestException('Enter a valid contact number.');
    return phone;
  }

  async find(id: string, m: EntityManager = this.db.manager): Promise<Customer> {
    const row = await m.findOneBy(CustomerRow, { id });
    if (!row) throw new NotFoundException('Customer not found.');
    return toCustomer(row);
  }

  async list(q: CustomerQuery) {
    const { page, pageSize, skip } = pageOf(q);
    const [column, natural] = SORTS[q.sort ?? 'recent'];
    const direction = q.order ? q.order.toUpperCase() as 'ASC' | 'DESC' : natural;
    const query = this.db.getRepository(CustomerRow).createQueryBuilder('c');
    const search = q.search?.trim();
    if (search) {
      // A number typed in any format should still match the stored +965... form.
      const digits = search.replace(/[\s\-()+]/g, '');
      query.where('c.name ILIKE :name', { name: likeTerm(search) });
      if (/^\d+$/.test(digits)) query.orWhere('c.phone LIKE :digits', { digits: likeTerm(digits) });
    }
    const total = await query.getCount();
    const rows = await query.orderBy(column, direction).addOrderBy('c.id').offset(skip).limit(pageSize).getMany();
    return { items: rows.map(toCustomer), total, page, pageSize };
  }

  /** Customers are shared by every branch; their bills are shown from the branches this person works at. */
  private mine = (actor: Actor) => actor.branches.map((b) => b.id);

  async lookup(actor: Actor, input: string) {
    const phone = await this.phoneOf(input);
    const row = await this.db.getRepository(CustomerRow).findOneBy({ phone });
    return {
      phone, customer: row ? toCustomer(row) : null,
      transactions: row ? await this.store.load({ customerId: row.id, branchIds: this.mine(actor) }, { limit: 10 }) : [],
    };
  }

  async create(actor: Actor, dto: CreateCustomerDto) {
    const phone = await this.phoneOf(dto.phone);
    const inserted = await this.db.query(
      'INSERT INTO customers (name, phone, notes) VALUES ($1,$2,$3) ON CONFLICT (phone) DO NOTHING RETURNING id',
      [dto.name, phone, dto.notes ?? '']);
    if (!inserted.length) throw new ConflictException('A customer with this number is already registered.');
    const customer = await this.find(inserted[0].id);
    await this.audit.log(actor, 'customers', 'create', customer.id, undefined, { name: customer.name, phone });
    await this.notifier.push('customer', 'New customer registered', `${customer.name} (${phone})`, 'customers.view');
    return customer;
  }

  async update(actor: Actor, id: string, dto: UpdateCustomerDto) {
    const before = await this.find(id);
    const patch: Partial<CustomerRow> = {};
    if (dto.name != null) patch.name = dto.name;
    if (dto.phone != null) patch.phone = await this.phoneOf(dto.phone);
    if (dto.status != null) patch.status = dto.status;
    if (dto.notes != null) patch.notes = dto.notes;
    if (patch.phone && patch.phone !== before.phone && await this.db.getRepository(CustomerRow).existsBy({ phone: patch.phone })) {
      throw new ConflictException('Another customer already has this number.');
    }
    if (Object.keys(patch).length) await this.db.getRepository(CustomerRow).update(id, patch);
    const after = await this.find(id);
    await this.audit.log(actor, 'customers', 'update', id, before, after);
    return after;
  }

  async history(actor: Actor, id: string) {
    const customer = await this.find(id);
    return { customer, transactions: await this.store.load({ customerId: id, branchIds: this.mine(actor) }) };
  }
}

@Controller('customers')
class CustomersController {
  constructor(private readonly customers: CustomersService) {}
  @Perms('customers.view') @Get() list(@Query() q: CustomerQuery) { return this.customers.list(q); }
  @Perms('customers.view', 'transactions.create') @Get('lookup') lookup(@CurrentActor() a: Actor, @Query() q: LookupQuery) { return this.customers.lookup(a, q.phone); }
  @Perms('customers.create') @Post() create(@CurrentActor() a: Actor, @Body() dto: CreateCustomerDto) { return this.customers.create(a, dto); }
  @Perms('customers.view') @Get(':id') get(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.customers.history(a, id); }
  @Perms('customers.update') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCustomerDto) { return this.customers.update(a, id, dto); }
}

@Module({ controllers: [CustomersController], providers: [CustomersService] })
export class CustomersModule {}
