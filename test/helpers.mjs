// Each test file gets its own empty PostgreSQL database and a running copy of the API.
// Needs a server: TEST_DATABASE_URL, default postgres://postgres@localhost:5433/postgres
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pg = require('pg');
const argon2 = require('argon2');

export const uuid = randomUUID;
/** A unique, correctly shaped Pakistani CNIC. */
let cnicSeq = 0;
export const cnic = () => `35202-${String(1000000 + (cnicSeq++ * 7919 + Number.parseInt(randomBytes(2).toString('hex'), 16)) % 9000000).padStart(7, '0')}-${cnicSeq % 10}`;
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5433/postgres';
export const ADMIN = { email: 'admin@test.local', password: 'Admin@12345' };

export async function startApp(env = {}) {
  const name = `salon_test_${randomBytes(6).toString('hex')}`;
  const server = new pg.Client({ connectionString: ADMIN_URL });
  await server.connect();
  await server.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  Object.assign(process.env, {
    DATABASE_URL: url.href, JWT_SECRET: randomBytes(32).toString('hex'), ENABLE_DOCS: 'true',
    LOGIN_LIMIT_PER_MINUTE: '100000', REQUEST_LIMIT_PER_MINUTE: '1000000', ...env,
  });
  const { loadConfig } = require('../dist/config.js');
  const { createApp } = require('../dist/app.js');
  const app = await createApp(loadConfig(), { logger: false });
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()).replace('[::1]', '127.0.0.1');

  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  await db.query('INSERT INTO users (name, email, password_hash, is_super_admin) VALUES ($1,$2,$3,true)',
    ['Test Admin', ADMIN.email, await argon2.hash(ADMIN.password, { type: argon2.argon2id })]);

  return {
    app, base, db,
    sql: async (text, params) => (await db.query(text, params)).rows,
    client: () => new Client(base),
    async admin() {
      const client = new Client(base);
      await client.login(ADMIN.email, ADMIN.password);
      return client;
    },
    /** A staff member with a login and exactly these permissions. */
    async staff(admin, permissions = [], extra = {}) {
      const email = `s${randomBytes(5).toString('hex')}@test.local`;
      const profile = await admin.ok('POST', 'staff', {
        name: extra.name ?? `Staff ${email.slice(1, 6)}`, phone: '55550000', email, designation: 'Barber', cnic: cnic(),
        joiningDate: extra.joiningDate ?? '2026-01-01', grants: permissions, ...extra,
      });
      const saved = await admin.ok('POST', `staff/${profile.id}/access`, { enabled: true, password: 'Staff@12345' });
      const client = new Client(base);
      await client.login(email, 'Staff@12345');
      return Object.assign(client, { staffId: saved.id, userId: saved.userId, email });
    },
    async close() {
      await app.close();
      await db.end();
      await server.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await server.end();
    },
  };
}

export class Client {
  constructor(base) {
    this.base = base;
    this.jar = new Map();
  }

  async send(method, path, { body, raw, headers = {}, csrf = true, prefix = '/api/v1/' } = {}) {
    const cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(`${this.base}${prefix}${path}`, {
      method,
      headers: {
        ...(csrf ? { 'x-requested-with': 'salon' } : {}), ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(this.branch ? { 'x-branch-id': this.branch } : {}), ...headers,
      },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const setCookies = res.headers.getSetCookie();
    for (const line of setCookies) {
      const [pair] = line.split(';');
      const [key, ...value] = pair.split('=');
      if (value.join('=') === '') this.jar.delete(key);
      else this.jar.set(key, value.join('='));
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* plain text */ }
    return { status: res.status, json, text, headers: res.headers, setCookies, data: json?.data, error: json?.error?.message };
  }

  /** Call and expect success; returns the data. */
  async ok(method, path, body) {
    const res = await this.send(method, path, { body });
    if (res.status >= 300) throw new Error(`${method} ${path} → ${res.status} ${res.error ?? res.text}`);
    return res.data;
  }

  get(path) { return this.send('GET', path); }
  post(path, body) { return this.send('POST', path, { body }); }
  patch(path, body) { return this.send('PATCH', path, { body }); }
  put(path, body) { return this.send('PUT', path, { body }); }
  del(path) { return this.send('DELETE', path); }

  async login(email, password) {
    const res = await this.post('auth/login', { email, password });
    if (res.status !== 200) throw new Error(`login failed: ${res.status} ${res.error}`);
    return res.data.user;
  }
}

export const localDate = (offsetDays = 0, timeZone = 'Asia/Kuwait') =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(Date.now() + offsetDays * 86_400_000));

/** A customer, two services and a 10% deal matching the worked example in the specification. */
export async function seedCatalog(admin) {
  const haircut = await admin.ok('POST', 'services', { name: 'Haircut', price: 4000 });
  const facial = await admin.ok('POST', 'services', { name: 'Facial', price: 6000 });
  const deal = await admin.ok('POST', 'deals', {
    name: 'Grooming package', discountType: 'percent', discountValue: 1000,
    items: [{ serviceId: haircut.id, quantity: 1 }, { serviceId: facial.id, quantity: 1 }],
  });
  return { haircut, facial, deal };
}

let phone = 50000000;
export const newCustomer = (admin, name = 'Customer') => admin.ok('POST', 'customers', { name, phone: String(phone++) });

/** Price a bill, then save it, the way the billing screen does. */
export async function sell(client, customer, items, extra = {}) {
  const quote = await client.ok('POST', 'billing/quote', { customerId: customer.id, items, manualDiscount: extra.manualDiscount ?? null });
  return client.ok('POST', 'transactions', {
    customerId: customer.id, items, paymentMethod: 'cash', idempotencyKey: uuid(), expectedTotal: quote.total, ...extra,
  });
}
