import {
  ArgumentsHost,
  Body,
  Catch,
  Controller,
  ExceptionFilter,
  Get,
  HttpException,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { PortalJwtGuard, PortalUser } from '../portal/portal-jwt.guard';
import type { PortalJwtPayload } from '../portal/portal-jwt.util';
import { StaffUser } from '../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { MetaGd3Service, requestIdFrom, type Gd3Reply } from './meta-gd3.service';
import { StaffOnlyGuard } from './staff-only.guard';

type Staff = StaffJwtPayload | undefined;
type Q = Record<string, unknown>;

const MESSAGES: Record<string, string> = {
  tenant_scope_denied: 'Tài khoản chưa được gắn một tenant duy nhất. Liên hệ quản trị.',
  tenant_ambiguous: 'Tài khoản chưa được gắn một tenant duy nhất. Liên hệ quản trị.',
  role_forbidden: 'Vai trò của bạn không được làm thao tác này.',
  client_scope_denied: 'Khách này nằm ngoài phạm vi bạn được phân công.',
  not_found: 'Không tìm thấy mục trong phạm vi của bạn.',
  gd3_api_key_unset: 'Dịch vụ GĐ3 chưa được cấu hình. Báo quản trị hệ thống.',
  gd3_rejected: 'Dịch vụ GĐ3 từ chối yêu cầu nội bộ. Báo quản trị hệ thống.',
  gd3_unavailable: 'Không kết nối được dịch vụ GĐ3. Thử lại sau.',
};
const SESSION_MESSAGE = 'Phiên đăng nhập đã hết hạn hoặc chưa đăng nhập. Vui lòng đăng nhập lại.';

function codeOf(body: unknown, status: number): string {
  if (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') return (body as { error: string }).error;
  return status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : status === 404 ? 'not_found' : 'error';
}

function withMessage(status: number, body: unknown): Record<string, unknown> {
  const code = codeOf(body, status);
  const base = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const message = MESSAGES[code] ?? (status === 401 ? SESSION_MESSAGE : undefined);
  return message === undefined ? { ...base, error: code } : { ...base, error: code, message };
}

/** Guard and service exceptions: the code and a Vietnamese message only, plus the request id header. */
@Catch(HttpException)
export class MetaGd3ErrorFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost): void {
    const status = exception.getStatus();
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request & { gd3RequestId?: string }>();
    res.setHeader('X-Request-Id', req.gd3RequestId ?? requestIdFrom(req.headers['x-request-id']));
    res.status(status).json(withMessage(status, { error: codeOf(exception.getResponse(), status) }));
  }
}

function rid(req: Request & { gd3RequestId?: string }): string {
  req.gd3RequestId = req.gd3RequestId ?? requestIdFrom(req.headers['x-request-id']);
  return req.gd3RequestId;
}

function reply(res: Response, out: Gd3Reply): unknown {
  res.setHeader('X-Request-Id', out.requestId);
  res.setHeader('Cache-Control', 'no-store');
  res.status(out.status);
  return out.status >= 400 ? withMessage(out.status, out.body) : out.body;
}

const seg = (value: string) => encodeURIComponent(value);

/** CR list / detail / approve / edit-approve / reject / cancel / rollback / undo. The API never runs the executor. */
@Controller('api/v1/meta-agent/change-requests')
@UseGuards(StaffOnlyGuard)
@UseFilters(MetaGd3ErrorFilter)
export class Gd3CrController {
  constructor(private readonly gd3: MetaGd3Service) {}

  @Get()
  async list(@StaffUser() staff: Staff, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', '/change-requests', query, undefined, rid(req)));
  }

  @Get(':id')
  async detail(@StaffUser() staff: Staff, @Param('id') id: string, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', `/change-requests/${seg(id)}`, query, undefined, rid(req)));
  }

  @Post(':id/:action')
  async act(
    @StaffUser() staff: Staff,
    @Param('id') id: string,
    @Param('action') action: string,
    @Query() query: Q,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.gd3.staff(staff, 'POST', `/change-requests/${seg(id)}/${seg(action)}`, query, body, rid(req)));
  }
}

/** Effective policy (read only) and the L1 -> L2 / L3 ledger actions per ad account. */
@Controller('api/v1/meta-agent')
@UseGuards(StaffOnlyGuard)
@UseFilters(MetaGd3ErrorFilter)
export class Gd3AutonomyController {
  constructor(private readonly gd3: MetaGd3Service) {}

  @Get('policy/effective')
  async policy(@StaffUser() staff: Staff, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', '/policy/effective', query, undefined, rid(req)));
  }

  @Get('autonomy/accounts/:account/:view')
  async read(
    @StaffUser() staff: Staff,
    @Param('account') account: string,
    @Param('view') view: string,
    @Query() query: Q,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.gd3.staff(staff, 'GET', `/autonomy/accounts/${seg(account)}/${seg(view)}`, query, undefined, rid(req)));
  }

  @Post('autonomy/accounts/:account/promotions/:pending/confirm')
  async confirm(
    @StaffUser() staff: Staff,
    @Param('account') account: string,
    @Param('pending') pending: string,
    @Query() query: Q,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const path = `/autonomy/accounts/${seg(account)}/promotions/${seg(pending)}/confirm`;
    return reply(res, await this.gd3.staff(staff, 'POST', path, query, body, rid(req)));
  }

  @Post('autonomy/accounts/:account/:action')
  async act(
    @StaffUser() staff: Staff,
    @Param('account') account: string,
    @Param('action') action: string,
    @Query() query: Q,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.gd3.staff(staff, 'POST', `/autonomy/accounts/${seg(account)}/${seg(action)}`, query, body, rid(req)));
  }
}

