// Services used by every module: settings, audit trail and notifications.
import { Global, Injectable, Module } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Subject } from 'rxjs';
import { DataSource, type EntityManager } from 'typeorm';
import { DEFAULT_SETTINGS } from '../core/defaults';
import type { Settings } from '../core/types';
import { dayKey } from '../core/util';
import type { Actor } from './auth';

@Injectable()
export class SettingsStore {
  constructor(@InjectDataSource() private readonly db: DataSource) {}
  async get(manager: EntityManager = this.db.manager): Promise<Settings> {
    const [row] = await manager.query('SELECT data FROM system_settings WHERE id = 1');
    return { ...DEFAULT_SETTINGS, ...(row?.data ?? {}) };
  }
  async today(): Promise<string> {
    return dayKey(new Date(), (await this.get()).timezone);
  }
}

const HIDDEN = ['passwordHash', 'password', 'apiKeyHash', 'tokenHash', 'photo', 'logo', 'idempotencyKey', 'requestHash'];
const scrub = (value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  return JSON.parse(JSON.stringify(value, (key, v) => (HIDDEN.includes(key) && v ? '[hidden]' : v)));
};

export type AuditActor = Pick<Actor, 'name' | 'ip'> & { id: string | null };

@Injectable()
export class Audit {
  constructor(@InjectDataSource() private readonly db: DataSource) {}
  async log(actor: AuditActor, module: string, action: string, recordId: string, before?: unknown, after?: unknown, manager: EntityManager = this.db.manager) {
    await manager.query(
      'INSERT INTO audit_logs (user_id, user_name, module, action, record_id, before, after, ip) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [actor.id, actor.name, module, action, recordId,
        before === undefined ? null : JSON.stringify(scrub(before)), after === undefined ? null : JSON.stringify(scrub(after)), actor.ip]);
  }
}

@Injectable()
export class Notifier {
  /** Tells connected screens that something new is waiting. Carries no data. */
  readonly events = new Subject<void>();
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  /** Call after the related database transaction has committed. */
  /** With a branch, only people who work at that branch (or see every branch) get it. */
  async push(type: string, title: string, body: string, permission: string | null, branchId: string | null = null) {
    await this.db.query('INSERT INTO notifications (type, title, body, permission, branch_id) VALUES ($1,$2,$3,$4,$5)',
      [type, title, body, permission, branchId]);
    this.events.next();
  }
}

@Global()
@Module({ providers: [SettingsStore, Audit, Notifier], exports: [SettingsStore, Audit, Notifier] })
export class SharedModule {}
