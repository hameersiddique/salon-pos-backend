import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedCatalog, startApp } from './helpers.mjs';

let t, admin, cat;
beforeAll(async () => {
  t = await startApp();
  admin = await t.admin();
  cat = await seedCatalog(admin);
});
afterAll(() => t?.close());

describe('public salon information for the website', () => {
  it('needs no sign-in and shows only active services and deals on offer', async () => {
    await admin.ok('PATCH', 'settings', { salonName: 'Fresh Cuts', address: 'DHA Phase 6, Lahore', phone: '+92 300 0000000' });
    const hidden = await admin.ok('POST', 'services', { name: 'Old service', price: 100, active: false });
    await admin.ok('POST', 'deals', { name: 'Expired', discountType: 'none', endDate: '2020-01-01', items: [{ serviceId: cat.haircut.id, quantity: 1 }] });
    const res = await t.client().get('public/salon');
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ name: 'Fresh Cuts', address: 'DHA Phase 6, Lahore', phone: '+92 300 0000000' });
    expect(res.data.countryCode).toMatch(/^\d+$/);
    expect(res.data.services.map((s) => s.name)).toEqual(['Haircut', 'Facial']);
    expect(res.data.services.map((s) => s.id)).not.toContain(hidden.id);
    expect(res.data.deals).toEqual([expect.objectContaining({
      name: 'Grooming package', original: 10000, price: 9000,
      services: [{ name: 'Haircut', quantity: 1 }, { name: 'Facial', quantity: 1 }],
    })]);
  });

  it('shares nothing internal', async () => {
    const text = JSON.stringify((await t.client().get('public/salon')).data);
    for (const word of ['paymentMethods', 'taxRate', 'maxTotalUses', 'discountValue', 'graceMinutes', 'expenseCategories', 'customer', 'clients', 'visits', 'team', 'stats']) {
      expect(text).not.toContain(word);
    }
  });
});
