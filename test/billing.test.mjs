import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newCustomer, seedCatalog, sell, startApp, uuid } from './helpers.mjs';

let t, admin, cat;
beforeAll(async () => {
  t = await startApp();
  admin = await t.admin();
  cat = await seedCatalog(admin);
});
afterAll(() => t?.close());

const items = () => [{ type: 'deal', id: cat.deal.id, quantity: 1 }];
const rule = (body) => admin.ok('POST', 'discount-rules', { type: 'percent', value: 500, condition: 'every', name: 'Members', ...body });
const clearRules = async () => { for (const r of await admin.ok('GET', 'discount-rules')) await admin.ok('DELETE', `discount-rules/${r.id}`); };
const freshDeal = (body) => admin.ok('POST', 'deals', { name: 'Limited', discountType: 'fixed', discountValue: 500, items: [{ serviceId: cat.haircut.id, quantity: 1 }], ...body });

describe('the worked example in the specification', () => {
  it('10.000 → −1.000 deal → 9.000 → −0.450 (5%) → 8.550 KD', async () => {
    await rule({});
    const customer = await newCustomer(admin);
    const tx = await sell(admin, customer, items());
    expect(tx).toMatchObject({ subtotal: 10000, dealDiscount: 1000, customerDiscount: 450, total: 8550, status: 'completed', change: 0 });
    expect(tx.number).toMatch(/^TXN-\d{8}-\d{5}$/);
    expect(tx.receiptNo).toMatch(/^R-\d{6}$/);
    const saved = await t.sql('SELECT kind, amount, applied_by_name FROM transaction_discounts WHERE transaction_id = $1 ORDER BY kind', [tx.id]);
    expect(saved).toEqual([{ kind: 'customer', amount: '450', applied_by_name: 'Test Admin' }, { kind: 'deal', amount: '1000', applied_by_name: 'Test Admin' }]);
    const history = await admin.ok('GET', `customers/${customer.id}`);
    expect(history.customer).toMatchObject({ totalVisits: 1, totalSpent: 8550 });
    expect(history.transactions).toHaveLength(1);
  });

  it('can apply the customer discount before the deal discount', async () => {
    await admin.ok('PATCH', 'settings', { customerDiscountOrder: 'before_deal' });
    const tx = await sell(admin, await newCustomer(admin), items());
    expect(tx).toMatchObject({ customerDiscount: 500, dealDiscount: 950, total: 8550, discountOrder: 'before_deal' });
    await admin.ok('PATCH', 'settings', { customerDiscountOrder: 'after_deal' });
    await clearRules();
  });
});

describe('history does not change', () => {
  it('keeps old prices and names after services and deals are edited', async () => {
    const tx = await sell(admin, await newCustomer(admin), items());
    await admin.ok('PATCH', `services/${cat.haircut.id}`, { price: 9000, name: 'Haircut plus' });
    const again = await admin.ok('GET', `transactions/${tx.id}`);
    expect(again.total).toBe(9000);
    expect(again.lines[0].components[0]).toMatchObject({ name: 'Haircut', unitPrice: 4000 });
    await admin.ok('PATCH', `services/${cat.haircut.id}`, { price: 4000, name: 'Haircut' });
  });

  it('cannot be rewritten even with direct database access', async () => {
    for (const statement of [
      'DELETE FROM transactions', 'UPDATE transactions SET total = 0', 'DELETE FROM transaction_items',
      'UPDATE transaction_discounts SET amount = 1', 'DELETE FROM payments', 'UPDATE payments SET amount = 1',
      'DELETE FROM audit_logs', "UPDATE audit_logs SET user_name = 'x'", 'TRUNCATE audit_logs', 'TRUNCATE transactions CASCADE',
    ]) await expect(t.sql(statement), statement).rejects.toThrow(/not allowed|cannot be edited/);
  });
});

