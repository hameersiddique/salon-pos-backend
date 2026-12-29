// Sign-in, rotating refresh tokens, sign-out and password change.
import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Injectable, Module, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import * as argon2 from 'argon2';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { DataSource, type EntityManager } from 'typeorm';
import { ClientIp, CurrentActor, loadAccess, Public, SignedIn, type Actor } from '../common/auth';
import { Audit, Notifier } from '../common/shared';
import { CONFIG, type Config } from '../config';
import { passwordProblem } from '../core/util';
import { Session, User } from '../database/entities';

const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
/** Two tabs refreshing at the same moment is normal; a token replayed later than this is treated as stolen. */
const ROTATION_GRACE_MS = 20_000;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
// One message for every failure, so it does not reveal which emails have accounts.
const INVALID = 'Email or password is incorrect. After 5 failed attempts an account is locked for 15 minutes.';

export const hashPassword = (password: string) => argon2.hash(password, { type: argon2.argon2id });

class LoginDto {
  @IsString() @MaxLength(200) email: string;
  @IsString() @MaxLength(128) password: string;
}
class ChangePasswordDto {
  @IsString() @MaxLength(128) currentPassword: string;
  @IsString() @MinLength(10) @MaxLength(128) newPassword: string;
}

@Injectable()
export class AuthService {
  private readonly dummy = hashPassword(randomBytes(16).toString('hex'));
  constructor(
    @InjectDataSource() private readonly db: DataSource, private readonly jwt: JwtService,
    private readonly audit: Audit, private readonly notifier: Notifier, @Inject(CONFIG) private readonly config: Config,
  ) {}

  private cookies(res: Response, access: string, refresh: string) {
    const base = { secure: this.config.cookieSecure, sameSite: 'lax' as const };
    const refreshAge = this.config.refreshDays * 86_400_000;
    res.cookie('sms_access', access, { ...base, httpOnly: true, path: '/', maxAge: this.config.accessMinutes * 60_000 });
    res.cookie('sms_refresh', refresh, { ...base, httpOnly: true, path: '/api/v1/auth', maxAge: refreshAge });
    // Holds nothing secret; lets the web server know whether to show the sign-in page.
    res.cookie('sms_session', '1', { ...base, httpOnly: true, path: '/', maxAge: refreshAge });
  }

  clearCookies(res: Response) {
    res.clearCookie('sms_access', { path: '/' });
    res.clearCookie('sms_refresh', { path: '/api/v1/auth' });
    res.clearCookie('sms_session', { path: '/' });
  }

  /** Store a new refresh token and sign a matching access token. */
  private async issue(manager: EntityManager, userId: string, family: string, ip: string, userAgent: string, expiresAt: Date) {
    const refresh = randomBytes(48).toString('base64url');
    await manager.getRepository(Session).insert({ userId, family, tokenHash: sha256(refresh), expiresAt, ip, userAgent: userAgent.slice(0, 300) });
    const access = await this.jwt.signAsync({ sub: userId, fam: family },
      { secret: this.config.jwtSecret, algorithm: 'HS256', expiresIn: this.config.accessMinutes * 60 });
    return { access, refresh };
  }

  private async publicUser(userId: string) {
    const user = await loadAccess(this.db, userId);
    return user && { user: { id: user.id, name: user.name, email: user.email, isSuperAdmin: user.isSuperAdmin, staffId: user.staffId, permissions: user.permissions, branches: user.branches, allBranches: user.allBranches } };
  }

  async login(dto: LoginDto, ip: string, userAgent: string, res: Response) {
    const email = dto.email.trim().toLowerCase();
    const users = this.db.getRepository(User);
    const user = await users.createQueryBuilder('u').where('lower(u.email) = :email', { email }).getOne();
    const actor = { id: user?.id ?? null, name: user?.name ?? email, ip };
    if (!user) {
      await argon2.verify(await this.dummy, dto.password); // same work whether or not the account exists
      await this.audit.log(actor, 'auth', 'login_failed', email);
      throw new UnauthorizedException(INVALID);
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await this.audit.log(actor, 'auth', 'login_while_locked', user.id);
      await argon2.verify(await this.dummy, dto.password);
      throw new UnauthorizedException(INVALID);
    }
    const correct = await argon2.verify(user.passwordHash, dto.password);
    const access = correct ? await loadAccess(this.db, user.id) : null;
    if (!correct || !access) {
      if (!correct) {
        // Counted in one statement so parallel guesses cannot slip past the limit.
        const [rows] = await this.db.query(
          `UPDATE users SET failed_attempts = CASE WHEN failed_attempts + 1 >= $2 THEN 0 ELSE failed_attempts + 1 END,
             locked_until = CASE WHEN failed_attempts + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
           WHERE id = $1 RETURNING (locked_until > now()) AS locked`, [user.id, MAX_ATTEMPTS, LOCK_MINUTES]);
        if (rows[0]?.locked) {
          await this.audit.log(actor, 'auth', 'account_locked', user.id);
          await this.notifier.push('security', 'Account locked after failed sign-ins', `${user.name} (${user.email})`, 'audit.view');
        }
      }
      await this.audit.log(actor, 'auth', 'login_failed', user.id);
      throw new UnauthorizedException(INVALID);
    }
    await users.update(user.id, { failedAttempts: 0, lockedUntil: null });
    await this.db.query(`DELETE FROM sessions WHERE user_id = $1 AND expires_at < now()`, [user.id]);
    const tokens = await this.issue(this.db.manager, user.id, randomUUID(), ip, userAgent, new Date(Date.now() + this.config.refreshDays * 86_400_000));
    this.cookies(res, tokens.access, tokens.refresh);
    await this.audit.log(actor, 'auth', 'login', user.id);
    return this.publicUser(user.id);
  }

