import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { AppConfigService } from '../config/app-config.service';
import { isChatScopedPath } from '../csd/csd-chat-scope.util';
import { StaffAuthService } from './staff-auth.service';
import { StaffJwtPayload } from './staff-jwt.util';
import { internalKeyMatches, readInternalKeyHeader } from './internal-key-header.util';

export type StaffAuthRequest = Request & {
  staffUser?: StaffJwtPayload;
  staffAuthVia?: 'internal' | 'jwt';
};

export function authenticateStaffJwtOrInternalKey(
  req: StaffAuthRequest,
  config: Pick<AppConfigService, 'internalKey'>,
  staffAuth: StaffAuthService,
): boolean | Promise<boolean> {
  const header = String(req.headers.authorization ?? '').trim();
  const queryToken = String((req.query as { access_token?: string })?.access_token ?? '').trim();
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : queryToken;
  if (token) {
    return staffAuth.verifyAccessToken(token).then((payload) => {
      if (payload.scope === 'chat' && !isChatScopedPath(req.path || req.url || '')) {
        throw new ForbiddenException({ error: 'chat_scope_forbidden' });
      }
      req.staffUser = payload;
      req.staffAuthVia = 'jwt';
      return true;
    });
  }

  const key = readInternalKeyHeader(req.headers as Record<string, unknown>);
  if (internalKeyMatches(key, config.internalKey)) {
    req.staffAuthVia = 'internal';
    return true;
  }

  throw new UnauthorizedException({ error: 'Unauthorized' });
}