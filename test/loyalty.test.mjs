import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newCustomer, seedCatalog, sell, startApp } from './helpers.mjs';

let t, admin, cat;
beforeAll(async () => {
  t = await startApp();
  admin = await t.admin();
  cat = await seedCatalog(admin); // Haircut 4.000, Facial 6.000, Grooming package (both, 10% off)
});
afterAll(() => t?.close());

const haircut = (quantity = 1) => [{ type: 'service', id: cat.haircut.id, quantity }];
const facial = () => [{ type: 'service', id: cat.facial.id, quantity: 1 }];
const program = (body = {}) => admin.ok('PATCH', 'loyalty', {
  enabled: true, stampsRequired: 3, rewardServiceId: cat.haircut.id, qualifyingServiceIds: [], ...body,
});
const stamps = async (c) => (await admin.ok('GET', `customers/${c.id}/stamps`)).stamps;
/** Price and save a bill that uses the stamps, the way the billing screen does. */
async function redeem(client, customer, items, extra = {}) {
  const quote = await client.ok('POST', 'billing/quote', { customerId: customer.id, items, redeemLoyalty: true });
  return client.ok('POST', 'transactions', {
    customerId: customer.id, items, redeemLoyalty: true, paymentMethod: 'cash', idempotencyKey: crypto.randomUUID(), expectedTotal: quote.total, ...extra,
  });
}

