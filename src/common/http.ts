// One response shape for every endpoint, and errors that never leak internals.
import { Catch, HttpException, Injectable, Logger, SetMetadata, type ArgumentsHost, type CallHandler, type ExceptionFilter, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import type { Response } from 'express';
import { map } from 'rxjs';
import { RuleError } from '../core/pricing';

/** Skip the {success, data} envelope (device protocols and event streams). */
export const Raw = () => SetMetadata('raw', true);

@Injectable()
export class EnvelopeInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}
  intercept(context: ExecutionContext, next: CallHandler) {
    if (this.reflector.getAllAndOverride<boolean>('raw', [context.getHandler(), context.getClass()])) return next.handle();
    context.switchToHttp().getResponse<Response>().setHeader('Cache-Control', 'no-store');
    return next.handle().pipe(map((data) => ({ success: true, data: data ?? null })));
  }
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('Errors');
  catch(error: any, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) return void res.end();
    let status = 500;
    let message = 'Something went wrong on the server. Try again.';
    const code: string | undefined = error?.driverError?.code ?? error?.code;
    if (error instanceof HttpException) {
      status = error.getStatus();
      const body = error.getResponse() as string | { message?: string | string[] };
      const raw = typeof body === 'string' ? body : body.message;
      message = (Array.isArray(raw) ? raw[0] : raw) ?? error.message;
      if (status === 429) message = 'Too many attempts. Wait a minute and try again.';
    } else if (error instanceof RuleError) {
      [status, message] = [400, error.message];
    } else if (code === '23505') {
      [status, message] = [409, 'A record with these details already exists.'];
    } else if (code === '23503') {
      [status, message] = [409, 'This record is linked to other records.'];
    } else if (code === '23514' || code === '23502' || code === '22003' || code === '22007' || code === '22008' || code === '22021') {
      [status, message] = [400, 'One of the values is not allowed.'];
    } else if (code === '42501') {
      [status, message] = [409, 'Financial records and the audit trail cannot be changed.'];
    } else if (code === '22P02') {
      [status, message] = [404, 'Not found.'];
    } else if (error?.type === 'entity.too.large') {
      [status, message] = [413, 'The request is too large.'];
    } else if (error?.type === 'entity.parse.failed') {
      [status, message] = [400, 'The request body is not valid JSON.'];
    }
    if (status === 500) this.log.error(error?.stack ?? String(error));
    res.status(status).json({ success: false, error: { message } });
  }
}

// ---- Shared request shapes ----
const emptyToNull = ({ value }: { value: unknown }) => (value === '' ? null : value);
/** Optional date field; forms send an empty string for "no date". */
export const DateField = () => (target: object, key: string) => {
  IsOptional()(target, key);
  Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, { message: `${key} must be a date` })(target, key);
  Transform(emptyToNull)(target, key);
};
export const TimeField = () => (target: object, key: string) => {
  IsOptional()(target, key);
  Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: `${key} must be a time such as 09:30` })(target, key);
  Transform(emptyToNull)(target, key);
};
export const Trim = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
/** Largest amount accepted in one field: two million KWD. */
export const MAX_AMOUNT = 2_000_000_000;

export class PageQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsIn(['asc', 'desc']) order?: 'asc' | 'desc';
}

export class FilterQuery extends PageQuery {
  @DateField() from?: string;
  @DateField() to?: string;
  @IsOptional() @IsUUID() staffUserId?: string;
  @IsOptional() @IsUUID() servedById?: string;
  @IsOptional() @IsUUID() serviceId?: string;
  @IsOptional() @IsUUID() dealId?: string;
  @IsOptional() @IsString() @MaxLength(50) method?: string;
  @IsOptional() @IsIn(['completed', 'partially_refunded', 'refunded', 'cancelled']) status?: 'completed' | 'partially_refunded' | 'refunded' | 'cancelled';
  @IsOptional() @IsUUID() staffId?: string;
  @IsOptional() @IsUUID() customerId?: string;
}

export function pageOf(q: PageQuery) {
  const page = q.page ?? 1;
  const pageSize = q.pageSize ?? 20;
  return { page, pageSize, skip: (page - 1) * pageSize };
}

/** Escape % and _ so a search term is matched literally. */
export const likeTerm = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/** Accept only a small PNG or JPEG data URL, checking the bytes rather than trusting the label. */
export function isSafeImage(value: string): boolean {
  return isSafeImageUpTo(value, 200_000);
}

export function isSafeImageUpTo(value: string, maxBytes: number): boolean {
  if (value === '') return true;
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return false;
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > maxBytes) return false;
  return match[1] === 'png' ? bytes.subarray(0, 4).toString('hex') === '89504e47' : bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
}
