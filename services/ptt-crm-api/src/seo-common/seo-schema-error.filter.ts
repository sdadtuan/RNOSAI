import { ArgumentsHost, Catch, HttpStatus, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Response } from 'express';
import { seoSchemaErrorInfo } from './seo-schema-error.util';

export const SEO_SCHEMA_NOT_READY = 'seo_schema_not_ready';

/**
 * Turns a missing seo_aeo table or column (42P01, 42703) into 503 seo_schema_not_ready so the UI can say
 * the schema is not applied instead of "Internal server error".
 * Any other exception goes to Nest's default handling unchanged (same status, same body, same stack in the log).
 */
@Catch()
export class SeoSchemaErrorFilter extends BaseExceptionFilter {
  private readonly schemaLogger = new Logger('SeoSchema');

  catch(exception: unknown, host: ArgumentsHost): void {
    const info = seoSchemaErrorInfo(exception);
    if (!info || host.getType() !== 'http') {
      super.catch(exception, host);
      return;
    }
    // Full Postgres message goes to the log. The response only carries the object name.
    const detail = exception instanceof Error ? exception.message : String(exception);
    this.schemaLogger.error(`${SEO_SCHEMA_NOT_READY} ${info.code}: ${detail}`);
    const response = host.switchToHttp().getResponse<Response>();
    response.status(HttpStatus.SERVICE_UNAVAILABLE).json({
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      error: SEO_SCHEMA_NOT_READY,
      message: 'SEO schema chưa được áp dụng trên database này. Liên hệ quản trị hệ thống.',
      pg_code: info.code,
      object: info.object,
    });
  }
}
