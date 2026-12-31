import { Body, Controller, Get, Param, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { StaffOnlyGuard } from '../meta-agent/staff-only.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { FeatureFlagsService, type FlagWriteBody } from './feature-flags.service';

@Controller('api/v1/feature-flags')
@UseGuards(StaffOnlyGuard)
export class FeatureFlagsController {
  constructor(private readonly flags: FeatureFlagsService) {}

  private staff(req: Request & { staffUser?: StaffJwtPayload }): StaffJwtPayload | undefined {
    return req.staffUser;
  }

  @Get('effective')
  effective(@Req() req: Request & { staffUser?: StaffJwtPayload }) {
    return this.flags.effective(this.staff(req));
  }

  @Get('audit')
  audit(@Req() req: Request & { staffUser?: StaffJwtPayload }, @Query('flag') flag?: string) {
    return this.flags.audit(this.staff(req), flag);
  }

  @Get()
  list(@Req() req: Request & { staffUser?: StaffJwtPayload }) {
    return this.flags.list(this.staff(req));
  }

  @Put(':name')
  write(
    @Req() req: Request & { staffUser?: StaffJwtPayload },
    @Param('name') name: string,
    @Body() body: FlagWriteBody,
  ) {
    return this.flags.write(this.staff(req), name, body ?? {});
  }
}
