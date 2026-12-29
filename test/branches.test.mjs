import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDate, newCustomer, seedCatalog, sell, startApp } from './helpers.mjs';

let t, admin, cat, main, second;
beforeAll(async () => {
  t = await startApp();
  admin = await t.admin();
  cat = await seedCatalog(admin);
  [main] = await admin.ok('GET', 'branches');
});
afterAll(() => t?.close());

const haircut = () => [{ type: 'service', id: cat.haircut.id, quantity: 1 }];

describe('branches', () => {
  it('starts with one branch that holds everything, so nobody has to choose', async () => {
    expect(main).toMatchObject({ active: true, position: 0 });
    const me = await admin.ok('GET', 'auth/me');
    expect(me.user.branches).toEqual([{ id: main.id, name: main.name, active: true }]);
    expect(me.user.allBranches).toBe(true);
    const customer = await newCustomer(admin);
    const tx = await sell(admin, customer, haircut());
    expect(tx).toMatchObject({ branchId: main.id, branchName: main.name });
  });

  it('opens a second branch, and from then on work needs a chosen branch', async () => {
    second = await admin.ok('POST', 'branches', {
      name: 'Gulberg', address: 'Main Boulevard, Gulberg III, Lahore', phone: '0300 1234567', workingDays: [1, 2, 3, 4, 5, 6],
      workStart: '11:00', workEnd: '23:00', mapUrl: 'https://maps.example.com/gulberg',
    });
    expect(second).toMatchObject({ name: 'Gulberg', position: 1, active: true });
    expect((await admin.post('branches', { name: 'gulberg' })).status).toBe(409);
    expect((await admin.post('branches', { name: 'X', mapUrl: 'javascript:alert(1)' })).status).toBe(400);

    const customer = await newCustomer(admin);
    const res = await admin.post('transactions', { customerId: customer.id, items: haircut(), paymentMethod: 'cash', idempotencyKey: crypto.randomUUID(), expectedTotal: 4000 });
    expect(res.status).toBe(400);
    expect(res.error).toMatch(/Choose a branch/);

    admin.branch = second.id;
    const tx = await sell(admin, customer, haircut());
    expect(tx).toMatchObject({ branchId: second.id, branchName: 'Gulberg', branchAddress: 'Main Boulevard, Gulberg III, Lahore', branchPhone: '0300 1234567' });
    admin.branch = null;
  });

  it('keeps sales, cash, expenses and stock apart per branch', async () => {
    admin.branch = main.id;
    const mainList = await admin.ok('GET', 'transactions');
    expect(mainList.items.every((x) => x.branchId === main.id)).toBe(true);
    await admin.ok('POST', 'expenses', { date: localDate(), category: 'Miscellaneous', amount: 300, paidFromDrawer: true });
    const product = await admin.ok('POST', 'products', { name: 'Hair wax', unit: 'jar', lowStockAt: 2 });
    await admin.ok('POST', `products/${product.id}/movements`, { type: 'purchase', quantity: 10 });
    const mainDrawer = await admin.ok('GET', 'cash/drawer');
    expect(mainDrawer).toMatchObject({ branchId: main.id });
    expect(mainDrawer.figures).toMatchObject({ cashSales: 4000, cashExpenses: 300, expected: 3700 });

    admin.branch = second.id;
    const drawer = await admin.ok('GET', 'cash/drawer');
    expect(drawer).toMatchObject({ branchId: second.id, previousId: null });
    expect(drawer.figures).toMatchObject({ cashSales: 4000, cashExpenses: 0, expected: 4000, salesCount: 1 });
    await admin.ok('POST', `products/${product.id}/movements`, { type: 'purchase', quantity: 3 });
    await admin.ok('POST', `products/${product.id}/movements`, { type: 'usage', quantity: 2 });
    const closing = await admin.ok('POST', 'cash/closings', { previousId: null, openingFloat: 0, counted: 4000, takenOut: 4000 });
    expect(closing).toMatchObject({ branchId: second.id, branchName: 'Gulberg', expected: 4000 });
    const [here] = await admin.ok('GET', 'products');
    expect(here.stock).toBe(1);
    const expenses = await admin.ok('GET', 'expenses');
    expect(expenses.items ?? expenses).toEqual([]);

    // Closing one branch's drawer leaves the other open.
    admin.branch = main.id;
    expect((await admin.ok('GET', 'cash/drawer')).previousId).toBeNull();

    admin.branch = 'all';
    const [all] = await admin.ok('GET', 'products');
    expect(all.stock).toBe(11);
    expect(all.byBranch).toEqual(expect.arrayContaining([
      { branchId: main.id, branchName: main.name, stock: 10 }, { branchId: second.id, branchName: 'Gulberg', stock: 1 }]));
    expect((await admin.ok('GET', 'transactions')).items).toHaveLength(2);
    expect((await admin.post('cash/closings', { previousId: null, counted: 0, takenOut: 0 })).status).toBe(400);
    const report = await admin.ok('GET', 'reports/branches');
    expect(report.rows.map((r) => r.branch).sort()).toEqual(['Gulberg', main.name].sort());
    admin.branch = null;
  });

  it('shows staff only their own branch', async () => {
    const barber = await t.staff(admin, ['transactions.create', 'transactions.view', 'cash.close', 'inventory.view', 'staff.view'], { branchIds: [second.id] });
    const me = await barber.ok('GET', 'auth/me');
    expect(me.user.branches.map((b) => b.id)).toEqual([second.id]);
    expect(me.user.allBranches).toBe(false);

    // With one branch, it is chosen for them.
    const list = await barber.ok('GET', 'transactions');
    expect(list.items.map((x) => x.branchId)).toEqual([second.id]);
    const customer = await newCustomer(admin);
    expect(await sell(barber, customer, haircut())).toMatchObject({ branchId: second.id });

    admin.branch = main.id;
    const mainBill = (await admin.ok('GET', 'transactions')).items[0];
    admin.branch = null;
    expect((await barber.get(`transactions/${mainBill.id}`)).status).toBe(404);
    // A branch they do not work at (left by someone else on the same computer) is ignored, never widened to.
    barber.branch = main.id;
    expect((await barber.ok('GET', 'auth/me')).user.name).toBeTruthy();
    expect((await barber.ok('GET', 'transactions')).items.every((x) => x.branchId === second.id)).toBe(true);
    barber.branch = null;

    const staff = await barber.ok('GET', 'staff');
    expect(staff.every((s) => s.branchIds.includes(second.id))).toBe(true);
    expect((await barber.post('branches', { name: 'Not allowed' })).status).toBe(403);
    expect((await barber.ok('GET', 'branches')).map((b) => b.id)).toEqual([second.id]);
  });

  it('sends each branch only its own notifications', async () => {
    const watcher = await t.staff(admin, ['transactions.view'], { branchIds: [main.id] });
    const notes = await watcher.ok('GET', 'notifications');
    const sales = notes.items ?? notes;
    expect(sales.length).toBeGreaterThan(0);
    const [{ n: secondNotes }] = await t.sql('SELECT count(*)::int AS n FROM notifications WHERE branch_id = $1', [second.id]);
    expect(secondNotes).toBeGreaterThan(0);
    const mainOnly = await t.sql('SELECT id FROM notifications WHERE branch_id = $1', [second.id]);
    const seen = new Set(sales.map((x) => x.id));
    expect(mainOnly.some((r) => seen.has(r.id))).toBe(false);
  });

  it('cannot close the last open branch, and a closed branch takes no sales', async () => {
    await admin.ok('PATCH', `branches/${second.id}`, { active: false });
    expect((await admin.patch(`branches/${main.id}`, { active: false })).status).toBe(400);
    admin.branch = second.id;
    const customer = await newCustomer(admin);
    const res = await admin.post('transactions', { customerId: customer.id, items: haircut(), paymentMethod: 'cash', idempotencyKey: crypto.randomUUID(), expectedTotal: 4000 });
    expect(res.status).toBe(400);
    expect(res.error).toMatch(/Gulberg is closed/);
    admin.branch = null;
  });

  it('lists the open branches on the public website', async () => {
    const salon = await t.client().ok('GET', 'public/salon');
    expect(salon.branches).toEqual([expect.objectContaining({ name: main.name })]);
    await admin.ok('PATCH', `branches/${second.id}`, { active: true });
    const again = await t.client().ok('GET', 'public/salon');
    expect(again.branches.map((b) => b.name)).toEqual([main.name, 'Gulberg']);
    expect(again.branches[1]).toEqual({
      name: 'Gulberg', address: 'Main Boulevard, Gulberg III, Lahore', phone: '0300 1234567', email: '',
      workingDays: [1, 2, 3, 4, 5, 6], workStart: '11:00', workEnd: '23:00', mapUrl: 'https://maps.example.com/gulberg',
    });
  });
});
