import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../../staff-auth/staff-auth.module';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentPublishController } from './content-publish.controller';
import { contentPublishEnabled } from './content-publish.rules';
import { ContentPublishService } from './content-publish.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [ContentPublishController],
  providers: [ContentPublishService, MetaPrincipalService, StaffOnlyGuard],
})
export class ContentPublishModule {}

/** Flag off at boot: the module is not loaded, so the routes are a plain 404. */
export function contentPublishImports(): Array<typeof ContentPublishModule> {
  return contentPublishEnabled() ? [ContentPublishModule] : [];
}
