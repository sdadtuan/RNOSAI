import { Body, Controller, Get, HttpException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { StaffUser } from '../../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentCa1AutoService } from './content-ca1-auto.service';

type Body_ = Record<string, unknown>;

/** E11 staff routes. Flag off answers 404 before the principal is resolved. */
@Controller('api/v1/meta-agent/content-ca1-auto')
@UseGuards(StaffOnlyGuard)
export class ContentCa1AutoController {
  constructor(private readonly auto: ContentCa1AutoService) {}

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
    return this.answer(this.auto.me(staff));
  }

  @Get('log')
  log(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.auto.log(staff, query ?? {}));
  }

  @Get('trust-scores')
  trust(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.auto.trust(staff, query ?? {}));
  }

  @Get('jobs')
  jobs(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.auto.jobs(staff, query ?? {}));
  }

  @Post('trust-scores/:id/reenable')
  reenable(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.auto.reenable(staff, id, body ?? {}));
  }

  @Post('jobs/:id/quick-takedown')
  takedown(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.auto.takedown(staff, id, body ?? {}));
  }

  @Post('jobs/:id/cancel')
  cancel(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.auto.cancel(staff, id, body ?? {}));
  }
}
