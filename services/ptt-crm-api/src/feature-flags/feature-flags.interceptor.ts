import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import { Observable, from, switchMap } from 'rxjs';
import { MetaPrincipalService } from '../meta-agent/meta-principal.service';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { FeatureFlagsRuntimeService } from './feature-flags.runtime';

/** After StaffOnlyGuard: load this tenant's DB flags into the 30s cache before the handler runs. */
@Injectable()
export class FeatureFlagsInterceptor implements NestInterceptor {
  constructor(
    private readonly principals: MetaPrincipalService,
    private readonly runtime: FeatureFlagsRuntimeService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request & { staffUser?: StaffJwtPayload }>();
    if (!req.staffUser) return next.handle();
    return from(this.prime(req.staffUser)).pipe(
      switchMap((tenantId) => {
        if (tenantId) this.runtime.enterTenant(tenantId);
        return next.handle();
      }),
    );
  }

  private async prime(staff: StaffJwtPayload): Promise<string | null> {
    try {
      const principal = await this.principals.resolve(staff);
      await this.runtime.primeTenant(principal.tenantId);
      return principal.tenantId;
    } catch {
      return null;
    }
  }
}
