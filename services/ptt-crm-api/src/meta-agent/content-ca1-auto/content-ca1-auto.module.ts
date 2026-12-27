import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../../staff-auth/staff-auth.module';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentCa1AutoController } from './content-ca1-auto.controller';
import { contentCa1AutoEnabled } from './content-ca1-auto.rules';
import { ContentCa1AutoService } from './content-ca1-auto.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [ContentCa1AutoController],
  providers: [ContentCa1AutoService, MetaPrincipalService, StaffOnlyGuard],
})
export class ContentCa1AutoModule {}

/** Flag off at boot: the module is not loaded, so the routes are a plain 404. */
export function contentCa1AutoImports(): Array<typeof ContentCa1AutoModule> {
  return contentCa1AutoEnabled() ? [ContentCa1AutoModule] : [];
}
