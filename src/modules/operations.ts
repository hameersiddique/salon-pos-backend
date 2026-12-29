// Expenses (kept apart from revenue) and product stock.
import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { PartialType } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import { CurrentActor, Perms, type Actor } from '../common/auth';
import { DateField, FilterQuery, MAX_AMOUNT, Trim } from '../common/http';
import { Audit, Notifier, SettingsStore } from '../common/shared';
import type { Expense, Product } from '../core/types';
import { addDays, dayKey } from '../core/util';

class ExpenseDto {
  @DateField() date: string;
  @Trim() @IsString() @MinLength(1) @MaxLength(60) category: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsInt() @Min(1) @Max(MAX_AMOUNT) amount: number;
}
class UpdateExpenseDto extends PartialType(ExpenseDto) {}

class ProductDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(100) name: string;
  @IsOptional() @IsString() @MaxLength(60) category?: string;
  @IsOptional() @IsString() @MaxLength(20) unit?: string;
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) lowStockAt?: number | null;
  @IsOptional() @IsBoolean() active?: boolean;
}
class UpdateProductDto extends PartialType(ProductDto) {}
class MovementDto {
  @IsIn(['purchase', 'usage', 'adjust']) type: 'purchase' | 'usage' | 'adjust';
  @IsInt() @Min(1) @Max(1_000_000) quantity: number;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
}

@Injectable()
export class ExpensesService {
  constructor(@InjectDataSource() private readonly db: DataSource, private readonly audit: Audit, private readonly settings: SettingsStore) {}

  private async select(where: string, params: unknown[], m: EntityManager = this.db.manager): Promise<Expense[]> {
    const rows = await m.query(
      `SELECT id, to_char(date, 'YYYY-MM-DD') AS date, category, description, amount, voided, created_by_name
       FROM expenses WHERE ${where} ORDER BY expenses.date DESC, created_at DESC`, params);
    return rows.map((e: any) => ({ id: e.id, date: e.date, category: e.category, description: e.description, amount: Number(e.amount), voided: e.voided, createdByName: e.created_by_name }));
  }

  private async find(id: string) {
    const [expense] = await this.select('id = $1', [id]);
    if (!expense) throw new NotFoundException('Expense not found.');
    return expense;
  }

  async list(q: FilterQuery) {
    const { timezone } = await this.settings.get();
    const to = q.to ?? dayKey(new Date(), timezone);
    return this.select('date BETWEEN $1 AND $2', [q.from ?? addDays(to, -29), to]);
  }

  async create(actor: Actor, dto: ExpenseDto) {
    if (!dto.date) throw new BadRequestException('Date is required.');
    const [{ id }] = await this.db.query(
      'INSERT INTO expenses (date, category, description, amount, created_by, created_by_name) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [dto.date, dto.category, dto.description ?? '', dto.amount, actor.id, actor.name]);
    const created = await this.find(id);
    await this.audit.log(actor, 'expenses', 'create', id, undefined, created);
    return created;
  }

  async update(actor: Actor, id: string, dto: UpdateExpenseDto) {
    const before = await this.find(id);
    if (before.voided) throw new ConflictException('A voided expense cannot be edited.');
    await this.db.query('UPDATE expenses SET date = $1, category = $2, description = $3, amount = $4 WHERE id = $5 AND NOT voided',
      [dto.date ?? before.date, dto.category ?? before.category, dto.description ?? before.description, dto.amount ?? before.amount, id]);
    const after = await this.find(id);
    await this.audit.log(actor, 'expenses', 'update', id, before, after);
    return after;
  }

  async void(actor: Actor, id: string) {
    const before = await this.find(id);
    await this.db.query('UPDATE expenses SET voided = true WHERE id = $1', [id]);
    await this.audit.log(actor, 'expenses', 'void', id, before);
    return this.find(id);
  }
}

@Injectable()
export class InventoryService {
  constructor(@InjectDataSource() private readonly db: DataSource, private readonly audit: Audit, private readonly notifier: Notifier) {}

