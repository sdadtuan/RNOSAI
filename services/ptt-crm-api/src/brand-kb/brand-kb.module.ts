import { Module } from '@nestjs/common';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { BrandKbController } from './brand-kb.controller';

/** Always loaded. The claims route returns 404 when the effective brand-kb flag is off. */
@Module({
  imports: [FeatureFlagsModule],
  controllers: [BrandKbController],
})
export class BrandKbModule {}

export function brandKbImports(): Array<typeof BrandKbModule> {
  return [BrandKbModule];
}
