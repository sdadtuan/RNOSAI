import { Module } from '@nestjs/common';
import { BrandKbController } from './brand-kb.controller';
import { brandKbEnabled } from './brand-kb.util';

/** Mounted only when PTT_META_AGENT_BRAND_KB_ENABLED is on. */
@Module({
  controllers: [BrandKbController],
})
export class BrandKbModule {}

export function brandKbImports(): Array<typeof BrandKbModule> {
  return brandKbEnabled() ? [BrandKbModule] : [];
}
