import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A super admin can correct what was counted at a closing. Only the counted side changes (amount counted, cash
 * taken out and left, notes and coins, note); what the drawer should have held stays as the system worked it out.
 * Every correction is kept, with the values before and after and the reason.
 */
export class CashClosingEdits1700000000005 implements MigrationInterface {
  name = 'CashClosingEdits1700000000005';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
    CREATE TABLE cash_closing_edits (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), closing_id uuid NOT NULL REFERENCES cash_closings(id),
      before jsonb NOT NULL, after jsonb NOT NULL, reason text NOT NULL,
      by_user_id uuid NOT NULL REFERENCES users(id), by_name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
    CREATE INDEX cash_closing_edits_closing_idx ON cash_closing_edits (closing_id, created_at);
    CREATE TRIGGER cash_closing_edits_no_update BEFORE UPDATE ON cash_closing_edits FOR EACH ROW EXECUTE FUNCTION forbid_change();
    CREATE TRIGGER cash_closing_edits_no_delete BEFORE DELETE ON cash_closing_edits FOR EACH ROW EXECUTE FUNCTION forbid_change();
    CREATE TRIGGER cash_closing_edits_no_truncate BEFORE TRUNCATE ON cash_closing_edits FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

    -- A correction is allowed only for the closing the application named in this database transaction
    -- (it records the edit alongside), and only on the counted side.
    CREATE OR REPLACE FUNCTION guard_cash_closing_update() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      void_cols text[] := ARRAY['voided','void_reason','voided_by_name','voided_at'];
      edit_cols text[] := ARRAY['counted','difference','taken_out','kept','denominations','note'];
    BEGIN
      IF OLD.voided THEN
        RAISE EXCEPTION 'cash closings cannot be edited once voided' USING ERRCODE = '42501';
      END IF;
      IF NEW.voided THEN
        IF (to_jsonb(NEW) - void_cols) IS DISTINCT FROM (to_jsonb(OLD) - void_cols) THEN
          RAISE EXCEPTION 'cash closings cannot be edited while voiding' USING ERRCODE = '42501';
        END IF;
      ELSIF coalesce(current_setting('salon.cash_closing_edit', true), '') <> OLD.id::text
         OR (to_jsonb(NEW) - edit_cols) IS DISTINCT FROM (to_jsonb(OLD) - edit_cols) THEN
        RAISE EXCEPTION 'cash closings cannot be edited, except a recorded correction of the count' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END $$;
    `);
  }

  async down(): Promise<void> {
    throw new Error('Restore from a backup instead.');
  }
}
