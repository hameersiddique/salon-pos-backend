// Create the first super admin, or reset a super admin's password.
//   ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='...' npm run admin
import '../env'; // before anything reads process.env
import 'reflect-metadata';
import * as argon2 from 'argon2';
import { DataSource } from 'typeorm';
import { loadConfig } from '../config';
import { passwordProblem } from '../core/util';
import { dataSourceOptions, prepareDatabase } from './data-source';
import { Session, User } from './entities';

async function main() {
  const email = (process.env.ADMIN_EMAIL ?? '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD ?? '';
  const name = process.env.ADMIN_NAME || 'Super Admin';
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Set ADMIN_EMAIL to a valid email address.');
  const problem = passwordProblem(password);
  if (problem) throw new Error(`ADMIN_PASSWORD: ${problem}`);

  const config = loadConfig();
  const db = await new DataSource(dataSourceOptions(config.databaseUrl, config.databaseSsl)).initialize();
  await prepareDatabase(db);
  const users = db.getRepository(User);
  const existing = await users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  if (existing) {
    if (!existing.isSuperAdmin) throw new Error('That email belongs to a staff login. Use a different email.');
    await users.update(existing.id, { passwordHash, failedAttempts: 0, lockedUntil: null });
    await db.getRepository(Session).update({ userId: existing.id }, { revokedAt: new Date(), revokedReason: 'password_reset' });
  } else {
    await users.insert({ email, name, passwordHash, isSuperAdmin: true, failedAttempts: 0 });
  }
  await db.query('INSERT INTO audit_logs (user_name, module, action, record_id) VALUES ($1,$2,$3,$4)',
    ['command line', 'auth', existing ? 'super_admin_password_reset' : 'super_admin_created', email]);
  await db.destroy();
  console.log(existing ? 'Password updated.' : `Super admin ${email} created.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
