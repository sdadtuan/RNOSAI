import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { AppConfigService } from '../config/app-config.service';
import { internalKeyMatches, readInternalKeyHeader } from '../staff-auth/internal-key-header.util';

/** Internal-key-only routes (cron/workers); never allows access when key is unset. */
@Injectable()
export class InternalKeyGuard implements CanActivate {
  constructor(private readonly config: AppConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const key = readInternalKeyHeader(req.headers as Record<string, unknown>);
    if (!internalKeyMatches(key, this.config.internalKey)) {
      throw new UnauthorizedException({ error: 'Unauthorized' });
    }
    return true;
  }
}