import { Body, Controller, Get, Put, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { StaffOnlyGuard } from '../meta-agent/staff-only.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { LlmProvidersService, type LlmSelectionWrite } from './llm-providers.service';

@Controller('api/v1/feature-flags/llm-providers')
@UseGuards(StaffOnlyGuard)
export class LlmProvidersController {
  constructor(private readonly providers: LlmProvidersService) {}

  private staff(req: Request & { staffUser?: StaffJwtPayload }): StaffJwtPayload | undefined {
    return req.staffUser;
  }

  @Get()
  list(@Req() req: Request & { staffUser?: StaffJwtPayload }) {
    return this.providers.list(this.staff(req));
  }

  @Put()
  write(@Req() req: Request & { staffUser?: StaffJwtPayload }, @Body() body: LlmSelectionWrite) {
    return this.providers.write(this.staff(req), body ?? {});
  }
}
