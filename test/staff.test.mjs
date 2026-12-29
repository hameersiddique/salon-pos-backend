import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cnic, localDate, newCustomer, seedCatalog, sell, startApp, uuid } from './helpers.mjs';

let t, admin, cat;
beforeAll(async () => {
  t = await startApp();
  admin = await t.admin();
  cat = await seedCatalog(admin);
});
afterAll(() => t?.close());

const profile = (extra = {}) => ({
  name: 'Asad', phone: '555', email: `${uuid().slice(0, 8)}@test.local`, designation: 'Barber', joiningDate: '2026-01-01', cnic: cnic(), ...extra,
});
const jpeg = (size = 100) => `data:image/jpeg;base64,${Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(size)]).toString('base64')}`;
const weekdayOf = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

describe('CNIC', () => {
  it('is required, formatted the same way every time, and unique', async () => {
    expect((await admin.post('staff', profile({ cnic: undefined }))).status).toBe(400);
    expect((await admin.post('staff', profile({ cnic: '12345-123' }))).status).toBe(400);
    const saved = await admin.ok('POST', 'staff', profile({ cnic: '3520212345671' }));
    expect(saved.cnic).toBe('35202-1234567-1');
    const clash = await admin.post('staff', profile({ cnic: '35202-1234567-1' }));
    expect(clash.status).toBe(409);
    expect(clash.error).toContain('Asad');
    const other = await admin.ok('POST', 'staff', profile());
    expect((await admin.patch(`staff/${other.id}`, { cnic: '35202 1234567 1' })).status).toBe(409);
    expect((await admin.ok('PATCH', `staff/${saved.id}`, { cnic: '35202-1234567-1', name: 'Asad Ali' })).name).toBe('Asad Ali');
  });

  it('is shown in full only to people who may edit staff', async () => {
    await admin.ok('POST', 'staff', profile({ cnic: '42101-7654321-3', name: 'Masked' }));
    const viewer = await t.staff(admin, ['staff.view']);
    const seen = (await viewer.ok('GET', 'staff')).find((s) => s.name === 'Masked');
    expect(seen.cnic).toBe('42101-*******-3');
    expect((await admin.ok('GET', 'staff')).find((s) => s.name === 'Masked').cnic).toBe('42101-7654321-3');
  });
});

describe('CNIC card images', () => {
  it('are stored apart from the profile, replaced, removed and audited', async () => {
    const person = await admin.ok('POST', 'staff', profile());
    expect((await admin.get(`staff/${person.id}/documents/cnic_front`)).status).toBe(404);
    const after = await admin.ok('POST', `staff/${person.id}/documents/cnic_front`, { data: jpeg() });
    expect(after).toMatchObject({ hasCnicFront: true, hasCnicBack: false });
    await admin.ok('POST', `staff/${person.id}/documents/cnic_front`, { data: jpeg(200) });
    expect((await admin.ok('GET', `staff/${person.id}/documents/cnic_front`)).data).toBe(jpeg(200));
    expect(JSON.stringify(await admin.ok('GET', 'staff'))).not.toContain(jpeg(200));
    expect((await admin.ok('DELETE', `staff/${person.id}/documents/cnic_front`)).hasCnicFront).toBe(false);
    const actions = (await t.sql("SELECT action FROM audit_logs WHERE module = 'staff' AND record_id = $1 ORDER BY id", [person.id])).map((r) => r.action);
    expect(actions).toEqual(['create', 'document_uploaded', 'document_replaced', 'document_removed']);
    expect(JSON.stringify(await t.sql('SELECT after FROM audit_logs WHERE record_id = $1', [person.id]))).not.toContain('base64');
  });

  it('refuse other files, other sides and people without permission', async () => {
    const person = await admin.ok('POST', 'staff', profile());
    expect((await admin.post(`staff/${person.id}/documents/passport`, { data: jpeg() })).status).toBe(400);
    expect((await admin.post(`staff/${person.id}/documents/cnic_back`, { data: 'data:image/jpeg;base64,AAAA' })).status).toBe(400);
    expect((await admin.post(`staff/${person.id}/documents/cnic_back`, { data: jpeg(410_000) })).status).toBe(400);
    const viewer = await t.staff(admin, ['staff.view']);
    expect((await viewer.post(`staff/${person.id}/documents/cnic_back`, { data: jpeg() })).status).toBe(403);
    expect((await viewer.get(`staff/${person.id}/documents/cnic_back`)).status).toBe(403);
  });
});

