import {BadRequestException, Body, Controller, Get, HttpCode, HttpException, HttpStatus, Param, ParseIntPipe, Post, Req, Res, UseGuards, Query } from '@nestjs/common';
import { Request, Response } from 'express';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffLeadsViewGuard } from '../leads/guards/staff-leads-view.guard';
import { ServiceDeliveryNestGuard } from './guards/service-delivery-nest.guard';
import { ImplTaskService } from './impl-task.service';

@Controller('api/v1/impl/tasks')
@UseGuards(ServiceDeliveryNestGuard, StaffOrInternalKeyGuard)
export class ImplTaskController {
  constructor(private readonly tasks: ImplTaskService) {}

  private fail(err: unknown): never {
    if (err instanceof HttpException) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new HttpException({ error: msg, message: msg }, HttpStatus.BAD_REQUEST);
  }

  @Get('mine')
  @UseGuards(StaffLeadsViewGuard)
  async mine(@Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' }) {
    try {
      return await this.tasks.mine(req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':taskId/accept')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffLeadsViewGuard)
  async accept(
    @Param('taskId', ParseIntPipe) taskId: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.tasks.accept(taskId, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':taskId/logs')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffLeadsViewGuard)
  async logs(
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() body: Record<string, unknown>,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.tasks.addLog(taskId, body as never, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':taskId/submit')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffLeadsViewGuard)
  async submit(
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() body: Record<string, unknown>,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.tasks.submit(taskId, body as never, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Get(':taskId/submissions/:sid/files/:index')
  @UseGuards(StaffLeadsViewGuard)
  async file(
    @Param('taskId', ParseIntPipe) taskId: number,
    @Param('sid', ParseIntPipe) submissionId: number,
    @Param('index', ParseIntPipe) index: number,
    @Query('download') download: string | undefined,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
    @Res() res: Response,
  ) {
    try {
      await this.tasks.streamAttachment(taskId, submissionId, index, req.staffUser, req.staffAuthVia === 'internal', res, download === '1' || download === 'true');
    } catch (err) {
      if (res.headersSent) return;
      const status = err instanceof HttpException ? err.getStatus() : HttpStatus.BAD_REQUEST;
      const body = err instanceof HttpException ? err.getResponse() : { message: 'Không tải được tệp.' };
      res.status(status).json(typeof body === 'string' ? { message: body } : body);
    }
  }

  @Post(':taskId/submissions/:sid/review')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffLeadsViewGuard)
  async review(
    @Param('taskId', ParseIntPipe) taskId: number,
    @Param('sid', ParseIntPipe) submissionId: number,
    @Body() body: { decision?: string; reason?: string },
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      const decision = body.decision === 'accept' || body.decision === 'return' ? body.decision : null;
      if (!decision) throw new BadRequestException('decision không hợp lệ.');
      return await this.tasks.review(taskId, submissionId, decision, body.reason, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':taskId/reassign')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffLeadsViewGuard)
  async reassign(
    @Param('taskId', ParseIntPipe) taskId: number,
    @Body() body: { assignee_staff_id?: number; reason?: string },
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      const targetId = Number(body?.assignee_staff_id ?? 0);
      return await this.tasks.reassign(taskId, targetId, body?.reason, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }
}