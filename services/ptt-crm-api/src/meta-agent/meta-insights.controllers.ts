import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { PortalJwtGuard, PortalUser } from '../portal/portal-jwt.guard';
import type { PortalJwtPayload } from '../portal/portal-jwt.util';
import { StaffUser } from '../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { MetaInsightsService } from './meta-insights.service';
import { PortalAgentSummaryService } from './portal-agent-summary.service';
import { StaffOnlyGuard } from './staff-only.guard';

type Staff = StaffJwtPayload | undefined;
type Filter = { client_id?: string; kind?: string };

/**
 * C21 staff routes (paths PROPOSED, Q-N10). Staff session only; caps, tenant and client scope come from
 * the server. Every route reads; the chat POST answers from a mock model and stores nothing.
 */
@Controller('api/v1/meta-agent')
@UseGuards(StaffOnlyGuard)
export class MetaInsightsController {
  constructor(private readonly insights: MetaInsightsService) {}

  @Get('trust')
  trust(@StaffUser() staff: Staff, @Query() query: Filter) {
    return this.insights.trust(staff, query ?? {});
  }

  @Get('shadow')
  shadow(@StaffUser() staff: Staff, @Query() query: Filter) {
    return this.insights.shadow(staff, query ?? {});
  }

  @Get('backtest')
  backtest(@StaffUser() staff: Staff, @Query() query: Filter) {
    return this.insights.backtest(staff, query ?? {});
  }

  @Get('agent-health')
  agentHealth(@StaffUser() staff: Staff) {
    return this.insights.agentHealth(staff);
  }

  @Get('chat')
  chatInfo(@StaffUser() staff: Staff) {
    return this.insights.chatInfo(staff);
  }

  @Post('chat')
  chatAsk(@StaffUser() staff: Staff, @Body() body: { question?: string; client_id?: string }) {
    return this.insights.chatAsk(staff, body ?? {});
  }

  @Get('memory')
  memory(@StaffUser() staff: Staff, @Query() query: Filter) {
    return this.insights.memory(staff, query ?? {});
  }

  @Get('reports/client')
  clientReport(@StaffUser() staff: Staff, @Query() query: Filter) {
    return this.insights.clientReport(staff, query ?? {});
  }

  @Get('dashboard-card')
  dashboardCard(@StaffUser() staff: Staff) {
    return this.insights.dashboardCard(staff);
  }
}

/** Portal: the signed-in client only. */
@Controller('api/v1/portal/meta')
@UseGuards(PortalJwtGuard)
export class PortalAgentSummaryController {
  constructor(private readonly summary: PortalAgentSummaryService) {}

  @Get('agent-summary')
  get(@PortalUser() user: PortalJwtPayload) {
    return this.summary.summary(user);
  }
}
