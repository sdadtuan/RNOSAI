import { Body, Controller, Get, HttpException, Param, Post, UseGuards } from '@nestjs/common';
import { StaffUser } from '../../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentSafetyService } from './content-safety.service';

type Body_ = Record<string, unknown>;

/** E9 staff routes. Flag off answers 404 before the principal is resolved. */
@Controller('api/v1/meta-agent/content-safety')
@UseGuards(StaffOnlyGuard)
export class ContentSafetyController {
  constructor(private readonly safety: ContentSafetyService) {}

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
    return this.answer(this.safety.me(staff));
  }

  @Get('kill-switches')
  listKills(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.answer(this.safety.listKills(staff));
  }

  @Post('kill-switches/activate')
  activate(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.safety.activate(staff, body ?? {}));
  }

  @Post('kill-switches/deactivate')
  deactivate(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.safety.deactivate(staff, body ?? {}));
  }

  @Get('kill-switches/report')
  report(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.answer(this.safety.report(staff));
  }

  @Get('breakers')
  breakers(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.answer(this.safety.breakers(staff));
  }

  @Post('breakers/reset')
  resetBreaker(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.safety.resetBreaker(staff, body ?? {}));
  }

  @Get('post-requests')
  listRequests(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.answer(this.safety.listRequests(staff));
  }

  @Post('post-requests')
  createRequest(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.safety.createRequest(staff, body ?? {}));
  }

  @Post('post-requests/:id/approve')
  approve(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.safety.decide(staff, id, 'approve', body ?? {}));
  }

  @Post('post-requests/:id/reject')
  reject(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.safety.decide(staff, id, 'reject', body ?? {}));
  }

  @Post('post-requests/:id/execute')
  execute(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string) {
    return this.answer(this.safety.execute(staff, id));
  }

  @Post('post-requests/:id/cancel')
  cancel(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string) {
    return this.answer(this.safety.cancel(staff, id));
  }
}
