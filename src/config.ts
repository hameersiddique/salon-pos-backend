// All environment settings, checked once at start-up so a bad deployment fails loudly.

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const production = env.NODE_ENV === 'production';
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required.');
  const jwtSecret = env.JWT_SECRET ?? '';
  if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters. Generate one with: openssl rand -hex 32');
  if (production && /change|example|secret123/i.test(jwtSecret)) throw new Error('JWT_SECRET still holds a placeholder value.');
  const list = (value?: string) => (value ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  return {
    production,
    port: Number(env.PORT) || 4000,
    databaseUrl,
    databaseSsl: env.DATABASE_SSL === 'true',
    jwtSecret,
    accessMinutes: Number(env.ACCESS_TOKEN_MINUTES) || 10,
    refreshDays: Number(env.REFRESH_TOKEN_DAYS) || 14,
    /** Cookies are HTTPS-only unless explicitly turned off for local testing. */
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : production,
    proxySecret: env.PROXY_SECRET ?? '',
    corsOrigins: list(env.CORS_ORIGINS),
    enableDocs: env.ENABLE_DOCS ? env.ENABLE_DOCS === 'true' : !production,
    loginLimitPerMinute: Number(env.LOGIN_LIMIT_PER_MINUTE) || 10,
    requestLimitPerMinute: Number(env.REQUEST_LIMIT_PER_MINUTE) || 600,
    trustProxyHops: Number(env.TRUST_PROXY_HOPS) || 0,
    zktecoEnabled: env.ZKTECO_ENABLED === 'true',
    zktecoAllowedIps: list(env.ZKTECO_ALLOWED_IPS),
  };
}

export const CONFIG = Symbol('CONFIG');
