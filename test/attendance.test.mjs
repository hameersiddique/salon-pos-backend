import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cnic, localDate, startApp, uuid } from './helpers.mjs';

const require = createRequire(import.meta.url);
let t, admin, ahmed, sim;
beforeAll(async () => {
  t = await startApp({ ZKTECO_ENABLED: 'true' });
  admin = await t.admin();
  ahmed = await person('Ahmed');
  sim = await admin.ok('POST', 'devices', { name: 'Test simulator', type: 'simulator', serialNumber: 'SIM-1' });
});
afterAll(() => t?.close());

const person = (name, extra = {}) => admin.ok('POST', 'staff', { name, phone: '555', email: `${uuid().slice(0, 8)}@test.local`, designation: 'Barber', joiningDate: '2026-01-01', cnic: cnic(), ...extra });
const scan = (staffId) => admin.ok('POST', 'attendance/simulate', { staffId, deviceId: sim.id });
const records = (staffId) => t.sql('SELECT * FROM attendance WHERE staff_id = $1 ORDER BY check_in', [staffId]);
const stamp = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const push = (key, events) => t.client().send('POST', 'biometric/events', { body: { events }, headers: { 'x-device-key': key }, csrf: false });
/** A recent past working day (the salon is closed on Fridays by default). */
const workday = (nth) => {
  let found = 0;
  for (let back = 1; ; back += 1) {
    const day = localDate(-back);
    if (new Date(`${day}T00:00:00Z`).getUTCDay() !== 5 && (found += 1) === nth) return day;
  }
};

describe('check-in and check-out', () => {
  beforeEach(() => admin.ok('PATCH', 'settings', { duplicateScanMinutes: 2, allowMultipleShifts: true }));

  it('decides what each scan means and ignores repeats', async () => {
    expect((await scan(ahmed.id)).outcome).toBe('check_in');
    expect(await scan(ahmed.id)).toMatchObject({ outcome: 'ignored', reason: 'Duplicate scan' });
    await admin.ok('PATCH', 'settings', { duplicateScanMinutes: 0 });
    expect((await scan(ahmed.id)).outcome).toBe('check_out');
    expect((await scan(ahmed.id)).outcome).toBe('check_in');
    expect((await scan(ahmed.id)).outcome).toBe('check_out');
    await admin.ok('PATCH', 'settings', { allowMultipleShifts: false });
    expect((await scan(ahmed.id)).outcome).toBe('ignored');
    expect(await records(ahmed.id)).toHaveLength(2);
    const notes = await admin.ok('GET', 'notifications');
    expect(notes.items.map((n) => n.title)).toContain('Check-in: Ahmed');
  });

  it('records one check-in when many scans arrive at once', async () => {
    const omar = await person('Omar');
    const results = await Promise.all(Array.from({ length: 10 }, () => scan(omar.id)));
    expect(results.filter((r) => r.outcome === 'check_in')).toHaveLength(1);
    expect(await records(omar.id)).toHaveLength(1);
  });

  it('refuses inactive staff and scans on non-simulator devices', async () => {
    const gone = await person('Gone');
    await admin.ok('PATCH', `staff/${gone.id}`, { status: 'terminated' });
    expect((await scan(gone.id)).outcome).toBe('ignored');
    const real = await admin.ok('POST', 'devices', { name: 'Real', type: 'generic', serialNumber: 'REAL-0' });
    expect((await admin.post('attendance/simulate', { staffId: ahmed.id, deviceId: real.id })).status).toBe(400);
  });

  it('lets permitted staff check themselves in and out', async () => {
    const me = await t.staff(admin, ['attendance.self'], { name: 'Self Service' });
    expect((await me.ok('POST', 'attendance/self')).outcome).toBe('check_in');
    expect((await me.ok('GET', 'attendance/me')).open).toBe(true);
    expect((await me.post('attendance/self')).status).toBe(409);
    await admin.ok('PATCH', 'settings', { duplicateScanMinutes: 0 });
    expect((await me.ok('POST', 'attendance/self')).outcome).toBe('check_out');
    expect((await me.ok('GET', 'attendance/me')).records).toHaveLength(1);
    expect((await me.get('attendance')).status).toBe(403);
  });
});

