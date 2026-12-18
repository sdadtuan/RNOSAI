import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { MetaPrincipalService } from './meta-principal.service';
import { MetaTenantRbacController } from './meta-tenant-rbac.controller';
import { MetaTenantRbacService } from './meta-tenant-rbac.service';
import { StaffOnlyGuard } from './staff-only.guard';

@Module({
  imports: [StaffAuthModule],
  controllers: [MetaTenantRbacController],
  providers: [MetaTenantRbacService, MetaPrincipalService, StaffOnlyGuard],
})
export class MetaTenantRbacModule {}
