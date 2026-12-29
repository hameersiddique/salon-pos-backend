import { DataSource, DefaultNamingStrategy, type DataSourceOptions, type NamingStrategyInterface } from 'typeorm';
import { ALL_PERMISSIONS, DEFAULT_ROLES, PERMISSION_GROUPS } from '../core/permissions';
import { DEFAULT_SETTINGS } from '../core/defaults';
import { ENTITIES } from './entities';
import { Initial1700000000000 } from './migrations/1-initial';
import { StaffCnicSchedulesServedBy1700000000002 } from './migrations/2-staff-cnic-schedules-served-by';
import { ServedByPermission1700000000003 } from './migrations/3-served-by-permission';
import { CashClosing1700000000004 } from './migrations/4-cash-closing';
import { CashClosingEdits1700000000005 } from './migrations/5-cash-closing-edits';
import { WhatsappReceipts1700000000006 } from './migrations/6-whatsapp-receipts';
import { LoyaltyStamps1700000000007 } from './migrations/7-loyalty-stamps';
import { Branches1700000000008 } from './migrations/8-branches';

class SnakeNaming extends DefaultNamingStrategy implements NamingStrategyInterface {
  columnName(propertyName: string, customName: string | undefined, prefixes: string[]): string {
    return customName ?? [...prefixes, propertyName].join('_').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  }
}

export function dataSourceOptions(url: string, ssl: boolean): DataSourceOptions {
  return {
    type: 'postgres', url, ssl: ssl ? { rejectUnauthorized: true } : false,
    entities: ENTITIES, migrations: [Initial1700000000000, StaffCnicSchedulesServedBy1700000000002, ServedByPermission1700000000003, CashClosing1700000000004, CashClosingEdits1700000000005, WhatsappReceipts1700000000006, LoyaltyStamps1700000000007, Branches1700000000008], namingStrategy: new SnakeNaming(),
    synchronize: false, logging: ['error'], poolSize: 15,
    // Plain dates stay as YYYY-MM-DD strings.
    extra: { statement_timeout: 30000, idle_in_transaction_session_timeout: 30000 },
  };
}

/** Bring the database up to date and make sure the fixed rows exist. Safe to run repeatedly. */
export async function prepareDatabase(db: DataSource): Promise<void> {
  const lock = db.createQueryRunner();
  await lock.connect();
  try {
    await lock.query('SELECT pg_advisory_lock(727274)');
    await db.runMigrations({ transaction: 'all' });
    await db.transaction(async (m) => {
      for (const group of PERMISSION_GROUPS) {
        for (const [key, label] of group.items) {
          await m.query(
            `INSERT INTO permissions (key, module, label) VALUES ($1,$2,$3)
             ON CONFLICT (key) DO UPDATE SET module = EXCLUDED.module, label = EXCLUDED.label`,
            [key, group.module, label]);
        }
      }
      const fresh = (await m.query('INSERT INTO system_settings (id, data) VALUES (1, $1) ON CONFLICT (id) DO NOTHING RETURNING id', [JSON.stringify(DEFAULT_SETTINGS)])).length > 0;
      if (fresh) {
        // Starting roles only on a brand-new database; afterwards they are the administrator's to change.
        for (const role of DEFAULT_ROLES) {
          const [row] = await m.query('INSERT INTO roles (name, description) VALUES ($1,$2) RETURNING id', [role.name, role.description]);
          for (const permission of role.permissions.filter((p) => ALL_PERMISSIONS.includes(p))) {
            await m.query('INSERT INTO role_permissions (role_id, permission_key) VALUES ($1,$2)', [row.id, permission]);
          }
        }
      }
    });
  } finally {
    await lock.query('SELECT pg_advisory_unlock(727274)').catch(() => {});
    await lock.release();
  }
}