  async refresh(token: string | undefined, ip: string, userAgent: string, res: Response) {
    // The row lock makes simultaneous refreshes take turns.
    const outcome = token ? await this.db.transaction(async (m) => {
      const session = await m.getRepository(Session).findOne({ where: { tokenHash: sha256(token) }, lock: { mode: 'pessimistic_write' } });
      if (!session || session.expiresAt < new Date()) return null;
      const revoke = (reason: string) => m.query(
        'UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE family = $1 AND revoked_at IS NULL', [session.family, reason]);
      if (session.revokedAt) {
        const recent = session.revokedReason === 'rotated' && Date.now() - session.revokedAt.getTime() < ROTATION_GRACE_MS;
        const alive = recent && (await m.query('SELECT 1 FROM sessions WHERE family = $1 AND revoked_at IS NULL LIMIT 1', [session.family])).length > 0;
        if (!alive) {
          await revoke('token_reuse');
          if (session.revokedReason === 'rotated') {
            await this.audit.log({ id: session.userId, name: 'unknown', ip }, 'auth', 'refresh_token_reuse', session.userId, undefined, undefined, m);
          }
          return null;
        }
      } else {
        await m.getRepository(Session).update(session.id, { revokedAt: new Date(), revokedReason: 'rotated' });
      }
      if (!(await loadAccess(this.db, session.userId))) {
        await revoke('access_removed');
        return null;
      }
      // The family keeps its original expiry: a stolen token cannot be extended for ever.
      return { userId: session.userId, ...(await this.issue(m, session.userId, session.family, ip, userAgent, session.expiresAt)) };
    }) : null;

    if (!outcome) {
      this.clearCookies(res);
      throw new UnauthorizedException('Please sign in.');
    }
    this.cookies(res, outcome.access, outcome.refresh);
    return this.publicUser(outcome.userId);
  }

  async revokeFamily(family: string, reason: string) {
    await this.db.query('UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE family = $1 AND revoked_at IS NULL', [family, reason]);
  }

  async logout(token: string | undefined, ip: string, res: Response) {
    if (token) {
      const session = await this.db.getRepository(Session).findOneBy({ tokenHash: sha256(token) });
      if (session) {
        await this.revokeFamily(session.family, 'logout');
        const user = await this.db.getRepository(User).findOneBy({ id: session.userId });
        await this.audit.log({ id: session.userId, name: user?.name ?? '', ip }, 'auth', 'logout', session.userId);
      }
    }
    this.clearCookies(res);
    return { ok: true };
  }

  async changePassword(actor: Actor, dto: ChangePasswordDto) {
    const users = this.db.getRepository(User);
    const user = await users.findOneByOrFail({ id: actor.id });
    if (!(await argon2.verify(user.passwordHash, dto.currentPassword))) throw new BadRequestException('Current password is incorrect.');
    const problem = passwordProblem(dto.newPassword);
    if (problem) throw new BadRequestException(problem);
    await users.update(user.id, { passwordHash: await hashPassword(dto.newPassword) });
    // Sign out everywhere else.
    await this.db.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'password_changed' WHERE user_id = $1 AND family <> $2 AND revoked_at IS NULL`, [user.id, actor.family]);
    await this.audit.log(actor, 'auth', 'password_changed', user.id);
    return { ok: true };
  }
}

const loginLimit = { default: { limit: () => Number(process.env.LOGIN_LIMIT_PER_MINUTE) || 10, ttl: 60_000 } };

@Controller('auth')
class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public() @Throttle(loginLimit) @Post('login') @HttpCode(200)
  login(@Body() dto: LoginDto, @ClientIp() ip: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.login(dto, ip, req.headers['user-agent'] ?? '', res);
  }

  @Public() @Post('refresh') @HttpCode(200)
  refresh(@ClientIp() ip: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.refresh(req.cookies?.sms_refresh, ip, req.headers['user-agent'] ?? '', res);
  }

  @Public() @Post('logout') @HttpCode(200)
  logout(@ClientIp() ip: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.logout(req.cookies?.sms_refresh, ip, res);
  }

  @SignedIn() @Get('me')
  me(@CurrentActor() a: Actor) {
    return { user: { id: a.id, name: a.name, email: a.email, isSuperAdmin: a.isSuperAdmin, staffId: a.staffId, permissions: a.permissions, branches: a.branches, allBranches: a.allBranches } };
  }

  @SignedIn() @Throttle(loginLimit) @Post('change-password') @HttpCode(200)
  changePassword(@CurrentActor() actor: Actor, @Body() dto: ChangePasswordDto) {
    return this.auth.changePassword(actor, dto);
  }
}

@Module({ controllers: [AuthController], providers: [AuthService] })
export class AuthModule {}
