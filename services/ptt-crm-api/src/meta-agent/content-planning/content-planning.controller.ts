import {
  ArgumentsHost,
  Body,
  Catch,
  Controller,
  Delete,
  ExceptionFilter,
  Get,
  HttpException,
  Param,
  Patch,
  Post,
  Query,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { StaffUser } from '../../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { StaffOnlyGuard } from '../staff-only.guard';
import { PlanningError } from './content-planning.rules';
import { ContentPlanningService } from './content-planning.service';

/** Rule refusals answer with their own status and a stable error code; anything else keeps Nest's handling. */
@Catch(PlanningError)
export class ContentPlanningErrorFilter implements ExceptionFilter {
  catch(error: PlanningError, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    response.status(error.status).json({ ok: false, error: error.code, ...(error.detail ? { detail: error.detail } : {}) });
  }
}

type Body_ = Record<string, unknown>;

/**
 * Content Agent E2 routes. Caps, tenant and client scope come from the server; a flag that is off answers 404
 * content_planning_disabled before anything else runs. The approver of a slot is the signed-in user, never a body field.
 */
@Controller('api/v1/meta-agent/content')
@UseGuards(StaffOnlyGuard)
@UseFilters(ContentPlanningErrorFilter)
export class ContentPlanningController {
  constructor(private readonly planning: ContentPlanningService) {}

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

  @Get('clients')
  clients(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.answer(this.planning.listClients(staff));
  }

  @Get('pillars')
  listPillars(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.planning.listPillars(staff, query));
  }

  @Post('pillars')
  createPillar(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.planning.createPillar(staff, body ?? {}));
  }

  @Patch('pillars/:id')
  updatePillar(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.planning.updatePillar(staff, id, body ?? {}));
  }

  @Post('pillars/:id/archive')
  archivePillar(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.planning.archivePillar(staff, id, body ?? {}));
  }

  @Get('campaigns')
  campaigns(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.planning.listCampaigns(staff, query));
  }

  @Get('calendar')
  listCalendar(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.planning.listCalendar(staff, query));
  }

  @Post('calendar')
  createSlot(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.planning.createSlot(staff, body ?? {}));
  }

  @Post('calendar/propose')
  propose(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.planning.proposeCalendar(staff, body ?? {}));
  }

  @Post('calendar/approve')
  approve(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.planning.approveCalendar(staff, body ?? {}));
  }

  @Patch('calendar/:id')
  updateSlot(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.planning.updateSlot(staff, id, body ?? {}));
  }

  @Delete('calendar/:id')
  deleteSlot(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Query() query: Body_) {
    return this.answer(this.planning.deleteSlot(staff, id, query));
  }

  @Get('templates')
  listTemplates(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.planning.listTemplates(staff, query));
  }

  @Post('templates')
  createTemplate(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.planning.createTemplate(staff, body ?? {}));
  }

  @Patch('templates/:id')
  updateTemplate(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.planning.updateTemplate(staff, id, body ?? {}));
  }

  @Post('templates/:id/archive')
  archiveTemplate(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.planning.archiveTemplate(staff, id, body ?? {}));
  }
}
