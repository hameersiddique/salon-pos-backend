// Assembles the application. Used by main.ts and by the tests.
import 'reflect-metadata';
import { Module, RequestMethod, ValidationPipe, type DynamicModule, type ExecutionContext, Injectable } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE, NestFactory } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { AccessGuard, resolveClientIp } from './common/auth';
import { EnvelopeInterceptor, ErrorFilter } from './common/http';
import { SharedModule } from './common/shared';
import { CONFIG, type Config } from './config';
import { dataSourceOptions, prepareDatabase } from './database/data-source';
import { AttendanceModule } from './modules/attendance';
import { AuthModule } from './modules/auth';
import { BillingModule } from './modules/billing';
import { BiometricModule } from './modules/biometric';
import { CatalogModule } from './modules/catalog';
import { CustomersModule } from './modules/customers';
import { InsightsModule } from './modules/insights';
import { CashModule } from './modules/cash';
import { LoyaltyModule } from './modules/loyalty';
import { BranchesModule } from './modules/branches';
import { OperationsModule } from './modules/operations';
import { StaffModule } from './modules/staff';
import { SystemModule } from './modules/system';
import { TransactionStoreModule } from './modules/transaction-store';

/** Rate limits follow the real visitor, including when requests arrive through the web app's proxy. */
@Injectable()
class ClientThrottlerGuard extends ThrottlerGuard {
  static config: Config;
  protected async getTracker(req: Record<string, any>): Promise<string> {
    return resolveClientIp(req as express.Request, ClientThrottlerGuard.config);
  }
  protected async shouldSkip(context: ExecutionContext): Promise<boolean> {
    // Fingerprint devices poll every few seconds from one address.
    return context.switchToHttp().getRequest().path.startsWith('/iclock');
  }
}

@Module({})
class AppModule {
  static register(config: Config): DynamicModule {
    ClientThrottlerGuard.config = config;
    return {
      module: AppModule,
      global: true,
      imports: [
        TypeOrmModule.forRoot({ ...dataSourceOptions(config.databaseUrl, config.databaseSsl), retryAttempts: 5 }),
        JwtModule.register({ global: true }),
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: config.requestLimitPerMinute }]),
        SharedModule, TransactionStoreModule, AuthModule, StaffModule, CatalogModule, CustomersModule, BillingModule,
        AttendanceModule, BiometricModule, InsightsModule, OperationsModule, CashModule, LoyaltyModule, BranchesModule, SystemModule,
      ],
      providers: [
        { provide: CONFIG, useValue: config },
        // Order matters: limit first, then check who is calling.
        { provide: APP_GUARD, useClass: ClientThrottlerGuard },
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_PIPE, useValue: new ValidationPipe({ whitelist: true, transform: true, stopAtFirstError: true, forbidUnknownValues: false }) },
        { provide: APP_INTERCEPTOR, useClass: EnvelopeInterceptor },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
      exports: [CONFIG],
    };
  }
}

export async function createApp(config: Config, options: { logger?: false } = {}): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(config), {
    bodyParser: false, abortOnError: false, ...(options.logger === false ? { logger: false as const } : {}),
  });
  await prepareDatabase(app.get((await import('typeorm')).DataSource));

  if (config.trustProxyHops) app.set('trust proxy', config.trustProxyHops);
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: config.enableDocs ? false : { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } } }));
  app.use(cookieParser());
  // Devices send plain text under /iclock; everything else must be JSON.
  app.use('/iclock', express.text({ type: () => true, limit: '512kb' }));
  app.use(express.json({ limit: '600kb' }));
  if (config.corsOrigins.length) app.enableCors({ origin: config.corsOrigins, credentials: true });

  app.setGlobalPrefix('api/v1', {
    exclude: ['cdata', 'getrequest', 'devicecmd'].flatMap((name) => [`iclock/${name}`, `iclock/${name}.aspx`])
      .map((path) => ({ path, method: RequestMethod.ALL })),
  });

  if (config.enableDocs) {
    const document = SwaggerModule.createDocument(app, new DocumentBuilder()
      .setTitle('Salon Management API').setVersion('1.0').addCookieAuth('sms_access').addBearerAuth()
      .addGlobalParameters({ name: 'X-Requested-With', in: 'header', required: false, schema: { type: 'string', default: 'salon' } })
      .build());
    SwaggerModule.setup('api/docs', app, document);
  }
  app.enableShutdownHooks();
  return app;
}
