import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDate, newCustomer, seedCatalog, sell, startApp } from './helpers.mjs';

let t, admin, cat;
beforeAll(async () => {
  t = await startApp();
  admin = await t.admin();
  cat = await seedCatalog(admin);
});
afterAll(() => t?.close());

const haircut = () => [{ type: 'service', id: cat.haircut.id, quantity: 1 }]; // 4.000
const drawer = (client = admin) => client.ok('GET', 'cash/drawer');
const close = async (body, client = admin) => {
  const d = await drawer(admin);
  return client.ok('POST', 'cash/closings', { previousId: d.previousId, ...body });
};
const expense = (body) => admin.ok('POST', 'expenses', { date: localDate(), category: 'Miscellaneous', amount: 500, ...body });

describe('closing the cash drawer', () => {
  it('works out the cash expected from the float, cash sales and expenses paid from the drawer', async () => {
    const start = await drawer();
    expect(start).toMatchObject({ previousId: null, needsOpeningFloat: true });

    const customer = await newCustomer(admin);
    await sell(admin, customer, haircut());
    await sell(admin, customer, haircut());
    await sell(admin, customer, haircut(), { paymentMethod: 'card', reference: 'slip 1' });
    await expense({ amount: 700, paidFromDrawer: true, description: 'Tea' });
    await expense({ amount: 9000, description: 'Rent, paid by bank' });

    const now = await drawer();
    expect(now.figures).toMatchObject({
      openingFloat: 0, cashSales: 8000, cashRefunds: 0, cashCancelled: 0, cashExpenses: 700, expected: 7300, salesCount: 3,
      otherMethods: [{ method: 'card', name: 'Card (KNET / Visa)', amount: 4000 }],
    });

    const res = await admin.post('cash/closings', { previousId: null, counted: 10000, takenOut: 8000 });
    expect(res.status).toBe(400);
    expect(res.error).toMatch(/cash that was in the drawer at the start/);

    const closing = await admin.ok('POST', 'cash/closings', {
      previousId: null, openingFloat: 2000, counted: 9000, takenOut: 6000, note: 'Evening count',
      denominations: { 5000: 1, 1000: 4 },
    });
    expect(closing).toMatchObject({
      openingFloat: 2000, expected: 9300, counted: 9000, difference: -300, takenOut: 6000, kept: 3000,
      denominations: { 5000: 1, 1000: 4 }, note: 'Evening count', closedByName: 'Test Admin', voided: false,
    });

    const [note] = await t.sql("SELECT title, body, permission FROM notifications WHERE title LIKE 'Cash %' ORDER BY created_at DESC LIMIT 1");
    expect(note).toMatchObject({ title: 'Cash short at closing', permission: 'cash.view' });
    expect(note.body).toMatch(/^0\.300 KWD short, counted by Test Admin$/);
    const [log] = await t.sql("SELECT action, after FROM audit_logs WHERE module = 'cash' ORDER BY id DESC LIMIT 1");
    expect(log).toMatchObject({ action: 'close', after: { expected: 9300, counted: 9000, difference: -300 } });
  });

  it('starts the next period from the cash left in the drawer', async () => {
    const d = await drawer();
    expect(d.needsOpeningFloat).toBe(false);
    expect(d.figures).toMatchObject({ openingFloat: 3000, cashSales: 0, expected: 3000, salesCount: 0 });
    // A float entered now is ignored: it comes from the last closing.
    const closing = await close({ openingFloat: 99999, counted: 3000, takenOut: 0 });
    expect(closing).toMatchObject({ openingFloat: 3000, expected: 3000, difference: 0 });
  });

  it('takes refunds and cancellations of earlier cash sales out of the period they are paid back in', async () => {
    const customer = await newCustomer(admin);
    const refunded = await sell(admin, customer, haircut());
    const cancelled = await sell(admin, customer, haircut());
    const card = await sell(admin, customer, haircut(), { paymentMethod: 'card' });
    await close({ counted: 11000, takenOut: 8000 }); // 3000 + 8000 cash sales

    await admin.ok('POST', `transactions/${refunded.id}/refund`, { amount: 1500, reason: 'Unhappy' });
    await admin.ok('POST', `transactions/${cancelled.id}/cancel`, { reason: 'Wrong customer' });
    await admin.ok('POST', `transactions/${card.id}/refund`, { amount: 4000, reason: 'Card refund' });
    const d = await drawer();
    expect(d.figures).toMatchObject({
      openingFloat: 3000, cashSales: 0, cashRefunds: 1500, cashCancelled: 4000, expected: -2500,
      otherMethods: [{ method: 'card', amount: -4000 }],
    });
    const [row] = await t.sql('SELECT cancelled_at IS NOT NULL AS set FROM transactions WHERE id = $1', [cancelled.id]);
    expect(row.set).toBe(true);
    // Paid back out of the drawer with money added from outside; the count shows it.
    const closing = await close({ counted: 0, takenOut: 0 });
    expect(closing).toMatchObject({ expected: -2500, difference: 2500 });
    const [note] = await t.sql("SELECT title FROM notifications WHERE title LIKE 'Cash %' ORDER BY created_at DESC LIMIT 1");
    expect(note.title).toBe('Cash over at closing');
  });

  it('refuses a second closing made from the same screen, and checks the counts', async () => {
    const d = await drawer();
    await admin.ok('POST', 'cash/closings', { previousId: d.previousId, counted: 0, takenOut: 0 });
    const again = await admin.post('cash/closings', { previousId: d.previousId, counted: 0, takenOut: 0 });
    expect(again.status).toBe(409);
    expect(again.error).toMatch(/closed by someone else/);

    const fresh = (await drawer()).previousId;
    const tooMuch = await admin.post('cash/closings', { previousId: fresh, counted: 1000, takenOut: 2000 });
    expect(tooMuch.status).toBe(400);
    const wrongSum = await admin.post('cash/closings', { previousId: fresh, counted: 1000, takenOut: 0, denominations: { 500: 1 } });
    expect(wrongSum.status).toBe(400);
    expect(wrongSum.error).toMatch(/do not add up/);
  });

  it('lets the counter close without seeing what the drawer should hold', async () => {
    const counter = await t.staff(admin, ['cash.close']);
    const d = await drawer(counter);
    expect(d.figures).toBeUndefined();
    expect(d.previousId).toBeTruthy();
    const closing = await close({ counted: 0, takenOut: 0 }, counter);
    expect(closing).not.toHaveProperty('expected');
    expect(closing).not.toHaveProperty('difference');
    expect(closing).toMatchObject({ counted: 0, kept: 0 });
    expect((await counter.get('cash/closings')).status).toBe(403);
    expect((await counter.post(`cash/closings/${closing.id}/void`, { reason: 'x' })).status).toBe(403);

    const nobody = await t.staff(admin, ['transactions.create']);
    expect((await nobody.get('cash/drawer')).status).toBe(403);
  });

  it('locks expenses paid from the drawer once they are counted, until the closing is voided', async () => {
    const tea = await expense({ amount: 300, paidFromDrawer: true });
    const bank = await expense({ amount: 300 });
    const closing = await close({ counted: 0, takenOut: 0 });
    expect(closing.cashExpenses).toBe(300);

    for (const res of [
      await admin.patch(`expenses/${tea.id}`, { amount: 400 }),
      await admin.post(`expenses/${tea.id}/void`),
      await admin.patch(`expenses/${bank.id}`, { paidFromDrawer: true }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.error).toMatch(/already counted/);
    }
    // Anything that does not touch the drawer can still be corrected.
    await admin.ok('PATCH', `expenses/${tea.id}`, { description: 'Tea for clients' });
    await admin.ok('PATCH', `expenses/${bank.id}`, { amount: 350 });

    const voided = await admin.ok('POST', `cash/closings/${closing.id}/void`, { reason: 'Recount' });
    expect(voided).toMatchObject({ voided: true, voidReason: 'Recount', voidedByName: 'Test Admin' });
    await admin.ok('PATCH', `expenses/${tea.id}`, { amount: 400 });
    const redo = await close({ counted: 0, takenOut: 0 });
    expect(redo.cashExpenses).toBe(400);
    expect(redo.from).toBe(closing.from);
  });

  it('only voids the latest closing, once', async () => {
    const list = await admin.ok('GET', 'cash/closings');
    const live = list.filter((c) => !c.voided);
    expect(list[0].closedAt >= list[list.length - 1].closedAt).toBe(true);
    const older = await admin.post(`cash/closings/${live[1].id}/void`, { reason: 'x' });
    expect(older.status).toBe(409);
    expect(older.error).toMatch(/Only the latest/);
    const already = await admin.post(`cash/closings/${list.find((c) => c.voided).id}/void`, { reason: 'x' });
    expect(already.status).toBe(409);
    expect((await admin.post(`cash/closings/${live[0].id}/void`, { reason: '' })).status).toBe(400);
  });

  it('cannot be rewritten in the database', async () => {
    const [row] = await t.sql('SELECT id FROM cash_closings WHERE NOT voided ORDER BY closed_at DESC LIMIT 1');
    await expect(t.sql('UPDATE cash_closings SET counted = counted + 1000, difference = difference + 1000 WHERE id = $1', [row.id])).rejects.toThrow(/cannot be edited/);
    await expect(t.sql('DELETE FROM cash_closings WHERE id = $1', [row.id])).rejects.toThrow(/not allowed/);
    const [voided] = await t.sql('SELECT id FROM cash_closings WHERE voided LIMIT 1');
    await expect(t.sql("UPDATE cash_closings SET voided = false WHERE id = $1", [voided.id])).rejects.toThrow(/cannot be edited/);
    await expect(t.sql("UPDATE transactions SET cancelled_at = now() WHERE cancelled_at IS NOT NULL")).rejects.toThrow(/cancellation time/);
  });

  it('gives the billing counter role closing by default', async () => {
    const [role] = await t.sql("SELECT array_agg(permission_key ORDER BY permission_key) AS p FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE r.name = 'Reception'");
    expect(role.p).toContain('cash.close');
    expect(role.p).not.toContain('cash.view');
    const [manager] = await t.sql("SELECT array_agg(permission_key) AS p FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE r.name = 'Manager'");
    expect(manager.p).toEqual(expect.arrayContaining(['cash.close', 'cash.view', 'cash.void']));
  });
});

describe('correcting a closing', () => {
  it('is for super admins only, with a reason', async () => {
    const older = await close({ counted: 1000, takenOut: 0 });
    const manager = await t.staff(admin, ['cash.view', 'cash.void', 'cash.close']);
    const res = await manager.patch(`cash/closings/${older.id}`, { counted: 2000, reason: 'Miscounted' });
    expect(res.status).toBe(403);
    expect(res.error).toMatch(/Only a super admin/);
    expect((await admin.patch(`cash/closings/${older.id}`, { counted: 2000 })).status).toBe(400);
    expect((await admin.patch(`cash/closings/${older.id}`, { reason: 'No change' })).status).toBe(400);
  });

  it('changes only the counted side, and keeps the history', async () => {
    const closing = await close({ counted: 1000, takenOut: 500, denominations: { 500: 2 } });
    const fixed = await admin.ok('PATCH', `cash/closings/${closing.id}`, { counted: 1500, takenOut: 1000, reason: 'Found a note under the tray' });
    expect(fixed).toMatchObject({
      expected: closing.expected, counted: 1500, difference: 1500 - closing.expected, takenOut: 1000, kept: 500,
      denominations: {}, editCount: 1,
    });
    expect(fixed.edits).toEqual([expect.objectContaining({
      byName: 'Test Admin', reason: 'Found a note under the tray',
      before: expect.objectContaining({ counted: 1000, takenOut: 500 }), after: expect.objectContaining({ counted: 1500, takenOut: 1000 }),
    })]);
    const list = await admin.ok('GET', 'cash/closings');
    expect(list.find((c) => c.id === closing.id).editCount).toBe(1);
    const [note] = await t.sql("SELECT body FROM notifications WHERE title = 'Cash closing corrected' ORDER BY created_at DESC LIMIT 1");
    expect(note.body).toMatch(/^By Test Admin: counted 1\.500 KWD/);
    const [log] = await t.sql("SELECT action FROM audit_logs WHERE module = 'cash' ORDER BY id DESC LIMIT 1");
    expect(log.action).toBe('edit');

    // The next period starts from the corrected cash left.
    expect((await drawer()).figures.openingFloat).toBe(500);
  });

  it('keeps the cash left of an earlier closing, which the next one started from', async () => {
    const first = await close({ counted: 800, takenOut: 300 }); // leaves 500
    await close({ counted: 500, takenOut: 0 });
    const res = await admin.patch(`cash/closings/${first.id}`, { counted: 900, reason: 'Recount' });
    expect(res.status).toBe(409);
    expect(res.error).toMatch(/next closing started from the cash left/);
    const ok = await admin.ok('PATCH', `cash/closings/${first.id}`, { counted: 900, takenOut: 400, note: 'Recounted', reason: 'Recount' });
    expect(ok).toMatchObject({ counted: 900, takenOut: 400, kept: 500, note: 'Recounted' });
  });

  it('refuses voided closings and changes made around the application', async () => {
    const latest = await close({ counted: 0, takenOut: 0 });
    await admin.ok('POST', `cash/closings/${latest.id}/void`, { reason: 'Redo' });
    expect((await admin.patch(`cash/closings/${latest.id}`, { counted: 100, reason: 'x' })).status).toBe(409);

    const [row] = await t.sql('SELECT id FROM cash_closings WHERE NOT voided ORDER BY closed_at DESC LIMIT 1');
    await expect(t.sql(`BEGIN; SELECT set_config('salon.cash_closing_edit', '${row.id}', true);
      UPDATE cash_closings SET cash_sales = cash_sales + 1000, expected = expected + 1000, difference = difference - 1000 WHERE id = '${row.id}';`))
      .rejects.toThrow(/cannot be edited/);
    await t.sql('ROLLBACK');
    await expect(t.sql("UPDATE cash_closing_edits SET reason = 'x'")).rejects.toThrow(/not allowed/);
  });
});
