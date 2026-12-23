import { Body, Controller, Get, HttpException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { StaffUser } from '../../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentComplianceService } from './content-compliance.service';

type Body_ = Record<string, unknown>;

/** E4 routes. Flag off answers 404 before the principal is resolved. */
@Controller('api/v1/meta-agent/content-compliance')
@UseGuards(StaffOnlyGuard)
export class ContentComplianceController {
  constructor(private readonly compliance: ContentComplianceService) {}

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

  @Post('items/:id/check')
  check(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.compliance.check(staff, id, body ?? {}));
  }

  @Get('items/:id/history')
  history(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Query() query: Body_) {
    return this.answer(this.compliance.history(staff, id, query));
  }

  @Get('items/:id')
  latest(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Query() query: Body_) {
    return this.answer(this.compliance.latest(staff, id, query));
  }
}