describe('manual attendance', () => {
  let sara;
  beforeAll(async () => { sara = await person('Sara'); });
  const entry = (patch) => ({ staffId: sara.id, date: workday(2), checkIn: '11:00', checkOut: '21:00', reason: 'Device was off', ...patch });

  it('records reason and author, flags lateness and writes an audit trail', async () => {
    const saved = await admin.ok('POST', 'attendance/manual', entry({ remarks: 'ok' }));
    expect(saved).toMatchObject({ source: 'manual', outSource: 'manual', createdByName: 'Test Admin', reason: 'Device was off', date: workday(2) });
    expect(saved.checkIn).toBe(`${workday(2)}T08:00:00.000Z`);
    const data = await admin.ok('GET', `attendance?from=${workday(2)}&to=${workday(2)}&staffId=${sara.id}`);
    expect(data.days[0]).toMatchObject({ lateMinutes: 60, earlyMinutes: 60, minutes: 600 });
    await admin.ok('PATCH', `attendance/${saved.id}`, { date: workday(2), checkIn: '10:00', checkOut: '22:00', reason: 'Corrected' });
    const [log] = await t.sql("SELECT before, after FROM audit_logs WHERE action = 'manual_update' AND record_id = $1", [saved.id]);
    expect(log.before.checkIn).not.toBe(log.after.checkIn);
  });

  it('refuses overlaps, the future, impossible lengths and missing reasons', async () => {
    expect((await admin.post('attendance/manual', entry({ checkIn: '12:00', checkOut: '13:00' }))).status).toBe(409);
    expect((await admin.post('attendance/manual', entry({ date: localDate(2) }))).status).toBe(400);
    expect((await admin.post('attendance/manual', entry({ date: workday(4), checkIn: '01:00', checkOut: '23:00' }))).status).toBe(400);
    expect((await admin.post('attendance/manual', entry({ date: workday(4), reason: '  ' }))).status).toBe(400);
    expect((await admin.post('attendance/manual', entry({ date: workday(4), checkIn: '' }))).status).toBe(400);
  });

  it('treats an earlier check-out time as the next day, and reports missing check-outs', async () => {
    const night = await admin.ok('POST', 'attendance/manual', entry({ date: workday(5), checkIn: '20:00', checkOut: '02:00' }));
    expect(Date.parse(night.checkOut) - Date.parse(night.checkIn)).toBe(6 * 3_600_000);
    await admin.ok('POST', 'attendance/manual', entry({ date: workday(7), checkOut: '' }));
    const report = await admin.ok('GET', `reports/attendance_missing?from=${workday(7)}&to=${workday(1)}&staffId=${sara.id}`);
    expect(report.rows.map((r) => r.date)).toEqual([workday(7)]);
  });
});

describe('device events API', () => {
  let device, huda;
  beforeAll(async () => {
    device = await admin.ok('POST', 'devices', { name: 'Front door', type: 'generic', serialNumber: 'BR-1' });
    huda = await person('Huda');
    await admin.ok('POST', `devices/${device.id}/mappings`, { staffId: huda.id, deviceUserId: '12' });
    await admin.ok('PATCH', 'settings', { duplicateScanMinutes: 2, allowMultipleShifts: true });
  });

  it('requires the device key', async () => {
    const event = [{ deviceUserId: '12', timestamp: stamp(1000) }];
    expect((await push('', event)).status).toBe(401);
    expect((await push('sk_wrong', event)).status).toBe(401);
  });

  it('records check-in and check-out once, however often the events are resent', async () => {
    const events = [{ deviceUserId: '12', timestamp: stamp(3_600_000) }, { deviceUserId: '12', timestamp: stamp(60_000) }];
    const first = await push(device.apiKey, [...events].reverse());
    expect(first.data.results.map((r) => r.outcome)).toEqual(['check_in', 'check_out']);
    const again = await push(device.apiKey, events);
    expect(again.data.results.map((r) => r.outcome)).toEqual(['duplicate', 'duplicate']);
    expect(await records(huda.id)).toHaveLength(1);
  });

  it('flags unknown users, very old and future times, and rejects times without a zone', async () => {
    const res = await push(device.apiKey, [
      { deviceUserId: '99', timestamp: stamp(5000) }, { deviceUserId: '12', timestamp: stamp(30 * 86_400_000) },
      { deviceUserId: '12', timestamp: stamp(-3_600_000) },
    ]);
    expect(res.data.results.map((r) => r.outcome).sort()).toEqual(['in_future', 'too_old', 'unknown_user']);
    expect((await push(device.apiKey, [{ deviceUserId: '12', timestamp: '2026-01-01T09:00:00' }])).status).toBe(400);
    const notes = await admin.ok('GET', 'notifications');
    expect(notes.items.map((n) => n.title)).toContain('Unrecognised fingerprint user');
  });

  it('reports a silent device once, and when it returns', async () => {
    const service = t.app.get(require('../dist/modules/biometric.js').BiometricService);
    await t.sql("UPDATE biometric_devices SET last_seen_at = now() - interval '10 minutes' WHERE id = $1", [device.id]);
    await service.checkOffline();
    await service.checkOffline();
    const count = async (title) => (await t.sql('SELECT count(*)::int AS n FROM notifications WHERE title = $1 AND body = $2', [title, 'Front door']))[0].n;
    expect(await count('Fingerprint device disconnected')).toBe(1);
    expect((await t.client().send('POST', 'biometric/heartbeat', { headers: { 'x-device-key': device.apiKey }, csrf: false })).status).toBe(200);
    expect(await count('Fingerprint device reconnected')).toBe(1);
  });

  it('stops accepting a replaced key or a disabled device, and never exposes keys', async () => {
    const { apiKey } = await admin.ok('POST', `devices/${device.id}/rotate-key`);
    const event = [{ deviceUserId: '12', timestamp: stamp(100) }];
    expect((await push(device.apiKey, event)).status).toBe(401);
    expect((await push(apiKey, event)).status).toBe(200);
    await admin.ok('PATCH', `devices/${device.id}`, { active: false });
    expect((await push(apiKey, event)).status).toBe(401);
    expect(JSON.stringify(await admin.ok('GET', 'devices'))).not.toMatch(/sk_|apiKey|hash/i);
    expect(JSON.stringify(await admin.ok('GET', 'audit?pageSize=100'))).not.toContain(apiKey);
  });
});

