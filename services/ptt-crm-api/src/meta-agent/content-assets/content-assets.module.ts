import { Module } from '@nestjs/common';
import { FeatureFlagsModule } from '../../feature-flags/feature-flags.module';
import { StaffAuthModule } from '../../staff-auth/staff-auth.module';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentAssetsFileController } from './content-assets-file.controller';
import { ContentAssetsFileService } from './content-assets-file.service';
import { ContentAssetsController } from './content-assets.controller';
import { assetGenerationEnabled } from './content-assets.rules';
import { ContentAssetsService } from './content-assets.service';

@Module({
  imports: [StaffAuthModule, FeatureFlagsModule],
  controllers: [ContentAssetsController, ContentAssetsFileController],
  providers: [ContentAssetsService, ContentAssetsFileService, MetaPrincipalService, StaffOnlyGuard],
})
export class ContentAssetsModule {}

export function contentAssetsImports(): Array<typeof ContentAssetsModule> {
  return [ContentAssetsModule];
}