describe('the server decides the price', () => {
  it('refuses a total that no longer matches, and ignores prices sent by the client', async () => {
    const customer = await newCustomer(admin);
    const res = await admin.post('transactions', { customerId: customer.id, items: [{ ...items()[0], price: 1, unitPrice: 1 }], paymentMethod: 'cash', idempotencyKey: uuid(), expectedTotal: 1 });
    expect(res.status).toBe(409);
  });

  it('refuses short payment, unknown method, empty bill, inactive service and blocked customer', async () => {
    const customer = await newCustomer(admin);
    const base = { customerId: customer.id, items: items(), paymentMethod: 'cash', expectedTotal: 9000 };
    const send = (patch) => admin.post('transactions', { ...base, idempotencyKey: uuid(), ...patch });
    expect((await send({ amountReceived: 8999 })).status).toBe(400);
    expect((await send({ paymentMethod: 'bitcoin' })).status).toBe(400);
    expect((await send({ items: [] })).status).toBe(400);
    expect((await send({ items: [{ type: 'deal', id: cat.deal.id, quantity: -1 }] })).status).toBe(400);
    expect((await send({ customerId: null })).status).toBe(400);
    const off = await admin.ok('POST', 'services', { name: 'Old', price: 1000, active: false });
    expect((await send({ items: [{ type: 'service', id: off.id, quantity: 1 }] })).status).toBe(400);
    await admin.ok('PATCH', `customers/${customer.id}`, { status: 'blocked' });
    expect((await send({})).status).toBe(403);
    const change = await sell(admin, await newCustomer(admin), items(), { amountReceived: 10000 });
    expect(change.change).toBe(1000);
  });

  it('lets only permitted staff give manual discounts, and records who and why', async () => {
    const cashier = await t.staff(admin, ['transactions.create']);
    const customer = await newCustomer(admin);
    const manual = { type: 'fixed', value: 500, reason: 'Regular' };
    expect((await cashier.post('billing/quote', { customerId: customer.id, items: items(), manualDiscount: manual })).status).toBe(403);
    expect((await admin.post('billing/quote', { customerId: customer.id, items: items(), manualDiscount: { ...manual, reason: ' ' } })).status).toBe(400);
    const tx = await sell(admin, customer, items(), { manualDiscount: manual });
    expect(tx).toMatchObject({ manualDiscount: 500, total: 8500, manualReason: 'Regular' });
    const huge = await sell(admin, await newCustomer(admin), items(), { manualDiscount: { type: 'fixed', value: 999999, reason: 'Free' } });
    expect(huge.total).toBe(0);
  });

  it('applies customer rules only for staff allowed to apply them', async () => {
    await rule({});
    const cashier = await t.staff(admin, ['transactions.create']);
    const customer = await newCustomer(admin);
    expect((await cashier.post('billing/quote', { customerId: customer.id, items: items() })).data.customerDiscount).toBe(0);
    expect((await admin.post('billing/quote', { customerId: customer.id, items: items() })).data.customerDiscount).toBe(450);
    await clearRules();
  });

  it('honours first-visit, every-Nth-visit, minimum amount, maximum and selected-customer rules', async () => {
    const chosen = await newCustomer(admin);
    const quote = async (customer) => (await admin.post('billing/quote', { customerId: customer.id, items: items() })).data.customerDiscount;
    await rule({ condition: 'first_visit', value: 1000 });
    expect(await quote(chosen)).toBe(900);
    await clearRules();
    await rule({ condition: 'every_nth_visit', threshold: 2 });
    expect(await quote(chosen)).toBe(0);
    await sell(admin, chosen, items());
    expect(await quote(chosen)).toBe(450);
    await clearRules();
    await rule({ minAmount: 9001 });
    expect(await quote(chosen)).toBe(0);
    await clearRules();
    await rule({ value: 5000, maxDiscount: 200 });
    expect(await quote(chosen)).toBe(200);
    await clearRules();
    await rule({ condition: 'selected_customers', customerIds: [chosen.id] });
    expect([await quote(chosen), await quote(await newCustomer(admin))]).toEqual([450, 0]);
    await clearRules();
    await rule({ endDate: '2020-01-01' });
    expect(await quote(chosen)).toBe(0);
    await clearRules();
  });
});

