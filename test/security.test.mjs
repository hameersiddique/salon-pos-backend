import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, startApp, uuid } from './helpers.mjs';

let t, admin;
beforeAll(async () => { t = await startApp(); admin = await t.admin(); });
afterAll(() => t?.close());

const PUBLIC = new Set(['post /api/v1/auth/login', 'post /api/v1/auth/refresh', 'post /api/v1/auth/logout',
  'post /api/v1/biometric/events', 'post /api/v1/biometric/heartbeat', 'get /api/v1/health',
  // What the salon's public website shows; test/public.test.mjs checks that it holds nothing internal.
  'get /api/v1/public/salon']);
const SIGNED_IN = new Set(['get /api/v1/auth/me', 'get /api/v1/branches', 'post /api/v1/auth/change-password', 'get /api/v1/settings',
  'get /api/v1/notifications', 'post /api/v1/notifications/read', 'get /api/v1/notifications/stream']);

async function routes() {
  const doc = await (await fetch(`${t.base}/api/docs-json`)).json();
  return Object.entries(doc.paths).flatMap(([path, methods]) => Object.keys(methods).map((method) => ({
    method, path, key: `${method} ${path}`,
    url: path.replace('{type}', 'transactions').replace(/\{\w+\}/g, uuid()).replace('/api/v1/', ''),
  })));
}

describe('every endpoint', () => {
  it('refuses visitors who are not signed in', async () => {
    const all = await routes();
    expect(all.length).toBeGreaterThan(65);
    const open = [];
    for (const r of all.filter((x) => !PUBLIC.has(x.key))) {
      const res = await t.client().send(r.method.toUpperCase(), r.url);
      if (res.status !== 401) open.push(`${r.key} → ${res.status}`);
    }
    expect(open).toEqual([]);
  });

  it('refuses a signed-in person who has no permissions', async () => {
    const nobody = await t.staff(admin, []);
    const open = [];
    for (const r of (await routes()).filter((x) => !PUBLIC.has(x.key) && !SIGNED_IN.has(x.key))) {
      const res = await nobody.send(r.method.toUpperCase(), r.url);
      if (res.status !== 403) open.push(`${r.key} → ${res.status}`);
    }
    expect(open).toEqual([]);
  });

  it('requires the anti-forgery header on changes made with cookies', async () => {
    const res = await admin.send('POST', 'services', { body: { name: 'X', price: 1 }, csrf: false });
    expect(res.status).toBe(403);
  });
});

