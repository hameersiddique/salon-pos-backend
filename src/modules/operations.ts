// Expenses (kept apart from revenue) and product stock.
import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { PartialType } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import { CurrentActor, Perms, type Actor } from '../common/auth';
import { DateField, FilterQuery, MAX_AMOUNT, Trim } from '../common/http';
import { assertInScope, scopeOf, workingBranch } from '../common/branch';
import { drawerMoment } from '../common/drawer';
import { Audit, Notifier, SettingsStore } from '../common/shared';
import type { Expense, Product } from '../core/types';
import { addDays, dayKey } from '../core/util';

class ExpenseDto {
  @DateField() date: string;
  @Trim() @IsString() @MinLength(1) @MaxLength(60) category: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsInt() @Min(1) @Max(MAX_AMOUNT) amount: number;
  /** Paid with cash from the counter drawer. */
  @IsOptional() @IsBoolean() paidFromDrawer?: boolean;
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
    const rows: any[] = await m.query(
      `SELECT e.id, to_char(e.date, 'YYYY-MM-DD') AS date, e.category, e.description, e.amount, e.paid_from_drawer, e.voided,
         e.created_by_name, e.branch_id, b.name AS branch_name
       FROM expenses e JOIN branches b ON b.id = e.branch_id WHERE ${where} ORDER BY e.date DESC, e.created_at DESC`, params);
    return rows.map((e: any) => ({
      id: e.id, date: e.date, category: e.category, description: e.description, amount: Number(e.amount),
      paidFromDrawer: e.paid_from_drawer, voided: e.voided, createdByName: e.created_by_name, branchId: e.branch_id, branchName: e.branch_name,
    }));
  }

  private async find(id: string, m: EntityManager = this.db.manager, actor?: Actor) {
    const [expense] = await this.select('e.id = $1', [id], m);
    if (!expense) throw new NotFoundException('Expense not found.');
    if (actor) assertInScope(actor, expense.branchId, 'Expense');
    return expense;
  }

  /**
   * Cash paid from the drawer is part of the cash count that covered it. Once that count is closed, changing the
   * expense would make the closing wrong, so it is refused until the closing is voided.
   */
  private async assertNotCounted(m: EntityManager, id: string, before: Expense, after?: Partial<Expense>) {
    const touchesDrawer = before.paidFromDrawer || after?.paidFromDrawer === true;
    if (!touchesDrawer) return;
    const [row] = await m.query(
      `SELECT 1 FROM expenses e WHERE e.id = $1
         AND e.created_at <= (SELECT max(closed_at) FROM cash_closings c WHERE c.branch_id = e.branch_id AND NOT c.voided)`, [id]);
    if (row) throw new ConflictException('This cash was already counted in a closed cash drawer. Void that closing first, or record a new expense.');
  }

  async list(actor: Actor, q: FilterQuery) {
    const { timezone } = await this.settings.get();
    const to = q.to ?? dayKey(new Date(), timezone);
    return this.select('e.date BETWEEN $1 AND $2 AND e.branch_id = ANY($3)', [q.from ?? addDays(to, -29), to, scopeOf(actor)]);
  }

  async create(actor: Actor, dto: ExpenseDto) {
    if (!dto.date) throw new BadRequestException('Date is required.');
    const branchId = workingBranch(actor);
    return this.db.transaction(async (m) => {
      const at = await drawerMoment(m);
      const [{ id }] = await m.query(
        `INSERT INTO expenses (date, category, description, amount, paid_from_drawer, created_by, created_by_name, created_at, branch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [dto.date, dto.category, dto.description ?? '', dto.amount, dto.paidFromDrawer ?? false, actor.id, actor.name, at, branchId]);
      const created = await this.find(id, m);
      await this.audit.log(actor, 'expenses', 'create', id, undefined, created, m);
      return created;
    });
  }

  async update(actor: Actor, id: string, dto: UpdateExpenseDto) {
    return this.db.transaction(async (m) => {
      await drawerMoment(m);
      const before = await this.find(id, m, actor);
      if (before.voided) throw new ConflictException('A voided expense cannot be edited.');
      const drawerChanged = (dto.amount !== undefined && dto.amount !== before.amount)
        || (dto.paidFromDrawer !== undefined && dto.paidFromDrawer !== before.paidFromDrawer);
      if (drawerChanged) await this.assertNotCounted(m, id, before, dto);
      await m.query('UPDATE expenses SET date = $1, category = $2, description = $3, amount = $4, paid_from_drawer = $5 WHERE id = $6 AND NOT voided',
        [dto.date ?? before.date, dto.category ?? before.category, dto.description ?? before.description, dto.amount ?? before.amount,
          dto.paidFromDrawer ?? before.paidFromDrawer, id]);
      const after = await this.find(id, m);
      await this.audit.log(actor, 'expenses', 'update', id, before, after, m);
      return after;
    });
  }

  async void(actor: Actor, id: string) {
    return this.db.transaction(async (m) => {
      await drawerMoment(m);
      const before = await this.find(id, m, actor);
      if (before.voided) return before;
      await this.assertNotCounted(m, id, before);
      await m.query('UPDATE expenses SET voided = true WHERE id = $1', [id]);
      await this.audit.log(actor, 'expenses', 'void', id, before, undefined, m);
      return this.find(id, m);
    });
  }
}

@Injectable()
export class InventoryService {
  constructor(@InjectDataSource() private readonly db: DataSource, private readonly audit: Audit, private readonly notifier: Notifier) {}

  /** Products with their stock in the given branches: added up, and branch by branch. */
  private async select(branchIds: string[], where: string, params: unknown[], m: EntityManager = this.db.manager): Promise<Product[]> {
    const rows = await m.query(
      `SELECT p.id, p.name, p.category, p.unit, p.low_stock_at AS "lowStockAt", p.active,
         (SELECT coalesce(sum(s.stock), 0)::int FROM product_stock s WHERE s.product_id = p.id AND s.branch_id = ANY($1)) AS stock,
         (SELECT coalesce(json_agg(json_build_object('branchId', b.id, 'branchName', b.name, 'stock', coalesce(s.stock, 0))
             ORDER BY b.position, lower(b.name)), '[]')
          FROM branches b LEFT JOIN product_stock s ON s.branch_id = b.id AND s.product_id = p.id WHERE b.id = ANY($1)) AS "byBranch"
       FROM products p ${where} ORDER BY lower(p.name)`, [branchIds, ...params]);
    return rows;
  }
  list(actor: Actor) {
    return this.select(scopeOf(actor), '', []);
  }
  private async find(branchIds: string[], id: string, m: EntityManager = this.db.manager) {
    const [product] = await this.select(branchIds, 'WHERE p.id = $2', [id], m);
    if (!product) throw new NotFoundException('Product not found.');
    return product;
  }

  async create(actor: Actor, dto: ProductDto) {
    const [{ id }] = await this.db.query('INSERT INTO products (name, category, unit, low_stock_at, active) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [dto.name, dto.category ?? '', dto.unit || 'unit', dto.lowStockAt ?? 0, dto.active ?? true]);
    const created = await this.find(scopeOf(actor), id);
    await this.audit.log(actor, 'inventory', 'create', id, undefined, created);
    return created;
  }

  async update(actor: Actor, id: string, dto: UpdateProductDto) {
    const before = await this.find(scopeOf(actor), id);
    // Stock is deliberately absent: it only changes through recorded movements.
    await this.db.query('UPDATE products SET name = $1, category = $2, unit = $3, low_stock_at = $4, active = $5 WHERE id = $6',
      [dto.name ?? before.name, dto.category ?? before.category, dto.unit || before.unit, dto.lowStockAt ?? before.lowStockAt, dto.active ?? before.active, id]);
    const after = await this.find(scopeOf(actor), id);
    await this.audit.log(actor, 'inventory', 'update', id, before, after);
    return after;
  }

  /** Stock moves in the branch chosen at the top of the screen. */
  async move(actor: Actor, id: string, dto: MovementDto) {
    const branchId = workingBranch(actor);
    const delta = dto.type === 'purchase' ? dto.quantity : -dto.quantity;
    const stock = await this.db.transaction(async (m) => {
      await this.find([branchId], id, m);
      await m.query('INSERT INTO product_stock (product_id, branch_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, branchId]);
      // The condition is checked by the database, so two people cannot use the same last bottle.
      const [rows] = await m.query(
        'UPDATE product_stock SET stock = stock + $1 WHERE product_id = $2 AND branch_id = $3 AND stock + $1 >= 0 RETURNING stock', [delta, id, branchId]);
      if (!rows.length) throw new BadRequestException('Not enough stock in this branch.');
      await m.query('INSERT INTO stock_movements (product_id, type, quantity, note, user_name, branch_id) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, dto.type, dto.quantity, dto.note ?? '', actor.name, branchId]);
      const now = rows[0].stock as number;
      await this.audit.log(actor, 'inventory', dto.type, id, { stock: now - delta, branchId },
        { stock: now, quantity: dto.quantity, note: dto.note, branchId }, m);
      return now;
    });
    const product = await this.find(scopeOf(actor), id);
    if (delta < 0 && stock <= product.lowStockAt) {
      const branch = actor.branches.find((b) => b.id === branchId)!.name;
      await this.notifier.push('stock', `Low stock: ${product.name}`, `${stock} ${product.unit} left at ${branch}`, 'inventory.view', branchId);
    }
    return product;
  }
}

@Controller('expenses')
class ExpensesController {
  constructor(private readonly expenses: ExpensesService) {}
  @Perms('expenses.view') @Get() list(@CurrentActor() a: Actor, @Query() q: FilterQuery) { return this.expenses.list(a, q); }
  @Perms('expenses.manage') @Post() create(@CurrentActor() a: Actor, @Body() dto: ExpenseDto) { return this.expenses.create(a, dto); }
  @Perms('expenses.manage') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExpenseDto) { return this.expenses.update(a, id, dto); }
  @Perms('expenses.manage') @Post(':id/void') @HttpCode(200) void(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string) { return this.expenses.void(a, id); }
}

@Controller('products')
class ProductsController {
  constructor(private readonly inventory: InventoryService) {}
  @Perms('inventory.view') @Get() list(@CurrentActor() a: Actor) { return this.inventory.list(a); }
  @Perms('inventory.manage') @Post() create(@CurrentActor() a: Actor, @Body() dto: ProductDto) { return this.inventory.create(a, dto); }
  @Perms('inventory.manage') @Patch(':id') update(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateProductDto) { return this.inventory.update(a, id, dto); }
  @Perms('inventory.manage') @Post(':id/movements') @HttpCode(200) move(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MovementDto) { return this.inventory.move(a, id, dto); }
}

@Module({ controllers: [ExpensesController, ProductsController], providers: [ExpensesService, InventoryService] })
export class OperationsModule {}
