import { Body, Controller, Get, HttpException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { StaffUser } from '../../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentPublishService } from './content-publish.service';

type Body_ = Record<string, unknown>;

/** E8 staff routes. Flag off answers 404 before the principal is resolved. */
@Controller('api/v1/meta-agent/content-publish')
@UseGuards(StaffOnlyGuard)
export class ContentPublishController {
  constructor(private readonly publish: ContentPublishService) {}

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

  @Get('jobs')
  list(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.publish.list(staff, query ?? {}));
  }

  @Get('me')
  me(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.answer(this.publish.me(staff));
  }

  @Get('jobs/:id')
  detail(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Query() query: Body_) {
    return this.answer(this.publish.detail(staff, id, query ?? {}));
  }

  @Post('jobs')
  enqueue(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.publish.enqueue(staff, body ?? {}));
  }

  @Post('jobs/:id/cancel')
  cancel(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.publish.cancel(staff, id, body ?? {}));
  }

  @Post('jobs/:id/reschedule')
  reschedule(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.publish.reschedule(staff, id, body ?? {}));
  }

  @Post('jobs/:id/retry')
  retry(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string) {
    return this.answer(this.publish.retry(staff, id));
  }

  @Post('jobs/:id/confirm-disclosure')
  confirmDisclosure(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string) {
    return this.answer(this.publish.confirmDisclosure(staff, id));
  }
}
