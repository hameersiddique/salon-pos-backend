import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * More than one branch. Customers, stamps, services, deals, prices, discount rules and settings stay shared.
 * Each branch has its own sales, cash drawer, expenses, stock, devices and attendance, and its own address and hours.
 * Everything recorded so far belongs to the first branch, named after the salon.
 */
export class Branches1700000000008 implements MigrationInterface {
  name = 'Branches1700000000008';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
    CREATE TABLE branches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, address text NOT NULL DEFAULT '',
      phone text NOT NULL DEFAULT '', email text NOT NULL DEFAULT '', working_days jsonb NOT NULL,
      work_start text NOT NULL, work_end text NOT NULL, map_url text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true,
      position int NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now());
    CREATE UNIQUE INDEX branches_name_idx ON branches (lower(name));
    CREATE TABLE staff_branches (
      staff_id uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE, branch_id uuid NOT NULL REFERENCES branches(id),
      PRIMARY KEY (staff_id, branch_id));
    CREATE INDEX staff_branches_branch_idx ON staff_branches (branch_id);
    `);

    const [{ data }] = await q.query('SELECT data FROM system_settings WHERE id = 1').then((r: any[]) => (r.length ? r : [{ data: {} }]));
    const [{ id: main }] = await q.query(
      `INSERT INTO branches (name, address, phone, email, working_days, work_start, work_end)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [data.salonName || 'Main branch', data.address ?? '', data.phone ?? '', data.email ?? '',
        JSON.stringify(data.workingDays ?? [0, 1, 2, 3, 4, 6]), data.workStart ?? '10:00', data.workEnd ?? '22:00']);
    await q.query('INSERT INTO staff_branches (staff_id, branch_id) SELECT id, $1 FROM staff', [main]);

    // Sales: the guard forbids edits, so it is paused while the existing bills are given the first branch.
    await q.query('ALTER TABLE transactions ADD COLUMN branch_id uuid REFERENCES branches(id)');
    await q.query('ALTER TABLE transactions DISABLE TRIGGER transactions_guard');
    await q.query('UPDATE transactions SET branch_id = $1', [main]);
    await q.query('ALTER TABLE transactions ENABLE TRIGGER transactions_guard');
    await q.query('ALTER TABLE transactions ALTER COLUMN branch_id SET NOT NULL');
    await q.query('CREATE INDEX transactions_branch_idx ON transactions (branch_id, created_at)');

    // Cash closings: one chain per branch.
    await q.query('ALTER TABLE cash_closings ADD COLUMN branch_id uuid REFERENCES branches(id)');
    await q.query('ALTER TABLE cash_closings DISABLE TRIGGER cash_closings_guard');
    await q.query('UPDATE cash_closings SET branch_id = $1', [main]);
    await q.query('ALTER TABLE cash_closings ENABLE TRIGGER cash_closings_guard');
    await q.query('ALTER TABLE cash_closings ALTER COLUMN branch_id SET NOT NULL');
    await q.query('DROP INDEX cash_closings_chain_idx');
    await q.query(`CREATE UNIQUE INDEX cash_closings_chain_idx ON cash_closings
      (branch_id, coalesce(previous_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE NOT voided`);
    await q.query('CREATE INDEX cash_closings_branch_idx ON cash_closings (branch_id, closed_at DESC)');

    for (const table of ['expenses', 'stock_movements', 'attendance', 'biometric_devices']) {
      await q.query(`ALTER TABLE ${table} ADD COLUMN branch_id uuid REFERENCES branches(id)`);
      await q.query(`UPDATE ${table} SET branch_id = $1`, [main]);
    }
    for (const table of ['expenses', 'stock_movements', 'biometric_devices']) {
      await q.query(`ALTER TABLE ${table} ALTER COLUMN branch_id SET NOT NULL`);
    }
    await q.query('CREATE INDEX expenses_branch_idx ON expenses (branch_id, date)');
    await q.query('CREATE INDEX attendance_branch_idx ON attendance (branch_id, date)');

    // Stock is counted per branch; the product list itself is shared.
    await q.query(`
    CREATE TABLE product_stock (
      product_id uuid NOT NULL REFERENCES products(id), branch_id uuid NOT NULL REFERENCES branches(id),
      stock int NOT NULL DEFAULT 0 CHECK (stock >= 0), PRIMARY KEY (product_id, branch_id))`);
    await q.query('INSERT INTO product_stock (product_id, branch_id, stock) SELECT id, $1, stock FROM products', [main]);
    await q.query('ALTER TABLE products DROP COLUMN stock');

    // Notifications about one branch go to the people who work there.
    await q.query('ALTER TABLE notifications ADD COLUMN branch_id uuid REFERENCES branches(id)');

    await q.query(`INSERT INTO permissions (key, module, label) VALUES
      ('branches.manage', 'System', 'Add and edit branches'),
      ('branches.all', 'System', 'Work in and see every branch')
      ON CONFLICT (key) DO NOTHING`);
    // Managers (who approve refunds) keep seeing everything, as they did with one branch.
    await q.query(`INSERT INTO role_permissions (role_id, permission_key)
      SELECT DISTINCT role_id, 'branches.all' FROM role_permissions WHERE permission_key = 'transactions.refund'
      UNION SELECT DISTINCT role_id, 'branches.manage' FROM role_permissions WHERE permission_key = 'settings.manage'
      ON CONFLICT DO NOTHING`);
  }

  async down(): Promise<void> {
    throw new Error('Restore from a backup instead.');
  }
}
