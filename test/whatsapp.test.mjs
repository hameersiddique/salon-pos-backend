import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newCustomer, seedCatalog, sell, startApp } from './helpers.mjs';

let t, admin, cat;
beforeAll(async () => {
  t = await startApp();
  admin = await t.admin();
  cat = await seedCatalog(admin);
});
afterAll(() => t?.close());

const haircut = () => [{ type: 'service', id: cat.haircut.id, quantity: 1 }];

describe('sending receipts on WhatsApp', () => {
  it('counts each send apart from prints, and keeps it in the history', async () => {
    const tx = await sell(admin, await newCustomer(admin, 'Ali'), haircut());
    expect(tx.sentCount).toBe(0);
    expect(await admin.ok('POST', `transactions/${tx.id}/whatsapp`)).toEqual({ sentCount: 1 });
    expect(await admin.ok('POST', `transactions/${tx.id}/whatsapp`)).toEqual({ sentCount: 2 });
    const again = await admin.ok('GET', `transactions/${tx.id}`);
    expect(again).toMatchObject({ sentCount: 2, printCount: 0 });
    const rows = await t.sql('SELECT channel, user_name FROM receipt_prints WHERE transaction_id = $1', [tx.id]);
    expect(rows).toEqual([{ channel: 'whatsapp', user_name: 'Test Admin' }, { channel: 'whatsapp', user_name: 'Test Admin' }]);
    const [log] = await t.sql("SELECT action, after FROM audit_logs WHERE module = 'receipts' ORDER BY id DESC LIMIT 1");
    expect(log).toMatchObject({ action: 'whatsapp', after: { sentCount: 2, to: tx.customerPhone } });
  });

  it('lets the counter send its own receipts only', async () => {
    const counter = await t.staff(admin, ['transactions.create', 'receipts.print', 'customers.view']);
    const own = await sell(counter, await newCustomer(admin), haircut());
    expect((await counter.post(`transactions/${own.id}/whatsapp`)).status).toBe(200);
    const other = await sell(admin, await newCustomer(admin), haircut());
    expect((await counter.post(`transactions/${other.id}/whatsapp`)).status).toBe(403);
    const barber = await t.staff(admin, ['transactions.view']);
    expect((await barber.post(`transactions/${other.id}/whatsapp`)).status).toBe(403);
  });

  it('has a message the salon can change', async () => {
    const settings = await admin.ok('GET', 'settings');
    expect(settings.whatsappMessage).toMatch(/\{receipt\}/);
    await admin.ok('PATCH', 'settings', { whatsappMessage: 'Shukriya {customer}! Receipt {receipt}: {total}' });
    expect((await admin.ok('GET', 'settings')).whatsappMessage).toBe('Shukriya {customer}! Receipt {receipt}: {total}');
    expect((await admin.patch('settings', { whatsappMessage: 'x'.repeat(501) })).status).toBe(400);
  });
});
