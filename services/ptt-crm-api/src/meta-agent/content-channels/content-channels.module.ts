import { Module } from '@nestjs/common';
import { StaffAuthModule } from '../../staff-auth/staff-auth.module';
import { MetaPrincipalService } from '../meta-principal.service';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentChannelsController } from './content-channels.controller';
import { contentChannelConnectEnabled } from './content-channels.rules';
import { ContentChannelsService } from './content-channels.service';

@Module({
  imports: [StaffAuthModule],
  controllers: [ContentChannelsController],
  providers: [ContentChannelsService, MetaPrincipalService, StaffOnlyGuard],
})
export class ContentChannelsModule {}

/** Flag off at boot: the module is not loaded, so the routes are a plain 404. */
export function contentChannelsImports(): Array<typeof ContentChannelsModule> {
  return contentChannelConnectEnabled() ? [ContentChannelsModule] : [];
}
