// Who is calling, and may they do this? Every route must declare its rule; an undeclared route is refused.
import { createParamDecorator, ForbiddenException, Inject, Injectable, SetMetadata, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { InjectDataSource } from '@nestjs/typeorm';
import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { CONFIG, type Config } from '../config';
import { ALL_PERMISSIONS, can, effectivePermissions } from '../core/permissions';

export type Actor = {
  id: string; name: string; email: string; isSuperAdmin: boolean; permissions: string[];
  staffId: string | null; ip: string; family: string;
};

export const Public = () => SetMetadata('access', 'public');
export const SignedIn = () => SetMetadata('access', 'signed-in');
/** The caller needs at least one of these permissions. */
export const Perms = (...anyOf: string[]) => SetMetadata('access', anyOf);
/** Called by fingerprint hardware: authenticated by the handler, not by a browser session. */
export const DeviceRoute = () => SetMetadata('device', true);

export const CurrentActor = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().actor as Actor);
export const ClientIp = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().clientIp as string);

export function resolveClientIp(req: Request, config: Config): string {
  const secret = req.headers['x-proxy-secret'];
  const forwarded = req.headers['x-client-ip'];
  if (config.proxySecret && typeof secret === 'string' && typeof forwarded === 'string') {
    const a = Buffer.from(secret);
    const b = Buffer.from(config.proxySecret);
    if (a.length === b.length && timingSafeEqual(a, b) && isIP(forwarded)) return forwarded;
  }
  return (req.ip ?? req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
}

export function require_(actor: Actor, permission: string, message = 'You do not have permission to do this.') {
  if (!can(actor, permission)) throw new ForbiddenException(message);
}

/** Current rights are read from the database, so a change applies to the very next request. */
export async function loadAccess(db: DataSource, userId: string): Promise<Omit<Actor, 'ip' | 'family'> | null> {
  const [row] = await db.query(
    `SELECT u.id, u.name, u.email, u.is_super_admin, u.staff_id, s.status, s.portal_enabled,
       ARRAY(SELECT rp.permission_key FROM staff_roles sr JOIN role_permissions rp ON rp.role_id = sr.role_id WHERE sr.staff_id = s.id) AS role_perms,
       ARRAY(SELECT permission_key FROM user_permissions WHERE staff_id = s.id AND effect = 'allow') AS grants,
       ARRAY(SELECT permission_key FROM user_permissions WHERE staff_id = s.id AND effect = 'deny') AS denies
     FROM users u LEFT JOIN staff s ON s.id = u.staff_id WHERE u.id = $1`, [userId]);
  if (!row) return null;
  if (!row.is_super_admin && (!row.portal_enabled || row.status !== 'active')) return null;
  return {
    id: row.id, name: row.name, email: row.email, isSuperAdmin: row.is_super_admin, staffId: row.staff_id,
    permissions: row.is_super_admin ? ALL_PERMISSIONS : effectivePermissions(row.role_perms, row.grants, row.denies),
  };
}

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector, private readonly jwt: JwtService,
    @InjectDataSource() private readonly db: DataSource, @Inject(CONFIG) private readonly config: Config,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const req = context.switchToHttp().getRequest<Request & { actor?: Actor; clientIp: string }>();
    req.clientIp ??= resolveClientIp(req, this.config);
    const access = this.reflector.getAllAndOverride<string | string[] | undefined>('access', targets);
    const device = this.reflector.getAllAndOverride<boolean>('device', targets);
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null;

    // CSRF: another website cannot add a custom header to a request it makes with our cookies.
    if (!device && !bearer && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers['x-requested-with'] !== 'salon') {
      throw new ForbiddenException('Request blocked: missing X-Requested-With header.');
    }
    if (access === 'public') return true;

    const token = bearer ?? (req.cookies?.sms_access as string | undefined);
    if (!token) throw new UnauthorizedException('Please sign in.');
    let claims: { sub: string; fam: string };
    try {
      claims = await this.jwt.verifyAsync(token, { secret: this.config.jwtSecret, algorithms: ['HS256'] });
    } catch {
      throw new UnauthorizedException('Your session has expired. Please sign in again.');
    }
    const [live] = await this.db.query(
      'SELECT 1 FROM sessions WHERE family = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now() LIMIT 1',
      [claims.fam, claims.sub]);
    const user = live ? await loadAccess(this.db, claims.sub) : null;
    if (!user) throw new UnauthorizedException('Please sign in.');
    req.actor = { ...user, ip: req.clientIp, family: claims.fam };

    if (access === 'signed-in') return true;
    if (Array.isArray(access) && access.some((p) => can(req.actor!, p))) return true;
    throw new ForbiddenException('You do not have permission to do this.');
  }
}
