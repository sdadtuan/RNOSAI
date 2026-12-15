import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../staff-auth/staff-auth.module';
import { MetaTenantRbacController } from './meta-tenant-rbac.controller';
import { MetaTenantRbacService } from './meta-tenant-rbac.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [MetaTenantRbacController],
  providers: [MetaTenantRbacService],
})
export class MetaTenantRbacModule {}