describe('working days and hours for each person', () => {
  /** A recent past day, and the same weekday's neighbour that is not in the schedule. */
  const day = localDate(-3);
  const offDay = localDate(-4);

  it('are validated', async () => {
    const bad = [[{ day: 7, start: '10:00', end: '18:00' }], [{ day: 1, start: '10:00', end: '10:00' }],
      [{ day: 1, start: '10:00', end: '18:00' }, { day: 1, start: '12:00', end: '20:00' }], [{ day: 1, start: '9am', end: '18:00' }], []];
    for (const schedule of bad) expect((await admin.post('staff', profile({ schedule }))).status, JSON.stringify(schedule)).toBe(400);
  });

  it('decide lateness, days off, overtime and expected days', async () => {
    const schedule = [{ day: weekdayOf(day), start: '12:00', end: '20:00' }];
    const person = await admin.ok('POST', 'staff', profile({ schedule, joiningDate: localDate(-9) }));
    expect(person.schedule).toEqual(schedule);
    const entry = (date, checkIn, checkOut) => admin.ok('POST', 'attendance/manual', { staffId: person.id, date, checkIn, checkOut, reason: 'test' });
    await entry(day, '12:30', '19:00');
    await entry(offDay, '12:00', '14:00');
    const data = await admin.ok('GET', `attendance?from=${localDate(-10)}&to=${localDate(-1)}&staffId=${person.id}`);
    const on = data.days.find((d) => d.date === day);
    const off = data.days.find((d) => d.date === offDay);
    expect(on).toMatchObject({ scheduled: true, lateMinutes: 30, earlyMinutes: 60, overtimeMinutes: 0 });
    expect(off).toMatchObject({ scheduled: false, lateMinutes: 0, earlyMinutes: 0, overtimeMinutes: 120 });
    // Since joining, the scheduled weekday has come round once.
    expect(data.summary[0]).toMatchObject({ presentDays: 2, expectedDays: 1, attendancePct: 100 });
  });

  it('show who is off today, and go back to salon hours when cleared', async () => {
    const today = localDate(0);
    const person = await admin.ok('POST', 'staff', profile({ name: 'Day Off', schedule: [{ day: (weekdayOf(today) + 1) % 7, start: '10:00', end: '18:00' }] }));
    const row = (await admin.ok('GET', 'attendance/today')).find((r) => r.staffId === person.id);
    expect(row).toMatchObject({ status: 'off', shiftStart: null });
    expect((await admin.ok('PATCH', `staff/${person.id}`, { schedule: null })).schedule).toBeNull();
  });
});

describe('served by', () => {
  const items = () => [{ type: 'service', id: cat.haircut.id, quantity: 1 }];

  it('defaults to the person billing, can be another staff member, and is kept apart from the creator', async () => {
    const cashier = await t.staff(admin, ['transactions.create', 'transactions.served_by'], { name: 'Cashier Kamran' });
    const barber = await admin.ok('POST', 'staff', profile({ name: 'Barber Bilal' }));
    expect((await cashier.ok('GET', 'staff/options')).staff.map((s) => s.name)).toContain('Barber Bilal');

    const own = await sell(cashier, await newCustomer(admin), items());
    expect(own).toMatchObject({ staffName: 'Cashier Kamran', servedByStaffId: cashier.staffId, servedByName: 'Cashier Kamran' });
    const other = await sell(cashier, await newCustomer(admin), items(), { servedByStaffId: barber.id });
    expect(other).toMatchObject({ staffName: 'Cashier Kamran', staffUserId: cashier.userId, servedByStaffId: barber.id, servedByName: 'Barber Bilal' });
    // The administrator has no staff profile, so their own sales are served by them by name only.
    expect(await sell(admin, await newCustomer(admin), items())).toMatchObject({ servedByStaffId: null, servedByName: 'Test Admin' });

    const list = await admin.ok('GET', `transactions?servedById=${barber.id}`);
    expect(list.items.map((x) => x.id)).toEqual([other.id]);
    expect((await admin.ok('GET', `dashboard?servedById=${barber.id}`)).kpis.transactions).toBe(1);
    const report = await admin.ok('GET', 'reports/staff_revenue');
    expect(report.rows.find((r) => r.staff === 'Barber Bilal')).toMatchObject({ count: 1 });
  });

  it('can only be changed with permission', async () => {
    const biller = await t.staff(admin, ['transactions.create'], { name: 'Biller Only' });
    const barber = await admin.ok('POST', 'staff', profile({ name: 'Not Mine' }));
    const customer = await newCustomer(admin);
    const quote = await biller.ok('POST', 'billing/quote', { customerId: customer.id, items: items() });
    const body = { customerId: customer.id, items: items(), paymentMethod: 'cash', expectedTotal: quote.total };
    const refused = await biller.post('transactions', { ...body, idempotencyKey: uuid(), servedByStaffId: barber.id });
    expect(refused.status).toBe(403);
    expect((await biller.post('transactions', { ...body, idempotencyKey: uuid(), servedByStaffId: null })).status).toBe(403);
    // Naming themselves, or leaving it out, is always allowed.
    const own = await biller.ok('POST', 'transactions', { ...body, idempotencyKey: uuid(), servedByStaffId: biller.staffId });
    expect(own.servedByName).toBe('Biller Only');
    expect((await sell(biller, customer, items())).servedByName).toBe('Biller Only');
  });

  it('must be an active staff member, and is part of the retried request', async () => {
    const gone = await admin.ok('POST', 'staff', profile({ status: 'terminated' }));
    const customer = await newCustomer(admin);
    const quote = await admin.ok('POST', 'billing/quote', { customerId: customer.id, items: items() });
    const body = { customerId: customer.id, items: items(), paymentMethod: 'cash', idempotencyKey: uuid(), expectedTotal: quote.total };
    expect((await admin.post('transactions', { ...body, servedByStaffId: gone.id })).status).toBe(400);
    expect((await admin.post('transactions', { ...body, servedByStaffId: uuid() })).status).toBe(404);
    const barber = await admin.ok('POST', 'staff', profile());
    await admin.ok('POST', 'transactions', { ...body, servedByStaffId: barber.id });
    expect((await admin.post('transactions', body)).status).toBe(409);
  });
});
