import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { AuditFullService } from './audit-full.service';
import { anyC20PageEnabled, MetaConsoleBase } from './meta-console.base';
import { AuditFullController, PreflightController, SettingsController } from './meta-console.controllers';
import { MetaPrincipalService } from './meta-principal.service';
import { PreflightService } from './preflight.service';
import { SettingsService } from './settings.service';
import { StaffOnlyGuard } from './staff-only.guard';

/** Settings, pre-flight and full audit pages (C20). Loaded only when at least one page flag is on. */
@Module({
  imports: [StaffAuthModule],
  controllers: [SettingsController, PreflightController, AuditFullController],
  providers: [MetaConsoleBase, MetaPrincipalService, StaffOnlyGuard, SettingsService, PreflightService, AuditFullService],
})
export class MetaConsoleModule {}

export function metaConsoleImports(): Array<typeof MetaConsoleModule> {
  return anyC20PageEnabled() ? [MetaConsoleModule] : [];
}
