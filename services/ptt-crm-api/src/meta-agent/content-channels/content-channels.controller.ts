import { Body, Controller, Get, HttpException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { StaffUser } from '../../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentChannelsService } from './content-channels.service';

type Body_ = Record<string, unknown>;

/** E7 staff routes. Flag off answers 404 before the principal is resolved. */
@Controller('api/v1/meta-agent/content-channels')
@UseGuards(StaffOnlyGuard)
export class ContentChannelsController {
  constructor(private readonly channels: ContentChannelsService) {}

  private async answer(work: Promise<unknown>): Promise<unknown> {
    try {
      return await work;
    } catch (error) {
      if (error instanceof HttpException) {
        const body = error.getResponse();
        const code = typeof body === 'object' && body && 'error' in body ? (body as { error: string }).error : 'error';
        throw new HttpException({ ok: false, error: code }, error.getStatus());
      }
      throw error;
    }
  }

  @Get()
  list(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.channels.list(staff, query ?? {}));
  }

  @Get('me')
  me(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.answer(this.channels.me(staff));
  }

  @Get('targets/:id')
  detail(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Query() query: Body_) {
    return this.answer(this.channels.detail(staff, id, query ?? {}));
  }

  @Post('connections')
  register(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.channels.register(staff, body ?? {}));
  }

  @Post('connections/:id/disconnect')
  disconnectConnection(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string) {
    return this.answer(this.channels.disconnectConnection(staff, id));
  }

  @Post('targets')
  connectTarget(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.channels.connectTarget(staff, body ?? {}));
  }

  @Post('targets/:id/refresh')
  refresh(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string) {
    return this.answer(this.channels.refresh(staff, id));
  }

  @Post('targets/:id/disconnect')
  disconnectTarget(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string) {
    return this.answer(this.channels.disconnectTarget(staff, id));
  }
}