describe('simultaneous requests', () => {
  it('saves one bill when the same request is sent many times at once', async () => {
    const customer = await newCustomer(admin);
    const body = { customerId: customer.id, items: items(), paymentMethod: 'cash', idempotencyKey: uuid(), expectedTotal: 9000 };
    const results = await Promise.all(Array.from({ length: 10 }, () => admin.post('transactions', body)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.data.id)).size).toBe(1);
    expect((await admin.ok('GET', `customers/${customer.id}`)).customer.totalVisits).toBe(1);
    expect((await admin.post('transactions', { ...body, paymentMethod: 'card' })).status).toBe(409);
  });

  it('gives a first-visit discount only once', async () => {
    await rule({ condition: 'first_visit', value: 1000 });
    const customer = await newCustomer(admin);
    const results = await Promise.all(Array.from({ length: 5 }, () => admin.post('transactions', {
      customerId: customer.id, items: items(), paymentMethod: 'cash', idempotencyKey: uuid(), expectedTotal: 8100,
    })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    await clearRules();
  });

  it('never exceeds a deal usage limit', async () => {
    const deal = await freshDeal({ maxTotalUses: 2 });
    const customers = [];
    for (let i = 0; i < 6; i += 1) customers.push(await newCustomer(admin));
    const results = await Promise.all(customers.map((c) => admin.post('transactions', {
      customerId: c.id, items: [{ type: 'deal', id: deal.id, quantity: 1 }], paymentMethod: 'cash', idempotencyKey: uuid(), expectedTotal: 3500,
    })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
  });

  it('applies the per-customer limit and frees it when a bill is cancelled', async () => {
    const deal = await freshDeal({ maxUsesPerCustomer: 1 });
    const customer = await newCustomer(admin);
    const line = [{ type: 'deal', id: deal.id, quantity: 1 }];
    const tx = await sell(admin, customer, line);
    expect((await admin.post('billing/quote', { customerId: customer.id, items: line })).status).toBe(409);
    await admin.ok('POST', `transactions/${tx.id}/cancel`, { reason: 'Mistake' });
    expect((await admin.post('billing/quote', { customerId: customer.id, items: line })).status).toBe(200);
  });

  it('never refunds more than was paid', async () => {
    const customer = await newCustomer(admin);
    const tx = await sell(admin, customer, items());
    const results = await Promise.all([1, 2, 3, 4].map((n) => admin.post(`transactions/${tx.id}/refund`, { amount: 4000, reason: `Try ${n}` })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
    const after = await admin.ok('GET', `transactions/${tx.id}`);
    expect(after).toMatchObject({ refunded: 8000, status: 'partially_refunded', paymentStatus: 'partially_refunded' });
    expect((await admin.ok('GET', `customers/${customer.id}`)).customer.totalSpent).toBe(1000);
    const rest = await admin.ok('POST', `transactions/${tx.id}/refund`, { amount: 1000, reason: 'Rest' });
    expect(rest).toMatchObject({ status: 'refunded', paymentStatus: 'refunded' });
    expect(rest.refunds).toHaveLength(3);
    expect((await admin.post(`transactions/${tx.id}/cancel`, { reason: 'late' })).status).toBe(409);
  });
});

describe('cancelling', () => {
  it('keeps the record and corrects the customer totals', async () => {
    const customer = await newCustomer(admin);
    const tx = await sell(admin, customer, items());
    const cancelled = await admin.ok('POST', `transactions/${tx.id}/cancel`, { reason: 'Wrong customer' });
    expect(cancelled).toMatchObject({ status: 'cancelled', paymentStatus: 'voided', cancelReason: 'Wrong customer', total: 9000 });
    expect((await admin.ok('GET', `customers/${customer.id}`)).customer).toMatchObject({ totalVisits: 0, totalSpent: 0, lastVisitAt: null });
    expect((await admin.post(`transactions/${tx.id}/refund`, { amount: 1, reason: 'x' })).status).toBe(409);
  });
});

describe('receipts and lists', () => {
  it('counts every print and keeps the history', async () => {
    const tx = await sell(admin, await newCustomer(admin), items());
    expect(await admin.ok('POST', `transactions/${tx.id}/print`)).toEqual({ printCount: 1 });
    expect(await admin.ok('POST', `transactions/${tx.id}/print`)).toEqual({ printCount: 2 });
    const [{ n }] = await t.sql('SELECT count(*)::int AS n FROM receipt_prints WHERE transaction_id = $1', [tx.id]);
    expect(n).toBe(2);
  });

  it('lets a biller reopen their own receipt but not other people\'s', async () => {
    const cashier = await t.staff(admin, ['transactions.create', 'receipts.print']);
    const mine = await sell(cashier, await newCustomer(admin), items());
    const theirs = await sell(admin, await newCustomer(admin), items());
    expect((await cashier.get(`transactions/${mine.id}`)).status).toBe(200);
    expect(mine.staffName).not.toBe('Test Admin');
    expect((await cashier.get(`transactions/${theirs.id}`)).status).toBe(403);
    expect((await cashier.post(`transactions/${theirs.id}/print`)).status).toBe(403);
    expect((await cashier.get('transactions')).status).toBe(403);
    expect((await cashier.post(`transactions/${mine.id}/refund`, { amount: 1, reason: 'x' })).status).toBe(403);
  });

  it('pages, searches and filters the transaction list', async () => {
    const customer = await newCustomer(admin, 'Zed Findable');
    const tx = await sell(admin, customer, [{ type: 'service', id: cat.facial.id, quantity: 1 }], { paymentMethod: 'card', reference: 'K-1' });
    const list = async (query) => (await admin.ok('GET', `transactions?${query}`));
    expect((await list('search=findable')).items.map((x) => x.id)).toEqual([tx.id]);
    expect((await list(`search=${tx.receiptNo}`)).total).toBe(1);
    expect((await list('method=card')).total).toBe(1);
    expect((await list('pageSize=3&page=2')).items).toHaveLength(3);
    expect((await list('status=cancelled')).items.every((x) => x.status === 'cancelled')).toBe(true);
    expect((await list(`dealId=${cat.deal.id}`)).items.every((x) => x.lines.some((l) => l.refId === cat.deal.id))).toBe(true);
    expect((await list(`serviceId=${cat.facial.id}&search=findable`)).total).toBe(1);
    expect((await list('to=2020-01-01&from=2019-01-01')).total).toBe(0);
  });
});

describe('customers and catalogue', () => {
  it('treats the same number written differently as one person', async () => {
    await admin.ok('POST', 'customers', { name: 'One', phone: '9988 7766' });
    for (const phone of ['99887766', '+965 9988-7766', '0096599887766', '96599887766', '٩٩٨٨٧٧٦٦']) {
      expect((await admin.post('customers', { name: 'Two', phone })).status, phone).toBe(409);
      expect((await admin.get(`customers/lookup?phone=${encodeURIComponent(phone)}`)).data.customer.name).toBe('One');
    }
    const found = await admin.ok('GET', `customers?search=${encodeURIComponent('9988 7766')}`);
    expect(found.total).toBe(1);
  });

  it('registers a number once when two counters submit together', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => admin.post('customers', { name: 'Twin', phone: '99001122' })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);
  });

  it('protects services that deals use, and validates deals', async () => {
    expect((await admin.del(`services/${cat.haircut.id}`)).status).toBe(409);
    expect((await admin.post('deals', { name: 'Bad', discountType: 'percent', discountValue: 10001, items: [{ serviceId: cat.haircut.id, quantity: 1 }] })).status).toBe(400);
    expect((await admin.post('deals', { name: 'Bad', discountType: 'none', items: [] })).status).toBe(400);
    expect((await admin.post('deals', { name: 'Bad', discountType: 'none', items: [{ serviceId: uuid(), quantity: 1 }] })).status).toBe(400);
    expect((await admin.post('deals', { name: 'Bad', discountType: 'none', startDate: '2026-05-01', endDate: '2026-04-01', items: [{ serviceId: cat.haircut.id, quantity: 1 }] })).status).toBe(400);
    const views = await admin.ok('GET', 'deals');
    expect(views.find((d) => d.id === cat.deal.id)).toMatchObject({ original: 10000, price: 9000, available: true });
    const edited = await admin.ok('PATCH', `deals/${cat.deal.id}`, { description: 'Updated' });
    expect(edited).toMatchObject({ discountValue: 1000, description: 'Updated' });
    expect(edited.items).toHaveLength(2);
  });
});

describe('discounts for selected customers', () => {
  it('returns the chosen customers by name, and applies only to them', async () => {
    await clearRules();
    const chosen = await newCustomer(admin, 'Chosen One');
    const saved = await rule({ name: 'Invited', condition: 'selected_customers', customerIds: [chosen.id] });
    expect(saved.selectedCustomers).toEqual([{ id: chosen.id, name: 'Chosen One', phone: chosen.phone }]);
    const haircut = [{ type: 'service', id: cat.haircut.id, quantity: 1 }];
    expect((await sell(admin, chosen, haircut)).customerDiscount).toBeGreaterThan(0);
    expect((await sell(admin, await newCustomer(admin), haircut)).customerDiscount).toBe(0);
    await clearRules();
  });
});
