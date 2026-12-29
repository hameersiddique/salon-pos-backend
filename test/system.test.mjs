import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, localDate, newCustomer, seedCatalog, sell, startApp } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { REPORTS } = require('../dist/core/reports.js');
let t, admin, cat, cashier, sales;

beforeAll(async () => {
  t = await startApp();
  admin = await t.admin();
  cat = await seedCatalog(admin);
  await admin.ok('POST', 'discount-rules', { name: 'Members', type: 'percent', value: 500, condition: 'every' });
  cashier = await t.staff(admin, ['transactions.create'], { name: 'Cashier' });
  const a = await newCustomer(admin, 'Ali');
  const b = await newCustomer(admin, 'Basil');
  sales = [
    await sell(admin, a, [{ type: 'deal', id: cat.deal.id, quantity: 1 }]),
    await sell(cashier, a, [{ type: 'service', id: cat.haircut.id, quantity: 2 }], { paymentMethod: 'card' }),
    await sell(admin, b, [{ type: 'service', id: cat.facial.id, quantity: 1 }]),
    await sell(admin, b, [{ type: 'service', id: cat.haircut.id, quantity: 1 }]),
  ];
  await admin.ok('POST', `transactions/${sales[2].id}/refund`, { amount: 700, reason: 'Unhappy' });
  await admin.ok('POST', `transactions/${sales[3].id}/cancel`, { reason: 'Entered twice' });
});
afterAll(() => t?.close());

const revenue = () => sales[0].total + sales[1].total + sales[2].total - 700;
const dash = (query = '') => admin.ok('GET', `dashboard?${query}`);
const sum = (list, key) => list.reduce((total, x) => total + x[key], 0);

describe('dashboard', () => {
  it('agrees with the bills, net of refunds and cancellations', async () => {
    const d = await dash();
    expect(d.kpis).toMatchObject({ revenue: revenue(), transactions: 3, totalCustomers: 2, refunded: 700, dealDiscount: 1000, today: revenue(), month: revenue() });
    expect(d.kpis.customerDiscount).toBe(sum(sales.slice(0, 3), 'customerDiscount'));
    expect(sum(d.series, 'revenue')).toBe(revenue());
    expect(sum(d.byService, 'revenue')).toBe(revenue());
    expect(sum(d.byMethod, 'revenue')).toBe(revenue());
    for (const granularity of ['week', 'month', 'year']) expect(sum((await dash(`granularity=${granularity}`)).series, 'revenue')).toBe(revenue());
  });

  it('responds to every filter', async () => {
    expect((await dash('method=card')).kpis.revenue).toBe(sales[1].total);
    expect((await dash(`staffUserId=${cashier.userId}`)).kpis.transactions).toBe(1);
    expect((await dash(`dealId=${cat.deal.id}`)).kpis.revenue).toBe(sales[0].total);
    expect((await dash(`serviceId=${cat.facial.id}`)).kpis.transactions).toBe(2);
    expect((await dash('status=partially_refunded')).kpis.revenue).toBe(sales[2].total - 700);
    expect((await dash(`from=${localDate(-10)}&to=${localDate(-5)}`)).kpis.revenue).toBe(0);
  });

  it('keeps expenses apart from revenue', async () => {
    const rent = await admin.ok('POST', 'expenses', { date: localDate(), category: 'Rent', amount: 5000 });
    const oops = await admin.ok('POST', 'expenses', { date: localDate(), category: 'Water', amount: 9999 });
    await admin.ok('POST', `expenses/${oops.id}/void`);
    expect((await admin.patch(`expenses/${oops.id}`, { amount: 1 })).status).toBe(409);
    await admin.ok('PATCH', `expenses/${rent.id}`, { amount: 6000 });
    const d = await dash();
    expect(d.kpis).toMatchObject({ revenue: revenue(), expenses: 6000, netProfit: revenue() - 6000 });
    expect((await dash('method=cash')).kpis.netProfit).toBeNull();
    expect(await admin.ok('GET', 'expenses')).toHaveLength(2);
  });
});