  private async select(where: string, params: unknown[], m: EntityManager = this.db.manager): Promise<Product[]> {
    return m.query(`SELECT id, name, category, unit, stock, low_stock_at AS "lowStockAt", active FROM products ${where} ORDER BY lower(name)`, params);
  }
  list() {
    return this.select('', []);
  }
  private async find(id: string, m: EntityManager = this.db.manager) {
    const [product] = await this.select('WHERE id = $1', [id], m);
    if (!product) throw new NotFoundException('Product not found.');
    return product;
  }

  async create(actor: Actor, dto: ProductDto) {
    const [{ id }] = await this.db.query('INSERT INTO products (name, category, unit, low_stock_at, active) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [dto.name, dto.category ?? '', dto.unit || 'unit', dto.lowStockAt ?? 0, dto.active ?? true]);
    const created = await this.find(id);
    await this.audit.log(actor, 'inventory', 'create', id, undefined, created);
    return created;
  }

  async update(actor: Actor, id: string, dto: UpdateProductDto) {
    const before = await this.find(id);
    // Stock is deliberately absent: it only changes through recorded movements.
    await this.db.query('UPDATE products SET name = $1, category = $2, unit = $3, low_stock_at = $4, active = $5 WHERE id = $6',
      [dto.name ?? before.name, dto.category ?? before.category, dto.unit || before.unit, dto.lowStockAt ?? before.lowStockAt, dto.active ?? before.active, id]);
    const after = await this.find(id);
    await this.audit.log(actor, 'inventory', 'update', id, before, after);
    return after;
  }

  async move(actor: Actor, id: string, dto: MovementDto) {
    const delta = dto.type === 'purchase' ? dto.quantity : -dto.quantity;
    const product = await this.db.transaction(async (m) => {
      await this.find(id, m);
      // The condition is checked by the database, so two people cannot use the same last bottle.
      const [rows] = await m.query('UPDATE products SET stock = stock + $1 WHERE id = $2 AND stock + $1 >= 0 RETURNING id', [delta, id]);
      if (!rows.length) throw new BadRequestException('Not enough stock.');
      await m.query('INSERT INTO stock_movements (product_id, type, quantity, note, user_name) VALUES ($1,$2,$3,$4,$5)',
        [id, dto.type, dto.quantity, dto.note ?? '', actor.name]);
      const after = await this.find(id, m);
      await this.audit.log(actor, 'inventory', dto.type, id, { stock: after.stock - delta }, { stock: after.stock, quantity: dto.quantity, note: dto.note }, m);
      return after;
    });
    if (delta < 0 && product.stock <= product.lowStockAt) {
      await this.notifier.push('stock', `Low stock: ${product.name}`, `${product.stock} ${product.unit} left`, 'inventory.view');
    }
    return product;
  }
}

@Controller('expenses')
class ExpensesController {
  constructor(private readonly expenses: ExpensesService) {}
  @Perms('expenses.view') @Get() list(@Query() q: FilterQuery) { return this.expenses.list(q); }
  @Perms('expenses.manage') @Post() create(@CurrentActor() a: Actor, @Body() dto: ExpenseDto) { return this.expenses.create(a, dto); }
  @Perms('expenses.manage') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExpenseDto) { return this.expenses.update(a, id, dto); }
  @Perms('expenses.manage') @Post(':id/void') @HttpCode(200) void(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.expenses.void(a, id); }
}

@Controller('products')
class ProductsController {
  constructor(private readonly inventory: InventoryService) {}
  @Perms('inventory.view') @Get() list() { return this.inventory.list(); }
  @Perms('inventory.manage') @Post() create(@CurrentActor() a: Actor, @Body() dto: ProductDto) { return this.inventory.create(a, dto); }
  @Perms('inventory.manage') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateProductDto) { return this.inventory.update(a, id, dto); }
  @Perms('inventory.manage') @Post(':id/movements') @HttpCode(200) move(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MovementDto) { return this.inventory.move(a, id, dto); }
}

@Module({ controllers: [ExpensesController, ProductsController], providers: [ExpensesService, InventoryService] })
export class OperationsModule {}
