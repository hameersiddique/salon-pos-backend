// Dashboard and reports: load only what the period needs, then apply the shared calculations.
import { BadRequestException, Controller, ForbiddenException, Get, Injectable, Module, NotFoundException, Param, Query } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsIn, IsOptional } from 'class-validator';
import { DataSource } from 'typeorm';
import { CurrentActor, Perms, type Actor } from '../common/auth';
import { scopeOf } from '../common/branch';
import { FilterQuery } from '../common/http';
import { Audit, SettingsStore } from '../common/shared';
import { dashboard, type Filters } from '../core/analytics';
import { can } from '../core/permissions';
import { buildReport, REPORTS, reportPermission } from '../core/reports';
import type { Expense } from '../core/types';
import { addDays, datesBetween, dayKey, localToUtc, weekday } from '../core/util';
import { CustomerRow } from '../database/entities';
import { AttendanceModule, AttendanceService } from './attendance';
import { toCustomer } from './customers';
import { StaffModule, StaffService } from './staff';
import { TransactionStore } from './transaction-store';

class DashboardQuery extends FilterQuery {
  @IsOptional() @IsIn(['day', 'week', 'month', 'year']) granularity?: 'day' | 'week' | 'month' | 'year';
}

const MAX_RANGE_DAYS = 1830;
const REPORT_TYPES = new Set(REPORTS.flatMap((g) => g.items.map(([key]) => key)));

@Injectable()
export class InsightsService {
  constructor(
    @InjectDataSource() private readonly db: DataSource, private readonly audit: Audit, private readonly settings: SettingsStore,
    private readonly store: TransactionStore, private readonly attendance: AttendanceService, private readonly staff: StaffService,
  ) {}

  private async context(q: FilterQuery) {
    const settings = await this.settings.get();
    const today = dayKey(new Date(), settings.timezone);
    const to = q.to ?? today;
    const from = q.from ?? addDays(to, -29);
    if (from > to) throw new BadRequestException('The start date is after the end date.');
    if (datesBetween(from, to).length > MAX_RANGE_DAYS) throw new BadRequestException('Choose a range of five years or less.');
    const filters: Filters & { staffId?: string; customerId?: string } = {
      from, to, staffUserId: q.staffUserId, servedById: q.servedById, serviceId: q.serviceId, dealId: q.dealId, method: q.method,
      status: q.status, staffId: q.staffId, customerId: q.customerId,
    };
    return { settings, today, filters };
  }

  private bills(actor: Actor, filters: Filters, from: string, to: string, timeZone: string, orRefunded = false) {
    return this.store.load({
      from: localToUtc(from, '00:00', timeZone), until: localToUtc(addDays(to, 1), '00:00', timeZone), orRefunded, branchIds: scopeOf(actor),
      staffUserId: filters.staffUserId, servedById: filters.servedById, serviceId: filters.serviceId, dealId: filters.dealId, method: filters.method, status: filters.status,
    });
  }

  private async expenses(actor: Actor, from: string, to: string): Promise<Expense[]> {
    const rows = await this.db.query(
      `SELECT e.id, to_char(e.date, 'YYYY-MM-DD') AS date, e.category, e.description, e.amount, e.voided, e.created_by_name,
         e.paid_from_drawer, e.branch_id, b.name AS branch_name
       FROM expenses e JOIN branches b ON b.id = e.branch_id WHERE e.date BETWEEN $1 AND $2 AND e.branch_id = ANY($3)`, [from, to, scopeOf(actor)]);
    return rows.map((e: any) => ({
      id: e.id, date: e.date, category: e.category, description: e.description, amount: Number(e.amount), voided: e.voided, createdByName: e.created_by_name,
      paidFromDrawer: e.paid_from_drawer, branchId: e.branch_id, branchName: e.branch_name,
    }));
  }

  async dashboard(actor: Actor, q: DashboardQuery) {
    const { settings, today, filters } = await this.context(q);
    const tz = settings.timezone;
    // The "today / week / month / year" cards need bills outside the chosen dates too.
    const yearStart = `${today.slice(0, 4)}-01-01`;
    const weekStart = addDays(today, -weekday(today));
    const loadFrom = [filters.from, yearStart, weekStart].sort()[0];
    const loadTo = filters.to > today ? filters.to : today;
    const transactions = await this.bills(actor, filters, loadFrom, loadTo, tz);
    const ids = [...new Set(transactions.map((t) => t.customerId))];
    const [first, [{ n }], expenses] = await Promise.all([
      this.db.query("SELECT customer_id, min(created_at) AS first FROM transactions WHERE status <> 'cancelled' AND customer_id = ANY($1) GROUP BY customer_id", [ids]),
      this.db.query('SELECT count(*)::int AS n FROM customers'),
      this.expenses(actor, filters.from, filters.to),
    ]);
    return dashboard({
      transactions, customers: [], customerCount: n, expenses, settings, filters, granularity: q.granularity ?? 'day', today,
      firstVisits: new Map(first.map((r: { customer_id: string; first: Date }) => [r.customer_id, dayKey(r.first, tz)])),
    });
  }

  async report(actor: Actor, type: string, q: FilterQuery) {
    if (!REPORT_TYPES.has(type)) throw new NotFoundException('Report not found.');
    if (!can(actor, reportPermission(type))) throw new ForbiddenException('You do not have access to this report.');
    const { settings, filters } = await this.context(q);
    const attendanceReport = type.startsWith('attendance');
    const needsStaff = attendanceReport || type.startsWith('staff');
    const needsCustomers = type.startsWith('customers_');
    const [transactions, customers, staff, attendance] = await Promise.all([
      attendanceReport ? [] : this.bills(actor, filters, filters.from, filters.to, settings.timezone, type === 'refunds'),
      needsCustomers ? this.db.getRepository(CustomerRow).find({ order: { name: 'ASC' } }).then((rows) => rows.map(toCustomer)) : [],
      needsStaff ? this.staff.scoped(actor) : [],
      needsStaff ? this.attendance.records({ from: filters.from, to: filters.to, branchIds: scopeOf(actor) }) : [],
    ]);
    return buildReport(type, { transactions, customers, staff, attendance, settings, filters });
  }

  async export(actor: Actor, type: string, q: FilterQuery) {
    // Bill-level detail also needs the transaction export right.
    if ((type === 'transactions' || type === 'customer_history') && !can(actor, 'transactions.export')) {
      throw new ForbiddenException('You do not have permission to export transactions.');
    }
    const report = await this.report(actor, type, q);
    await this.audit.log(actor, 'reports', 'export', type, undefined, { ...q, rows: report.rows.length });
    return report;
  }
}

@Controller('dashboard')
class DashboardController {
  constructor(private readonly insights: InsightsService) {}
  @Perms('dashboard.view') @Get() get(@CurrentActor() a: Actor, @Query() q: DashboardQuery) { return this.insights.dashboard(a, q); }
}

@Controller('reports')
class ReportsController {
  constructor(private readonly insights: InsightsService) {}
  @Perms('reports.view') @Get(':type') report(@CurrentActor() a: Actor, @Param('type') type: string, @Query() q: FilterQuery) { return this.insights.report(a, type, q); }
  @Perms('reports.export') @Get(':type/export') export(@CurrentActor() a: Actor, @Param('type') type: string, @Query() q: FilterQuery) { return this.insights.export(a, type, q); }
}

@Module({ imports: [AttendanceModule, StaffModule], controllers: [DashboardController, ReportsController], providers: [InsightsService] })
export class InsightsModule {}