describe('the loyalty stamp card', () => {
  it('is off until it is set up, and then gives no stamps', async () => {
    const customer = await newCustomer(admin);
    const tx = await sell(admin, customer, haircut());
    expect(tx.loyalty).toBeNull();
    expect(await stamps(customer)).toBe(0);
    const res = await admin.post('billing/quote', { customerId: customer.id, items: haircut(), redeemLoyalty: true });
    expect(res.status).toBe(400);
    expect(res.error).toMatch(/switched off/);
  });

  it('checks the set-up', async () => {
    expect((await admin.patch('loyalty', { enabled: true, stampsRequired: 3, rewardServiceId: null, qualifyingServiceIds: [] })).status).toBe(400);
    expect((await admin.patch('loyalty', { enabled: true, stampsRequired: 0, rewardServiceId: cat.haircut.id, qualifyingServiceIds: [] })).status).toBe(400);
    expect((await admin.patch('loyalty', { enabled: true, stampsRequired: 3, rewardServiceId: crypto.randomUUID(), qualifyingServiceIds: [] })).status).toBe(400);
    const saved = await program();
    expect(saved).toEqual({ enabled: true, stampsRequired: 3, rewardServiceId: cat.haircut.id, qualifyingServiceIds: [] });
    const pub = await t.client().get('public/salon');
    expect(pub.data.loyalty).toEqual({ stampsRequired: 3, reward: 'Haircut', earnedWith: [] });
  });

  it('adds one stamp per visit, then gives the reward service free', async () => {
    const customer = await newCustomer(admin, 'Regular');
    const first = await sell(admin, customer, haircut(2)); // two haircuts on one visit: still one stamp
    expect(first.loyalty).toEqual({ stamps: 1, required: 3, earned: true, used: 0 });
    await sell(admin, customer, facial());
    await sell(admin, customer, [{ type: 'deal', id: cat.deal.id, quantity: 1 }]);
    expect(await stamps(customer)).toBe(3);

    const quote = await admin.ok('POST', 'billing/quote', { customerId: customer.id, items: [...haircut(), ...facial()], redeemLoyalty: true });
    expect(quote).toMatchObject({ subtotal: 10000, loyaltyDiscount: 4000, loyaltyRewardName: 'Haircut', total: 6000 });
    expect(quote.lines[0]).toMatchObject({ loyaltyDiscount: 4000, net: 0 });

    const free = await redeem(admin, customer, [...haircut(), ...facial()]);
    expect(free).toMatchObject({ total: 6000, loyaltyDiscount: 4000, loyalty: { stamps: 0, required: 3, earned: false, used: 3 } });
    expect(await stamps(customer)).toBe(0);
    const [d] = await t.sql("SELECT amount, rule_name, details FROM transaction_discounts WHERE transaction_id = $1 AND kind = 'loyalty'", [free.id]);
    expect(d).toEqual({ amount: '4000', rule_name: 'Haircut', details: { stampsUsed: 3 } });

    const history = await admin.ok('GET', `customers/${customer.id}/stamps`);
    expect(history.entries.map((e) => [e.kind, e.change])).toEqual([['redeem', -3], ['earn', 1], ['earn', 1], ['earn', 1]]);
    expect(history.entries[0]).toMatchObject({ reason: 'Free Haircut', receiptNo: free.receiptNo, byName: 'Test Admin' });
  });

  it('refuses the reward without enough stamps or without the service on the bill', async () => {
    const customer = await newCustomer(admin);
    await sell(admin, customer, haircut());
    const early = await admin.post('billing/quote', { customerId: customer.id, items: haircut(), redeemLoyalty: true });
    expect(early.status).toBe(400);
    expect(early.error).toMatch(/1 of 3 stamps/);
    await admin.ok('POST', `customers/${customer.id}/stamps`, { change: 2, reason: 'Paper card' });
    const missing = await admin.post('billing/quote', { customerId: customer.id, items: facial(), redeemLoyalty: true });
    expect(missing.status).toBe(400);
    expect(missing.error).toMatch(/Add Haircut to the bill/);
    // The stamps must still be there when the bill is saved, not just when it was priced.
    const quote = await admin.ok('POST', 'billing/quote', { customerId: customer.id, items: haircut(), redeemLoyalty: true });
    await admin.ok('POST', `customers/${customer.id}/stamps`, { change: -1, reason: 'Given by mistake' });
    const late = await admin.post('transactions', {
      customerId: customer.id, items: haircut(), redeemLoyalty: true, paymentMethod: 'cash', idempotencyKey: crypto.randomUUID(), expectedTotal: quote.total,
    });
    expect(late.status).toBe(400);
  });

  it('only counts the services chosen to earn stamps', async () => {
    await program({ qualifyingServiceIds: [cat.facial.id] });
    const customer = await newCustomer(admin);
    expect((await sell(admin, customer, haircut())).loyalty).toMatchObject({ stamps: 0, earned: false });
    expect((await sell(admin, customer, [{ type: 'deal', id: cat.deal.id, quantity: 1 }])).loyalty).toMatchObject({ stamps: 1, earned: true });
    await program();
  });

  it('gives back used stamps and takes back an added stamp when a sale is cancelled', async () => {
    const customer = await newCustomer(admin);
    await admin.ok('POST', `customers/${customer.id}/stamps`, { change: 3, reason: 'Paper card' });
    const free = await redeem(admin, customer, haircut());
    expect(free.total).toBe(0);
    await admin.ok('POST', `transactions/${free.id}/cancel`, { reason: 'Wrong customer' });
    expect(await stamps(customer)).toBe(3);

    const paid = await sell(admin, customer, facial());
    expect(await stamps(customer)).toBe(4);
    await admin.ok('POST', `transactions/${paid.id}/cancel`, { reason: 'Mistake' });
    expect(await stamps(customer)).toBe(3);
    const kinds = (await admin.ok('GET', `customers/${customer.id}/stamps`)).entries.map((e) => [e.kind, e.change]);
    expect(kinds.slice(0, 2)).toEqual([['reverse', -1], ['earn', 1]]);

    // A refund keeps the stamps.
    const refunded = await sell(admin, customer, facial());
    await admin.ok('POST', `transactions/${refunded.id}/refund`, { amount: 1000, reason: 'Unhappy' });
    expect(await stamps(customer)).toBe(4);
  });

  it('counts the reward as its own discount in reports and on the dashboard', async () => {
    const report = await admin.ok('GET', 'reports/discounts');
    expect(report.columns.map((c) => c.label)).toContain('Loyalty reward');
    const dash = await admin.ok('GET', 'dashboard');
    expect(dash.kpis.loyaltyDiscount).toBe(4000); // the cancelled free haircut does not count
  });

  it('keeps set-up and corrections to people allowed to', async () => {
    const counter = await t.staff(admin, ['transactions.create', 'customers.view', 'discounts.apply']);
    expect((await counter.get('loyalty')).status).toBe(403);
    const customer = await newCustomer(admin);
    expect((await counter.post(`customers/${customer.id}/stamps`, { change: 5, reason: 'x' })).status).toBe(403);
    expect((await counter.get(`customers/${customer.id}/stamps`)).status).toBe(200);
    // Anyone billing may use a customer's earned reward.
    await admin.ok('POST', `customers/${customer.id}/stamps`, { change: 3, reason: 'Paper card' });
    expect((await redeem(counter, customer, haircut())).loyalty.used).toBe(3);
    expect((await admin.post(`customers/${customer.id}/stamps`, { change: -1, reason: 'x' })).status).toBe(400);
    expect((await admin.post(`customers/${customer.id}/stamps`, { change: 0, reason: 'x' })).status).toBe(400);
    await expect(t.sql('UPDATE loyalty_stamps SET change = 50')).rejects.toThrow(/not allowed/);
  });
});
