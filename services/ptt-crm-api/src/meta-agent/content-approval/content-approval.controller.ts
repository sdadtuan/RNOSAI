import { Body, Controller, Get, HttpException, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { StaffUser } from '../../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentApprovalService } from './content-approval.service';

type Body_ = Record<string, unknown>;

/** E6 staff routes. Flag off answers 404 before the principal is resolved. */
@Controller('api/v1/meta-agent/content-approvals')
@UseGuards(StaffOnlyGuard)
export class ContentApprovalController {
  constructor(private readonly approvals: ContentApprovalService) {}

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
  queue(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.approvals.queue(staff, query ?? {}));
  }

  @Get('me')
  me(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.answer(this.approvals.me(staff));
  }

  @Get('delegations')
  delegations(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.approvals.delegations(staff, query ?? {}));
  }

  @Get('templates')
  templates(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.approvals.templates(staff, query ?? {}));
  }

  @Get('crisis')
  crisis(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.approvals.crisis(staff, query ?? {}));
  }

  @Get('calendar')
  calendar(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.answer(this.approvals.calendar(staff));
  }

  @Post('calendar')
  saveCalendar(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.approvals.saveCalendar(staff, body ?? {}));
  }

  @Post('holidays')
  holiday(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.approvals.holiday(staff, body ?? {}));
  }

  @Post('holidays/delete')
  deleteHoliday(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.approvals.deleteHoliday(staff, body ?? {}));
  }

  @Post('submit')
  submit(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.approvals.submit(staff, body ?? {}));
  }

  @Post('raise-level')
  raiseLevel(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.approvals.raiseLevel(staff, body ?? {}));
  }

  @Post('expedite')
  expedite(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.approvals.expedite(staff, body ?? {}));
  }

  @Post('delegations')
  delegation(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.approvals.delegation(staff, body ?? {}));
  }

  @Post('delegations/:id/revoke')
  revoke(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.approvals.revoke(staff, id, body ?? {}));
  }

  @Post('crisis/enable')
  crisisEnable(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.approvals.crisisEnable(staff, body ?? {}));
  }

  @Post('crisis/reopen')
  crisisReopen(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.approvals.crisisReopen(staff, body ?? {}));
  }

  @Post('templates/approve')
  approveTemplate(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.approvals.approveTemplate(staff, body ?? {}));
  }

  @Get(':id/assets/:assetId')
  async asset(
    @StaffUser() staff: StaffJwtPayload | undefined,
    @Param('id') id: string,
    @Param('assetId') assetId: string,
    @Query() query: Body_,
    @Res() res: Response,
  ) {
    try {
      const reply = (await this.approvals.asset(staff, id, assetId, query ?? {})) as {
        asset?: { mime?: string; file_b64?: string };
      };
      const bytes = Buffer.from(String(reply.asset?.file_b64 ?? ''), 'base64');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', reply.asset?.mime || 'application/octet-stream');
      res.status(200).send(bytes);
    } catch (error) {
      if (error instanceof HttpException) {
        const body = error.getResponse();
        const code = typeof body === 'object' && body && 'error' in body ? (body as { error: string }).error : 'error';
        res.status(error.getStatus()).json({ ok: false, error: code });
        return;
      }
      throw error;
    }
  }

  @Get(':id')
  detail(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Query() query: Body_) {
    return this.answer(this.approvals.detail(staff, id, query ?? {}));
  }

  @Post(':id/decide')
  decide(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.approvals.decide(staff, id, body ?? {}));
  }

  @Post(':id/expedite-confirm')
  confirm(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.approvals.confirmExpedite(staff, id, body ?? {}));
  }

  @Post(':id/export')
  exportPackage(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.approvals.exportPackage(staff, id, body ?? {}));
  }
}