describe('ZKTeco push protocol', () => {
  let device, noor;
  const iclock = (method, path, body, type = 'application/x-www-form-urlencoded') =>
    t.client().send(method, path, { prefix: '/iclock/', raw: body, headers: body ? { 'content-type': type } : {}, csrf: false });
  const local = (msAgo) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kuwait', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(Date.now() - msAgo));
  beforeAll(async () => {
    device = await admin.ok('POST', 'devices', { name: 'ZK', type: 'zkteco', serialNumber: 'CKJ123' });
    noor = await person('Noor');
  });

  it('answers the handshake only for registered serial numbers', async () => {
    const hello = await iclock('GET', 'cdata?SN=CKJ123&options=all');
    expect(hello.status).toBe(200);
    expect(hello.text).toMatch(/^GET OPTION FROM: CKJ123\n/);
    expect(hello.text).toContain('TimeZone=3');
    expect((await iclock('GET', 'cdata?SN=STRANGER')).status).toBe(403);
    expect((await iclock('GET', 'getrequest')).status).toBe(403);
    const notes = await admin.ok('GET', 'notifications');
    expect(notes.items.map((n) => n.title)).toContain('Unregistered device tried to connect');
  });

  it('sends staff names to the device and notes failures', async () => {
    expect((await admin.post(`devices/${device.id}/mappings`, { staffId: noor.id, deviceUserId: 'A1' })).status).toBe(400);
    await admin.ok('POST', `devices/${device.id}/mappings`, { staffId: noor.id, deviceUserId: '7' });
    const command = await iclock('GET', 'getrequest?SN=CKJ123');
    expect(command.text).toMatch(/^C:\d+:DATA UPDATE USERINFO PIN=7\tName=Noor\tPri=0\n$/);
    expect((await iclock('GET', 'getrequest.aspx?SN=CKJ123')).text).toBe('OK');
    const id = command.text.split(':')[1];
    expect((await iclock('POST', 'devicecmd?SN=CKJ123', `ID=${id}&Return=-1002&CMD=DATA`)).text).toBe('OK');
    const notes = await admin.ok('GET', 'notifications');
    expect(notes.items.map((n) => n.title)).toContain('Staff sync to fingerprint device failed');
    expect((await admin.ok('POST', `devices/${device.id}/sync`)).queued).toBe(1);
  });

  it('turns attendance lines in salon time into attendance, once', async () => {
    const at = local(5 * 60_000);
    const body = `7\t${at}\t0\t1\t0\t0\ngarbage line\n`;
    expect((await iclock('POST', 'cdata?SN=CKJ123&table=ATTLOG&Stamp=1', body, 'text/plain')).text).toBe('OK: 1');
    await iclock('POST', 'cdata?SN=CKJ123&table=ATTLOG&Stamp=1', body);
    const rows = await records(noor.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].check_in.toISOString()).toBe(new Date(`${at.replace(' ', 'T')}+03:00`).toISOString());
  });

  it('discards anything else the device sends, such as templates', async () => {
    const res = await iclock('POST', 'cdata?SN=CKJ123&table=OPERLOG', 'FP PIN=7\tFID=0\tTMP=SECRETTEMPLATE');
    expect(res.text).toBe('OK');
    const dump = await t.sql("SELECT (SELECT count(*) FROM audit_logs WHERE after::text LIKE '%SECRETTEMPLATE%') AS a, (SELECT count(*) FROM device_commands WHERE command LIKE '%SECRET%') AS c");
    expect(dump[0]).toEqual({ a: '0', c: '0' });
  });

  it('can be limited to the salon address, or switched off', async () => {
    const config = t.app.get(require('../dist/config.js').CONFIG);
    config.zktecoAllowedIps = ['203.0.113.9'];
    expect((await iclock('GET', 'cdata?SN=CKJ123')).status).toBe(403);
    config.zktecoAllowedIps = [];
    config.zktecoEnabled = false;
    expect((await iclock('GET', 'cdata?SN=CKJ123')).status).toBe(404);
    config.zktecoEnabled = true;
  });
});
