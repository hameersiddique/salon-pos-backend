// Keeps every cash movement inside exactly one cash closing.
import type { EntityManager } from 'typeorm';

// Two-number advisory lock keys live apart from the one-number keys used elsewhere.
const DRAWER_LOCK = [7272, 75] as const;

/**
 * Call inside the database transaction, just before saving a sale, refund, cancellation or expense, and stamp the
 * record with the time returned. A closing in progress makes this wait, and a closing waits for this transaction,
 * so the record lands in the closing or clearly after it, never in neither.
 */
export async function drawerMoment(m: EntityManager): Promise<Date> {
  await m.query('SELECT pg_advisory_xact_lock_shared($1, $2)', DRAWER_LOCK);
  const [{ at }] = await m.query('SELECT clock_timestamp() AS at');
  return at;
}

/** Taken by a closing: waits for movements being saved, and holds new ones back until the closing is saved. */
export async function lockDrawer(m: EntityManager): Promise<Date> {
  await m.query('SELECT pg_advisory_xact_lock($1, $2)', DRAWER_LOCK);
  const [{ at }] = await m.query('SELECT clock_timestamp() AS at');
  return at;
}
