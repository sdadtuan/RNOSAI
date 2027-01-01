import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import { Observable, from, switchMap } from 'rxjs';
import { MetaPrincipalService } from '../meta-agent/meta-principal.service';
import type { PortalJwtPayload } from '../portal/portal-jwt.util';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { FeatureFlagsRuntimeService } from './feature-flags.runtime';

/** After auth guards: load this tenant's DB flags into the 30s cache before the handler runs. */
@Injectable()
export class FeatureFlagsInterceptor implements NestInterceptor {
  constructor(
    private readonly principals: MetaPrincipalService,
    private readonly runtime: FeatureFlagsRuntimeService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<
      Request & { staffUser?: StaffJwtPayload; portalUser?: PortalJwtPayload }
    >();
    if (!req.staffUser && !req.portalUser) return next.handle();
    return from(this.prime(req)).pipe(switchMap((tenantId) => this.continueInTenant(tenantId, next)));
  }

  private continueInTenant(tenantId: string | null, next: CallHandler): Observable<unknown> {
    if (!tenantId) return next.handle();
    return new Observable((subscriber) =>
      this.runtime.runWithTenant(tenantId, () => {
        const sub = next.handle().subscribe(subscriber);
        return () => sub.unsubscribe();
      }),
    );
  }

  private async prime(
    req: Request & { staffUser?: StaffJwtPayload; portalUser?: PortalJwtPayload },
  ): Promise<string | null> {
    try {
      if (req.staffUser) {
        const principal = await this.principals.resolve(req.staffUser);
        await this.runtime.primeTenant(principal.tenantId);
        return principal.tenantId;
      }
      const clientId = String(req.portalUser?.client_id ?? '');
      if (!clientId) return null;
      const tenantId = await this.runtime.tenantForClient(clientId);
      if (!tenantId) return null;
      await this.runtime.primeTenant(tenantId);
      return tenantId;
    } catch {
      return null;
    }
  }
}
