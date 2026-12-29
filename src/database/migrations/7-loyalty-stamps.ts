import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Loyalty stamp card. Customers collect one stamp per qualifying visit; with enough stamps one reward service is
 * free. Every stamp added or used is kept in a history that cannot be edited; the customer row holds the balance.
 */
export class LoyaltyStamps1700000000007 implements MigrationInterface {
  name = 'LoyaltyStamps1700000000007';

  async up(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE customers ADD COLUMN loyalty_stamps int NOT NULL DEFAULT 0 CHECK (loyalty_stamps >= 0)');

    // The reward is a discount of its own, on the line of the service given free.
    await q.query('ALTER TABLE transaction_items ADD COLUMN loyalty_discount bigint NOT NULL DEFAULT 0 CHECK (loyalty_discount >= 0)');
    await q.query(`ALTER TABLE transactions
      ADD COLUMN loyalty_discount bigint NOT NULL DEFAULT 0 CHECK (loyalty_discount >= 0),
      ADD COLUMN loyalty_reward_name text,
      ADD COLUMN loyalty_stamps_after int, ADD COLUMN loyalty_required int,
      ADD COLUMN loyalty_earned boolean NOT NULL DEFAULT false, ADD COLUMN loyalty_used int NOT NULL DEFAULT 0`);

    // The total now also takes off the loyalty reward.
    const [{ conname: totalCheck }] = await q.query(`SELECT conname FROM pg_constraint
      WHERE conrelid = 'transactions'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%tax_inclusive%'`);
    await q.query(`ALTER TABLE transactions DROP CONSTRAINT "${totalCheck}"`);
    await q.query(`ALTER TABLE transactions ADD CONSTRAINT transactions_total_formula CHECK
      (total = subtotal - deal_discount - loyalty_discount - customer_discount - manual_discount + CASE WHEN tax_inclusive THEN 0 ELSE tax END)`);

    const [{ conname: kindCheck }] = await q.query(`SELECT conname FROM pg_constraint
      WHERE conrelid = 'transaction_discounts'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%kind%'`);
    await q.query(`ALTER TABLE transaction_discounts DROP CONSTRAINT "${kindCheck}"`);
    await q.query(`ALTER TABLE transaction_discounts ADD CONSTRAINT transaction_discounts_kinds
      CHECK (kind IN ('deal','customer','manual','loyalty'))`);

    await q.query(`
    CREATE TABLE loyalty_stamps (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES customers(id),
      transaction_id uuid REFERENCES transactions(id), change int NOT NULL CHECK (change <> 0),
      kind text NOT NULL CHECK (kind IN ('earn','redeem','reverse','adjust')), reason text NOT NULL DEFAULT '',
      by_user_id uuid REFERENCES users(id), by_name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
    CREATE INDEX loyalty_stamps_customer_idx ON loyalty_stamps (customer_id, created_at DESC);
    CREATE INDEX loyalty_stamps_tx_idx ON loyalty_stamps (transaction_id) WHERE transaction_id IS NOT NULL;
    CREATE TRIGGER loyalty_stamps_no_update BEFORE UPDATE ON loyalty_stamps FOR EACH ROW EXECUTE FUNCTION forbid_change();
    CREATE TRIGGER loyalty_stamps_no_delete BEFORE DELETE ON loyalty_stamps FOR EACH ROW EXECUTE FUNCTION forbid_change();
    CREATE TRIGGER loyalty_stamps_no_truncate BEFORE TRUNCATE ON loyalty_stamps FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
    `);

    // The permission list is refreshed after migrations; the rows must exist now for the grants below.
    await q.query(`INSERT INTO permissions (key, module, label) VALUES
      ('loyalty.manage', 'Services and deals', 'Set up the loyalty stamp card'),
      ('loyalty.adjust', 'Services and deals', 'Add or remove a customer''s stamps by hand')
      ON CONFLICT (key) DO NOTHING`);
    await q.query(`INSERT INTO role_permissions (role_id, permission_key)
      SELECT DISTINCT role_id, p FROM role_permissions, unnest(ARRAY['loyalty.manage','loyalty.adjust']) p WHERE permission_key = 'discounts.manage'
      ON CONFLICT DO NOTHING`);
  }

  async down(): Promise<void> {
    throw new Error('Restore from a backup instead.');
  }
}