describe('reports', () => {
  const all = REPORTS.flatMap((g) => g.items.map(([key]) => key));

  it('produces every report with consistent columns', async () => {
    expect(all.length).toBeGreaterThanOrEqual(22);
    for (const type of all) {
      const report = await admin.ok('GET', `reports/${type}`);
      for (const row of report.rows) expect(Object.keys(row), type).toEqual(expect.arrayContaining(report.columns.map((c) => c.key)));
      await admin.ok('GET', `reports/${type}/export`);
    }
  });

  it('matches the figures on the dashboard', async () => {
    for (const type of ['revenue_daily', 'revenue_yearly', 'payment_methods', 'staff_revenue', 'services']) {
      expect(sum((await admin.ok('GET', `reports/${type}`)).rows, 'revenue'), type).toBe(revenue());
    }
    expect((await admin.ok('GET', 'reports/refunds')).rows).toMatchObject([{ amount: 700, reason: 'Unhappy' }]);
    expect((await admin.ok('GET', 'reports/transactions?method=card')).rows).toHaveLength(1);
    expect((await admin.get('reports/everything')).status).toBe(404);
    expect((await admin.get(`reports/transactions?from=${localDate()}&to=${localDate(-1)}`)).status).toBe(400);
    expect((await admin.get('reports/transactions?from=1900-01-01')).status).toBe(400);
  });

  it('respects permissions, including for exports', async () => {
    const viewer = await t.staff(admin, ['reports.view', 'customers.view']);
    expect((await viewer.get('reports/customers_all')).status).toBe(200);
    expect((await viewer.get('reports/transactions')).status).toBe(403);
    expect((await viewer.get('reports/attendance_daily')).status).toBe(403);
    expect((await viewer.get('reports/customers_all/export')).status).toBe(403);
    const exporter = await t.staff(admin, ['reports.view', 'reports.export', 'transactions.view']);
    expect((await exporter.get('reports/payment_methods/export')).status).toBe(200);
    expect((await exporter.get('reports/transactions/export')).status).toBe(403);
    const [log] = await t.sql("SELECT user_name FROM audit_logs WHERE module = 'reports' ORDER BY id DESC LIMIT 1");
    expect(log.user_name).toMatch(/^Staff /);
  });
});

describe('settings', () => {
  it('can be read by staff but changed only with permission', async () => {
    expect((await cashier.get('settings')).data.currency).toBe('KWD');
    expect((await cashier.patch('settings', { salonName: 'Mine' })).status).toBe(403);
  });

  it('rejects values that would break the system', async () => {
    for (const bad of [
      { precision: 4 }, { timezone: 'Mars/Base' }, { taxRate: 20000 }, { receiptWidth: 70 }, { workStart: '25:00' }, { maxShiftHours: 0 },
      { logo: 'data:image/svg+xml;base64,PHN2Zz4=' }, { logo: `data:image/png;base64,${Buffer.from('<script>').toString('base64')}` },
      { paymentMethods: [{ code: 'cash', name: 'Cash', active: false }] }, { paymentMethods: [] }, { workingDays: [1, 1] }, { currency: 'kd' },
    ]) expect((await admin.patch('settings', bad)).status, JSON.stringify(bad)).toBe(400);
  });

  it('saves the whole form, gives new payment methods stable codes and logs the change', async () => {
    const current = await admin.ok('GET', 'settings');
    const saved = await admin.ok('PATCH', 'settings', {
      ...current, salonName: 'Test Salon', paymentMethods: [...current.paymentMethods, { code: '_', name: 'كي نت', active: true }, { code: '_', name: 'رابط', active: true }],
    });
    expect(new Set(saved.paymentMethods.map((m) => m.code)).size).toBe(5);
    expect((await admin.ok('PATCH', 'settings', saved)).paymentMethods).toEqual(saved.paymentMethods);
    const [log] = await t.sql("SELECT before, after FROM audit_logs WHERE module = 'settings' ORDER BY id LIMIT 1");
    expect(log.before.salonName).toBe('My Salon');
  });

  it('adds tax on top or extracts it when prices include it', async () => {
    const customer = await newCustomer(admin);
    const items = [{ type: 'service', id: cat.facial.id, quantity: 1 }];
    await admin.ok('PATCH', 'settings', { taxRate: 500, taxInclusive: false });
    expect(await sell(admin, customer, items)).toMatchObject({ tax: 285, total: 5985 });
    await admin.ok('PATCH', 'settings', { taxInclusive: true });
    expect(await sell(admin, customer, items)).toMatchObject({ tax: 271, total: 5700 });
    await admin.ok('PATCH', 'settings', { taxRate: 0 });
  });
});

