import { Body, Controller, Get, HttpException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { StaffUser } from '../../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentInsightsService } from './content-insights.service';

type Body_ = Record<string, unknown>;

/** E10 staff routes. Flag off answers 404 before the principal is resolved. */
@Controller('api/v1/meta-agent/content-insights')
@UseGuards(StaffOnlyGuard)
export class ContentInsightsController {
  constructor(private readonly insights: ContentInsightsService) {}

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

  @Get('me')
  me(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.answer(this.insights.me(staff));
  }

  @Get('posts')
  posts(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.insights.posts(staff, query ?? {}));
  }

  @Get('ranking')
  ranking(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.insights.ranking(staff, query ?? {}));
  }

  @Get('boost-proposals')
  proposals(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.insights.proposals(staff, query ?? {}));
  }

  @Post('boost-proposals/:id/confirm')
  confirm(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.insights.confirm(staff, id, body ?? {}));
  }

  @Post('boost-proposals/:id/reject')
  reject(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.insights.reject(staff, id, body ?? {}));
  }

  @Post('boost-proposals/:id/cancel')
  cancel(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.insights.cancel(staff, id, body ?? {}));
  }

  @Get('report/weekly')
  weekly(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.insights.weekly(staff, query ?? {}));
  }
}
