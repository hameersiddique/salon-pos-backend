// The one place that reads saved bills back, so billing, history, dashboard and reports agree.
import { Global, Injectable, Module } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { likeTerm } from '../common/http';
import type { Transaction } from '../core/types';

export type TransactionWhere = {
  id?: string; customerId?: string; customerIds?: string[]; staffUserId?: string; servedById?: string; method?: string; status?: string;
  serviceId?: string; dealId?: string; search?: string;
  /** Only these branches. Always set for requests from people; left out only by internal callers. */
  branchIds?: string[];
  /** Created at or after `from` and before `until`. */
  from?: Date; until?: Date;
  /** Also include older bills that were refunded inside the period. */
  orRefunded?: boolean;
};

function conditions(w: TransactionWhere) {
  const params: unknown[] = [];
  const clauses: string[] = [];
  const bind = (value: unknown) => `$${params.push(value)}`;
  if (w.id) clauses.push(`t.id = ${bind(w.id)}`);
  if (w.branchIds) clauses.push(`t.branch_id = ANY(${bind(w.branchIds)})`);
  if (w.customerId) clauses.push(`t.customer_id = ${bind(w.customerId)}`);
  if (w.customerIds) clauses.push(`t.customer_id = ANY(${bind(w.customerIds)})`);
  if (w.staffUserId) clauses.push(`t.staff_user_id = ${bind(w.staffUserId)}`);
  if (w.servedById) clauses.push(`t.served_by_staff_id = ${bind(w.servedById)}`);
  if (w.method) clauses.push(`p.method = ${bind(w.method)}`);
  if (w.status) clauses.push(`t.status = ${bind(w.status)}`);
  if (w.dealId) clauses.push(`EXISTS (SELECT 1 FROM transaction_items i WHERE i.transaction_id = t.id AND i.type = 'deal' AND i.ref_id = ${bind(w.dealId)})`);
  if (w.serviceId) {
    clauses.push(`EXISTS (SELECT 1 FROM transaction_items i, jsonb_array_elements(i.components) c
      WHERE i.transaction_id = t.id AND c->>'serviceId' = ${bind(w.serviceId)})`);
  }
  if (w.search) {
    const term = bind(likeTerm(w.search));
    clauses.push(`(t.number ILIKE ${term} OR r.receipt_no ILIKE ${term} OR t.customer_name ILIKE ${term} OR t.customer_phone ILIKE ${term})`);
  }
  if (w.from && w.until) {
    const from = bind(w.from);
    const until = bind(w.until);
    const created = `(t.created_at >= ${from} AND t.created_at < ${until})`;
    clauses.push(w.orRefunded
      ? `(${created} OR t.id IN (SELECT transaction_id FROM refunds WHERE created_at >= ${from} AND created_at < ${until}))`
      : created);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params, bind };
}

const JOINS = `FROM transactions t
  JOIN receipts r ON r.transaction_id = t.id
  JOIN branches b ON b.id = t.branch_id
  JOIN LATERAL (SELECT * FROM payments WHERE transaction_id = t.id ORDER BY paid_at LIMIT 1) p ON true`;

const iso = (value: string | Date) => new Date(value).toISOString();

function toTransaction(row: any): Transaction {
  return {
    id: row.id, number: row.number, receiptNo: row.receipt_no, createdAt: iso(row.created_at),
    branchId: row.branch_id, branchName: row.branch_name, branchAddress: row.branch_address, branchPhone: row.branch_phone,
    customerId: row.customer_id, customerName: row.customer_name, customerPhone: row.customer_phone,
    staffUserId: row.staff_user_id, staffName: row.staff_name,
    servedByStaffId: row.served_by_staff_id, servedByName: row.served_by_name || row.staff_name, lines: row.lines,
    subtotal: Number(row.subtotal), dealDiscount: Number(row.deal_discount), customerDiscount: Number(row.customer_discount),
    loyaltyDiscount: Number(row.loyalty_discount), loyaltyRewardName: row.loyalty_reward_name,
    manualDiscount: Number(row.manual_discount), customerRuleId: row.customer_rule_id, customerRuleName: row.customer_rule_name,
    discountOrder: row.discount_order, tax: Number(row.tax), taxRate: row.tax_rate, taxInclusive: row.tax_inclusive,
    total: Number(row.total), paymentMethod: row.method, paymentStatus: row.payment_status,
    amountReceived: Number(row.amount_received), change: Number(row.change), reference: row.reference,
    status: row.status, refunded: Number(row.refunded), refunds: row.refunds.map((f: any) => ({ ...f, createdAt: iso(f.createdAt) })),
    manualReason: row.manual_reason, cancelReason: row.cancel_reason, printCount: row.print_count, sentCount: row.sent_count,
    loyalty: row.loyalty_required === null ? null : {
      stamps: row.loyalty_stamps_after, required: row.loyalty_required, earned: row.loyalty_earned, used: row.loyalty_used,
    },
  };
}

@Injectable()
export class TransactionStore {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  async load(filter: TransactionWhere, page?: { limit: number; offset?: number; ascending?: boolean }, m: EntityManager = this.db.manager): Promise<Transaction[]> {
    const { where, params, bind } = conditions(filter);
    const limit = page ? `LIMIT ${bind(page.limit)} OFFSET ${bind(page.offset ?? 0)}` : '';
    const direction = page?.ascending ? 'ASC' : 'DESC';
    const rows = await m.query(
      `SELECT t.*, r.receipt_no, r.print_count, r.sent_count,
        b.name AS branch_name, b.address AS branch_address, b.phone AS branch_phone, p.method, p.status AS payment_status, p.amount_received, p.change, p.reference,
        (SELECT coalesce(json_agg(json_build_object('type', i.type, 'refId', i.ref_id, 'name', i.name, 'quantity', i.quantity,
            'unitPrice', i.unit_price, 'original', i.original, 'dealDiscount', i.deal_discount, 'loyaltyDiscount', i.loyalty_discount, 'net', i.net, 'components', i.components)
            ORDER BY i.position), '[]') FROM transaction_items i WHERE i.transaction_id = t.id) AS lines,
        (SELECT coalesce(json_agg(json_build_object('id', f.id, 'amount', f.amount, 'reason', f.reason, 'byName', f.by_name,
            'createdAt', f.created_at) ORDER BY f.created_at), '[]') FROM refunds f WHERE f.transaction_id = t.id) AS refunds
       ${JOINS} ${where} ORDER BY t.created_at ${direction}, t.number ${direction} ${limit}`, params);
    return rows.map(toTransaction);
  }

  async count(filter: TransactionWhere): Promise<number> {
    const { where, params } = conditions(filter);
    const [row] = await this.db.query(`SELECT count(*)::int AS n ${JOINS} ${where}`, params);
    return row.n;
  }

  async get(id: string, m: EntityManager = this.db.manager): Promise<Transaction | null> {
    return (await this.load({ id }, undefined, m))[0] ?? null;
  }
}

@Global()
@Module({ providers: [TransactionStore], exports: [TransactionStore] })
export class TransactionStoreModule {}
