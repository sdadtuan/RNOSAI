import { Controller, Get, NotFoundException, Optional } from '@nestjs/common';
import { FeatureFlagsRuntimeService } from '../feature-flags/feature-flags.runtime';
import { brandKbEnabled } from './brand-kb.util';

@Controller('api/v1/meta/brand-kb')
export class BrandKbController {
  constructor(@Optional() private readonly runtime?: FeatureFlagsRuntimeService) {}

  @Get('claims')
  async claims(): Promise<{ ok: true; read_only: true }> {
    const tenantId = (process.env.PTT_META_AGENT_DEFAULT_TENANT_ID ?? '').trim();
    if (this.runtime && tenantId) {
      await this.runtime.primeTenant(tenantId);
      const on = this.runtime.runWithTenant(tenantId, () => brandKbEnabled());
      if (!on) throw new NotFoundException({ error: 'brand_kb_disabled' });
    } else if (!brandKbEnabled()) {
      throw new NotFoundException({ error: 'brand_kb_disabled' });
    }
    return { ok: true, read_only: true };
  }
}