/** Kill switches K1-K5 (K0 is not reachable here), breakers, GĐ3 audit and write-token metadata. */
@Controller('api/v1/meta-agent')
@UseGuards(StaffOnlyGuard)
@UseFilters(MetaGd3ErrorFilter)
export class Gd3RiskController {
  constructor(private readonly gd3: MetaGd3Service) {}

  @Get('kill-switches')
  async kills(@StaffUser() staff: Staff, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', '/kill-switches', query, undefined, rid(req)));
  }

  @Post('kill-switches/:action')
  async kill(
    @StaffUser() staff: Staff,
    @Param('action') action: string,
    @Query() query: Q,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.gd3.staff(staff, 'POST', `/kill-switches/${seg(action)}`, query, body, rid(req)));
  }

  @Get('breakers')
  async breakers(@StaffUser() staff: Staff, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', '/breakers', query, undefined, rid(req)));
  }

  @Post('breakers/reset')
  async reset(@StaffUser() staff: Staff, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', '/breakers/reset', query, body, rid(req)));
  }

  @Get('gd3-audit')
  async audit(@StaffUser() staff: Staff, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', '/audit', query, undefined, rid(req)));
  }

  @Get('tokens')
  async tokens(@StaffUser() staff: Staff, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', '/tokens', query, undefined, rid(req)));
  }

  @Get('tokens/:view')
  async tokenView(
    @StaffUser() staff: Staff,
    @Param('view') view: string,
    @Query() query: Q,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.gd3.staff(staff, 'GET', `/tokens/${seg(view)}`, query, undefined, rid(req)));
  }
}

/**
 * D11 draft campaigns (always PAUSED) and the creative upload check. Creating a draft only makes a change request;
 * nothing reaches Meta from this API (the executor does it after approval). No UI in D11.
 */
@Controller('api/v1/meta-agent')
@UseGuards(StaffOnlyGuard)
@UseFilters(MetaGd3ErrorFilter)
export class Gd3DraftController {
  constructor(private readonly gd3: MetaGd3Service) {}

  @Post('draft-campaigns')
  async create(@StaffUser() staff: Staff, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', '/draft-campaigns', query, body, rid(req)));
  }

  @Post('draft-campaigns/preflight')
  async preflight(@StaffUser() staff: Staff, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', '/draft-campaigns/preflight', query, body, rid(req)));
  }

  @Get('draft-campaigns/:id')
  async detail(@StaffUser() staff: Staff, @Param('id') id: string, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', `/draft-campaigns/${seg(id)}`, query, undefined, rid(req)));
  }

  @Post('creatives/upload')
  async upload(@StaffUser() staff: Staff, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', '/creatives/upload', query, body, rid(req)));
  }
}

/**
 * D12 A/B tests, audiences and the creative bandit. Every output is a proposal or a change request that people
 * approve; nothing reaches Meta from this API. No UI in D12.
 */
@Controller('api/v1/meta-agent')
@UseGuards(StaffOnlyGuard)
@UseFilters(MetaGd3ErrorFilter)
export class Gd3GrowthController {
  constructor(private readonly gd3: MetaGd3Service) {}

  @Post('experiments')
  async experimentCreate(@StaffUser() staff: Staff, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', '/experiments', query, body, rid(req)));
  }

  @Post('experiments/:id/start')
  async experimentStart(@StaffUser() staff: Staff, @Param('id') id: string, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', `/experiments/${seg(id)}/start`, query, body, rid(req)));
  }

  @Post('experiments/:id/stop')
  async experimentStop(@StaffUser() staff: Staff, @Param('id') id: string, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', `/experiments/${seg(id)}/stop`, query, body, rid(req)));
  }

  @Get('experiments/:id')
  async experimentDetail(@StaffUser() staff: Staff, @Param('id') id: string, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', `/experiments/${seg(id)}`, query, undefined, rid(req)));
  }

  @Get('experiments')
  async experimentList(@StaffUser() staff: Staff, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', '/experiments', query, undefined, rid(req)));
  }

  @Post('audiences/consents')
  async audienceConsent(@StaffUser() staff: Staff, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', '/audiences/consents', query, body, rid(req)));
  }

  @Post('audiences')
  async audienceCreate(@StaffUser() staff: Staff, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', '/audiences', query, body, rid(req)));
  }

  @Post('audiences/:id/refresh')
  async audienceRefresh(@StaffUser() staff: Staff, @Param('id') id: string, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', `/audiences/${seg(id)}/refresh`, query, body, rid(req)));
  }

  @Get('audiences/:id')
  async audienceDetail(@StaffUser() staff: Staff, @Param('id') id: string, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', `/audiences/${seg(id)}`, query, undefined, rid(req)));
  }

  @Get('audiences')
  async audienceList(@StaffUser() staff: Staff, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', '/audiences', query, undefined, rid(req)));
  }

  @Post('bandit/runs')
  async banditRun(@StaffUser() staff: Staff, @Query() query: Q, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'POST', '/bandit/runs', query, body, rid(req)));
  }

  @Get('bandit/runs/:id')
  async banditDetail(@StaffUser() staff: Staff, @Param('id') id: string, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.staff(staff, 'GET', `/bandit/runs/${seg(id)}`, query, undefined, rid(req)));
  }
}

/** Portal: executed changes of the signed-in client only, read only, no internal field. */
@Controller('api/v1/portal/meta')
@UseGuards(PortalJwtGuard)
@UseFilters(MetaGd3ErrorFilter)
export class Gd3PortalController {
  constructor(private readonly gd3: MetaGd3Service) {}

  @Get('changes')
  async changes(@PortalUser() user: PortalJwtPayload, @Query() query: Q, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.gd3.portal(user, '/portal/changes', query, rid(req)));
  }
}
