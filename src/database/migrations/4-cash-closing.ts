import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Day-end cash closing: the counter counts the drawer, the system works out what it should hold, and the
 * difference is kept on record. Closings cannot be edited or deleted; the latest one can be voided and redone.
 */
export class CashClosing1700000000004 implements MigrationInterface {
  name = 'CashClosing1700000000004';

  async up(q: QueryRunner): Promise<void> {
    // Expenses paid out of the drawer reduce the cash it should hold. Older expenses are left out.
    await q.query('ALTER TABLE expenses ADD COLUMN paid_from_drawer boolean NOT NULL DEFAULT false');
    await q.query('CREATE INDEX expenses_created_idx ON expenses (created_at)');

    // When a sale was cancelled, so its cash leaves the drawer in the period it was handed back.
    await q.query('ALTER TABLE transactions ADD COLUMN cancelled_at timestamptz');
    await q.query(`
    CREATE OR REPLACE FUNCTION guard_transaction_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (to_jsonb(NEW) - ARRAY['status','refunded','cancel_reason','cancelled_at']) IS DISTINCT FROM
         (to_jsonb(OLD) - ARRAY['status','refunded','cancel_reason','cancelled_at']) THEN
        RAISE EXCEPTION 'completed transactions cannot be edited' USING ERRCODE = '42501';
      END IF;
      IF OLD.cancelled_at IS NOT NULL AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at THEN
        RAISE EXCEPTION 'the cancellation time cannot be changed' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END $$`);
    await q.query(`UPDATE transactions t SET cancelled_at = coalesce(
        (SELECT min(a.created_at) FROM audit_logs a WHERE a.module = 'transactions' AND a.action = 'cancel' AND a.record_id = t.id::text),
        t.created_at)
      WHERE t.status = 'cancelled'`);
    await q.query("CREATE INDEX transactions_cancelled_idx ON transactions (cancelled_at) WHERE cancelled_at IS NOT NULL");

    await q.query(`
    CREATE TABLE cash_closings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      previous_id uuid REFERENCES cash_closings(id),
      period_from timestamptz NOT NULL, closed_at timestamptz NOT NULL DEFAULT now(),
      opening_float bigint NOT NULL CHECK (opening_float >= 0),
      cash_sales bigint NOT NULL, cash_refunds bigint NOT NULL, cash_cancelled bigint NOT NULL, cash_expenses bigint NOT NULL,
      expected bigint NOT NULL, counted bigint NOT NULL CHECK (counted >= 0), difference bigint NOT NULL,
      taken_out bigint NOT NULL CHECK (taken_out >= 0 AND taken_out <= counted), kept bigint NOT NULL,
      other_methods jsonb NOT NULL, sales_count int NOT NULL, denominations jsonb NOT NULL DEFAULT '{}',
      note text NOT NULL DEFAULT '', closed_by uuid NOT NULL REFERENCES users(id), closed_by_name text NOT NULL,
      voided boolean NOT NULL DEFAULT false, void_reason text NOT NULL DEFAULT '', voided_by_name text NOT NULL DEFAULT '',
      voided_at timestamptz,
      CHECK (expected = opening_float + cash_sales - cash_refunds - cash_cancelled - cash_expenses),
      CHECK (difference = counted - expected), CHECK (kept = counted - taken_out));
    CREATE INDEX cash_closings_closed_idx ON cash_closings (closed_at DESC);
    -- Only one live closing can follow another, so two people closing at once cannot both succeed.
    CREATE UNIQUE INDEX cash_closings_chain_idx ON cash_closings (coalesce(previous_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE NOT voided;

    CREATE FUNCTION guard_cash_closing_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.voided OR NOT NEW.voided OR
         (to_jsonb(NEW) - ARRAY['voided','void_reason','voided_by_name','voided_at']) IS DISTINCT FROM
         (to_jsonb(OLD) - ARRAY['voided','void_reason','voided_by_name','voided_at']) THEN
        RAISE EXCEPTION 'cash closings cannot be edited, only voided once' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER cash_closings_guard BEFORE UPDATE ON cash_closings FOR EACH ROW EXECUTE FUNCTION guard_cash_closing_update();
    CREATE TRIGGER cash_closings_no_delete BEFORE DELETE ON cash_closings FOR EACH ROW EXECUTE FUNCTION forbid_change();
    CREATE TRIGGER cash_closings_no_truncate BEFORE TRUNCATE ON cash_closings FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
    `);

    // The permission list is refreshed after migrations; the rows must exist now for the grants below.
    await q.query(`INSERT INTO permissions (key, module, label) VALUES
      ('cash.close', 'Cash drawer', 'Count and close the cash drawer'),
      ('cash.view', 'Cash drawer', 'See expected cash, closings and shortages'),
      ('cash.void', 'Cash drawer', 'Void the latest cash closing so it can be counted again')
      ON CONFLICT (key) DO NOTHING`);
    // Whoever approves refunds (managers) gets all of it; the billing counter can count and close, without seeing
    // what the drawer should hold.
    await q.query(`INSERT INTO role_permissions (role_id, permission_key)
      SELECT DISTINCT role_id, p FROM role_permissions, unnest(ARRAY['cash.close','cash.view','cash.void']) p WHERE permission_key = 'transactions.refund'
      UNION SELECT DISTINCT role_id, 'cash.close' FROM role_permissions WHERE permission_key = 'transactions.view'
      ON CONFLICT DO NOTHING`);
  }

  async down(): Promise<void> {
    throw new Error('Restore from a backup instead.');
  }
}