describe('signing in', () => {
  it('sets protected cookies and never returns a password hash', async () => {
    const res = await t.client().post('auth/login', ADMIN);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.data)).not.toMatch(/argon|password/i);
    const refresh = res.setCookies.find((c) => c.startsWith('sms_refresh='));
    expect(refresh).toMatch(/HttpOnly/);
    expect(refresh).toMatch(/SameSite=Lax/);
    expect(refresh).toMatch(/Path=\/api\/v1\/auth/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('gives the same answer for an unknown email and a wrong password', async () => {
    const a = await t.client().post('auth/login', { email: 'nobody@test.local', password: 'Whatever123' });
    const b = await t.client().post('auth/login', { email: ADMIN.email, password: 'Whatever123' });
    expect([a.status, b.status]).toEqual([401, 401]);
    expect(a.error).toBe(b.error);
    await t.sql('UPDATE users SET failed_attempts = 0');
  });

  it('locks an account after five wrong passwords, even when guessed in parallel', async () => {
    const victim = await t.staff(admin, []);
    await Promise.all(Array.from({ length: 8 }, () => t.client().post('auth/login', { email: victim.email, password: 'Wrong12345' })));
    const [row] = await t.sql('SELECT locked_until > now() AS locked FROM users WHERE id = $1', [victim.userId]);
    expect(row.locked).toBe(true);
    const res = await t.client().post('auth/login', { email: victim.email, password: 'Staff@12345' });
    expect(res.status).toBe(401);
    const notes = await admin.ok('GET', 'notifications');
    expect(notes.items.some((n) => n.type === 'security')).toBe(true);
  });

  it('rotates refresh tokens and ends the session when an old one is replayed', async () => {
    const c = await t.admin();
    const first = c.jar.get('sms_refresh');
    expect((await c.post('auth/refresh')).status).toBe(200);
    const second = c.jar.get('sms_refresh');
    expect(second).not.toBe(first);
    await t.sql("UPDATE sessions SET revoked_at = now() - interval '1 minute' WHERE revoked_reason = 'rotated'");
    const thief = t.client();
    thief.jar.set('sms_refresh', first);
    expect((await thief.post('auth/refresh')).status).toBe(401);
    expect((await c.get('auth/me')).status).toBe(401);
    expect((await c.post('auth/refresh')).status).toBe(401);
  });

  it('cannot revive a signed-out session with a just-rotated token', async () => {
    const c = await t.admin();
    const old = c.jar.get('sms_refresh');
    await c.post('auth/refresh');
    const access = c.jar.get('sms_access');
    await c.post('auth/logout');
    const replay = t.client();
    replay.jar.set('sms_refresh', old);
    expect((await replay.post('auth/refresh')).status).toBe(401);
    const stale = t.client();
    stale.jar.set('sms_access', access);
    expect((await stale.get('auth/me')).status).toBe(401);
  });

  it('enforces the password policy and signs out other devices on change', async () => {
    const person = await t.staff(admin, []);
    const other = t.client();
    await other.login(person.email, 'Staff@12345');
    expect((await person.post('auth/change-password', { currentPassword: 'Staff@12345', newPassword: 'alllowercase1' })).status).toBe(400);
    expect((await person.post('auth/change-password', { currentPassword: 'nope', newPassword: 'Better@Pass99' })).status).toBe(400);
    expect((await person.post('auth/change-password', { currentPassword: 'Staff@12345', newPassword: 'Better@Pass99' })).status).toBe(200);
    expect((await person.get('auth/me')).status).toBe(200);
    expect((await other.get('auth/me')).status).toBe(401);
  });

  it('rejects a forged or unsigned token', async () => {
    const c = t.client();
    const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    c.jar.set('sms_access', `${part({ alg: 'none' })}.${part({ sub: uuid(), fam: uuid() })}.`);
    expect((await c.get('auth/me')).status).toBe(401);
  });
});

describe('permission changes', () => {
  it('apply to the very next request, and disabling access signs the person out', async () => {
    const person = await t.staff(admin, []);
    expect((await person.get('customers')).status).toBe(403);
    await admin.ok('PATCH', `staff/${person.staffId}`, { grants: ['customers.view'] });
    expect((await person.get('customers')).status).toBe(200);
    await admin.ok('PATCH', `staff/${person.staffId}`, { denies: ['customers.view'], grants: [] });
    expect((await person.get('customers')).status).toBe(403);
    await admin.ok('PATCH', `staff/${person.staffId}`, { status: 'suspended' });
    expect((await person.get('auth/me')).status).toBe(401);
    expect((await t.client().post('auth/login', { email: person.email, password: 'Staff@12345' })).status).toBe(401);
  });

  it('come from roles, with individual overrides on top', async () => {
    const role = await admin.ok('POST', 'roles', { name: 'Stock keeper', permissions: ['inventory.view', 'inventory.manage'] });
    const person = await t.staff(admin, [], { roleIds: [role.id], denies: ['inventory.manage'] });
    expect((await person.get('products')).status).toBe(200);
    expect((await person.post('products', { name: 'Gel' })).status).toBe(403);
    expect((await admin.del(`roles/${role.id}`)).status).toBe(409);
  });

  it('cannot be used to gain more power', async () => {
    const hr = await t.staff(admin, ['staff.view', 'staff.create', 'staff.update', 'roles.manage']);
    const boss = await t.staff(admin, ['transactions.refund', 'settings.manage']);
    expect((await hr.post('roles', { name: 'Sneaky', permissions: ['settings.manage'] })).status).toBe(403);
    expect((await hr.patch(`staff/${hr.staffId}`, { grants: ['settings.manage'] })).status).toBe(403);
    expect((await hr.post(`staff/${hr.staffId}/access`, { enabled: true, password: 'Another@123' })).status).toBe(403);
    expect((await hr.post(`staff/${boss.staffId}/access`, { enabled: true, password: 'Taken@Over1' })).status).toBe(403);
    expect((await hr.patch(`staff/${boss.staffId}`, { email: 'mine@test.local' })).status).toBe(403);
    expect((await hr.post(`staff/${boss.staffId}/revoke-sessions`)).status).toBe(403);
    const weak = await hr.post('staff', { name: 'New', phone: '555', email: 'new@test.local', designation: 'x', joiningDate: '2026-01-01', cnic: '35202-7654321-9', grants: ['settings.manage'] });
    expect(weak.status).toBe(403);
  });

  it('hides salaries from people who only view staff', async () => {
    await t.staff(admin, [], { salary: 250000, name: 'Paid Person' });
    const viewer = await t.staff(admin, ['staff.view']);
    const list = (await viewer.get('staff')).data;
    expect(list.every((s) => s.salary === null)).toBe(true);
    expect((await admin.ok('GET', 'staff')).some((s) => s.salary === 250000)).toBe(true);
  });
});

describe('bad input', () => {
  it('is refused without leaking internals', async () => {
    const cases = [
      await admin.send('POST', 'services', { raw: '{"name":', headers: { 'content-type': 'application/json' } }),
      await admin.post('services', { name: 'x', price: -1 }),
      await admin.post('services', { name: 'x', price: 1.5 }),
      await admin.post('services', { name: 'x'.repeat(500), price: 1 }),
      await admin.post('customers', { name: 'x', phone: 'abc' }),
      await admin.get('transactions?from=2026-13-45'),
      await admin.get('transactions?pageSize=100000'),
      await admin.get('audit?page=-1'),
      await admin.get('customers/not-a-uuid'),
    ];
    for (const res of cases) {
      expect(res.status).toBe(400);
      expect(res.text).not.toMatch(/stack|QueryFailed|node_modules|syntax error/i);
    }
    expect((await admin.send('POST', 'services', { raw: JSON.stringify({ name: 'x'.repeat(700_000), price: 1 }), headers: { 'content-type': 'application/json' } })).status).toBe(413);
    expect((await admin.get('nothing-here')).status).toBe(404);
  });

  it('treats SQL and wildcard characters as plain text', async () => {
    await admin.ok('POST', 'customers', { name: "Robert'); DROP TABLE customers;--", phone: '66001122' });
    for (const term of ["' OR '1'='1", '%', '_', '\\', "'; DROP TABLE users;--"]) {
      const res = await admin.get(`customers?search=${encodeURIComponent(term)}`);
      expect(res.status).toBe(200);
      expect(res.data.total).toBe(0);
    }
    expect((await admin.get('customers?search=DROP')).data.total).toBe(1);
  });

  it('ignores fields a client is not allowed to set', async () => {
    const created = await admin.ok('POST', 'customers', { name: 'Mass', phone: '66001133', totalSpent: 999999, totalVisits: 50 });
    expect([created.totalSpent, created.totalVisits]).toEqual([0, 0]);
  });
});

describe('rate limiting', () => {
  it('slows down repeated sign-in attempts from one address', async () => {
    process.env.LOGIN_LIMIT_PER_MINUTE = '3';
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await t.client().post('auth/login', { email: 'who@test.local', password: 'x' })).status);
    process.env.LOGIN_LIMIT_PER_MINUTE = '100000';
    expect(statuses).toContain(429);
  });
});
