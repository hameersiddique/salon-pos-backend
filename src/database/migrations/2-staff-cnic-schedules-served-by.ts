import type { MigrationInterface, QueryRunner } from 'typeorm';
import { DEFAULT_SETTINGS } from '../../core/defaults';

/**
 * - Staff: CNIC number, CNIC card images, and their own working days and hours.
 * - Sales: who did the service, separately from who created the sale.
 */
export class StaffCnicSchedulesServedBy1700000000002 implements MigrationInterface {
  name = 'StaffCnicSchedulesServedBy1700000000002';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
    ALTER TABLE staff ADD COLUMN cnic text NOT NULL DEFAULT '' CHECK (cnic = '' OR cnic ~ '^[0-9]{5}-[0-9]{7}-[0-9]$');
    CREATE UNIQUE INDEX staff_cnic_uq ON staff (cnic) WHERE cnic <> '';
    ALTER TABLE staff ADD COLUMN schedule jsonb;

    CREATE TABLE staff_documents (
      staff_id uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
      kind text NOT NULL CHECK (kind IN ('cnic_front','cnic_back')), data text NOT NULL,
      uploaded_by uuid, uploaded_by_name text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (staff_id, kind));
    `);

    // A person's own shift times applied to the salon's working days, as before.
    const [row] = await q.query('SELECT data FROM system_settings WHERE id = 1');
    const settings = { ...DEFAULT_SETTINGS, ...(row?.data ?? {}) };
    const people: { id: string; shift_start: string | null; shift_end: string | null }[] =
      await q.query('SELECT id, shift_start, shift_end FROM staff WHERE shift_start IS NOT NULL OR shift_end IS NOT NULL');
    for (const p of people) {
      const schedule = settings.workingDays.map((day: number) => ({
        day, start: p.shift_start || settings.workStart, end: p.shift_end || settings.workEnd,
      }));
      await q.query('UPDATE staff SET schedule = $1 WHERE id = $2', [JSON.stringify(schedule), p.id]);
    }
    await q.query('ALTER TABLE staff DROP COLUMN shift_start, DROP COLUMN shift_end');

    await q.query(`
    ALTER TABLE transactions ADD COLUMN served_by_staff_id uuid REFERENCES staff(id),
      ADD COLUMN served_by_name text NOT NULL DEFAULT '';
    CREATE INDEX transactions_served_by_idx ON transactions (served_by_staff_id, created_at);
    `);
    // Past sales were served by whoever created them. Saved bills are otherwise never edited.
    await q.query('ALTER TABLE transactions DISABLE TRIGGER transactions_guard');
    await q.query(`
    UPDATE transactions t SET served_by_name = t.staff_name,
      served_by_staff_id = (SELECT u.staff_id FROM users u WHERE u.id = t.staff_user_id)`);
    await q.query('ALTER TABLE transactions ENABLE TRIGGER transactions_guard');
  }

  async down(): Promise<void> {
    throw new Error('Restore from a backup instead.');
  }
}