describe('inventory', () => {
  it('never goes below zero and warns when stock is low', async () => {
    const gel = await admin.ok('POST', 'products', { name: 'Gel', unit: 'tub', lowStockAt: 2 });
    const move = (type, quantity) => admin.post(`products/${gel.id}/movements`, { type, quantity });
    expect((await move('purchase', 5)).data.stock).toBe(5);
    const results = await Promise.all(Array.from({ length: 8 }, () => move('usage', 1)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(5);
    expect(results.filter((r) => r.status === 400)).toHaveLength(3);
    expect((await admin.ok('PATCH', `products/${gel.id}`, { stock: 100 })).stock).toBe(0);
    expect((await admin.ok('GET', 'notifications')).items.some((n) => n.title === 'Low stock: Gel')).toBe(true);
  });
});

describe('notifications', () => {
  it('shows each person only what their permissions cover, and remembers what was read', async () => {
    const plain = await t.staff(admin, []);
    expect((await plain.ok('GET', 'notifications')).items).toEqual([]);
    const reception = await t.staff(admin, ['customers.view']);
    const seen = await reception.ok('GET', 'notifications');
    expect(new Set(seen.items.map((n) => n.type))).toEqual(new Set(['customer']));
    expect(seen.unread).toBeGreaterThan(0);
    await reception.ok('POST', 'notifications/read');
    expect((await reception.ok('GET', 'notifications')).unread).toBe(0);
    expect((await admin.ok('GET', 'notifications')).unread).toBeGreaterThan(0);
  });

  it('pushes a live signal without any data in it', async () => {
    const abort = new AbortController();
    const res = await fetch(`${t.base}/api/v1/notifications/stream`, { headers: { cookie: [...admin.jar].map(([k, v]) => `${k}=${v}`).join('; ') }, signal: abort.signal });
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = res.body.getReader();
    let text = '';
    const read = (async () => { while (!text.includes('data:')) text += new TextDecoder().decode((await reader.read()).value); })();
    await new Promise((r) => setTimeout(r, 100));
    await newCustomer(admin, 'Live');
    await read;
    expect(text).toContain('data: changed');
    expect(text).not.toContain('Live');
    abort.abort();
  });
});

describe('audit trail', () => {
  it('records who, what, when and from where, without secrets', async () => {
    const list = await admin.ok('GET', 'audit?pageSize=100');
    expect(list.total).toBeGreaterThan(20);
    expect(list.items[0]).toMatchObject({ ip: '127.0.0.1' });
    const everything = JSON.stringify(await t.sql('SELECT before, after, record_id FROM audit_logs'));
    expect(everything).not.toContain(ADMIN.password);
    expect(everything).not.toContain('Staff@12345');
    expect(everything).not.toContain('argon2');
    for (const module of ['auth', 'customers', 'services', 'deals', 'discounts', 'transactions', 'staff', 'expenses', 'inventory', 'settings']) {
      expect((await admin.ok('GET', `audit?module=${module}`)).total, module).toBeGreaterThan(0);
    }
    const actions = (await admin.ok('GET', 'audit?module=transactions&pageSize=100')).items.map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(['create', 'refund', 'cancel']));
  });

  it('shows a staff member\'s sign-ins and activity', async () => {
    const activity = await admin.ok('GET', `staff/${cashier.staffId}/activity`);
    expect(activity.map((a) => a.action)).toEqual(expect.arrayContaining(['login', 'create']));
  });
});
