import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Choosing who served a sale became its own permission. Roles that could bill before keep that ability;
 * take it away under Staff, Roles and permissions.
 */
export class ServedByPermission1700000000003 implements MigrationInterface {
  name = 'ServedByPermission1700000000003';

  async up(q: QueryRunner): Promise<void> {
    // The permission list is refreshed after migrations; the row must exist now for the grants below.
    await q.query(`INSERT INTO permissions (key, module, label) VALUES ('transactions.served_by', 'Billing', 'Choose who served a sale')
      ON CONFLICT (key) DO NOTHING`);
    await q.query(`INSERT INTO role_permissions (role_id, permission_key)
      SELECT role_id, 'transactions.served_by' FROM role_permissions WHERE permission_key = 'transactions.create'
      ON CONFLICT DO NOTHING`);
    await q.query(`INSERT INTO user_permissions (staff_id, permission_key, effect)
      SELECT staff_id, 'transactions.served_by', 'allow' FROM user_permissions WHERE permission_key = 'transactions.create' AND effect = 'allow'
      ON CONFLICT DO NOTHING`);
  }

  async down(): Promise<void> {
    throw new Error('Restore from a backup instead.');
  }
}
