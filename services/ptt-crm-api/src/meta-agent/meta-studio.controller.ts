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
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { PortalJwtGuard, PortalUser } from '../portal/portal-jwt.guard';
import type { PortalJwtPayload } from '../portal/portal-jwt.util';
import { VIEWER_READ_ONLY_MESSAGE } from '../portal/portal-viewer.util';
import { StaffUser } from '../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { MetaStudioService, type StudioReply } from './meta-studio.service';
import { StaffOnlyGuard } from './staff-only.guard';

const MESSAGES: Record<string, string> = {
  tenant_scope_denied: 'Tài khoản chưa được gán vào tenant nào, chưa xem được Meta Ads Agent.',
  tenant_ambiguous: 'Tài khoản đang thuộc nhiều tenant, hệ thống chưa chọn được tenant để hiển thị.',
  meta_studio_forbidden: 'Bạn chưa có quyền xem Meta Ads Agent.',
  client_scope_denied: 'Bạn không có quyền với khách này.',
  unknown_screen: 'Không có màn hình này.',
  studio_key_unset: 'Dịch vụ studio chưa được cấu hình. Báo quản trị hệ thống.',
  studio_rejected: 'Dịch vụ studio từ chối yêu cầu nội bộ. Báo quản trị hệ thống.',
  studio_unavailable: 'Không kết nối được dịch vụ studio. Thử lại sau.',
  studio_bad_response: 'Dịch vụ studio trả dữ liệu không đọc được.',
  account_disabled: 'Tài khoản đã bị khoá hoặc gỡ quyền.',
  viewer_read_only: VIEWER_READ_ONLY_MESSAGE,
  no_client_scope: 'Bạn chưa được phân công khách nào nên không thay đổi được dữ liệu.',
  client_required: 'Bạn phụ trách nhiều khách, hãy chọn khách (client_id) trước khi lưu.',
  tenant_invalid: 'Phiên không gắn với tenant hợp lệ.',
};
const SESSION_MESSAGE = 'Phiên đăng nhập đã hết hạn hoặc chưa đăng nhập. Vui lòng đăng nhập lại.';
const FORBIDDEN_MESSAGE = 'Bạn không có quyền thực hiện thao tác này.';

function codeOf(body: unknown, status: number): string {
  if (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') {
    return (body as { error: string }).error;
  }
  return status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'error';
}

function withMessage(status: number, body: unknown): Record<string, unknown> {
  const code = codeOf(body, status);
  const base = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const message =
    MESSAGES[code] ?? (status === 401 ? SESSION_MESSAGE : status === 403 && typeof base.message !== 'string' ? FORBIDDEN_MESSAGE : base.message);
  return message === undefined ? { ...base, error: code } : { ...base, error: code, message };
}

/** 401/403/404 from the guards and the service get a Vietnamese message and nothing else. */
@Catch(HttpException)
export class MetaStudioErrorFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost): void {
    const status = exception.getStatus();
    const raw = exception.getResponse();
    const res = host.switchToHttp().getResponse<Response>();
    const code = codeOf(raw, status);
    res.status(status).json(withMessage(status, { error: code }));
  }
}

function reply(res: Response, out: StudioReply): unknown {
  res.status(out.status);
  return out.status >= 400 ? withMessage(out.status, out.body) : out.body;
}

/** Portal KB: the signed-in client only. Declared before the staff controller so `portal-kb` never reaches `:screen`. */
@Controller('api/v1/meta-studio/portal-kb')
@UseGuards(PortalJwtGuard)
@UseFilters(MetaStudioErrorFilter)
export class PortalStudioController {
  constructor(private readonly studio: MetaStudioService) {}

  @Get()
  async list(@PortalUser() user: PortalJwtPayload, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.studio.forPortal(user, 'GET', null, undefined));
  }

  @Post()
  async create(@PortalUser() user: PortalJwtPayload, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.studio.forPortal(user, 'POST', null, body));
  }

  @Post(':id')
  async decide(@PortalUser() user: PortalJwtPayload, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.studio.forPortal(user, 'POST', id, body));
  }
}

/** GĐ1 staff screens: Bearer staff session only, no internal key, no trusted headers from the browser. */
@Controller('api/v1/meta-studio')
@UseGuards(StaffOnlyGuard)
@UseFilters(MetaStudioErrorFilter)
export class MetaStudioController {
  constructor(private readonly studio: MetaStudioService) {}

  @Get(':screen')
  async list(@StaffUser() staff: StaffJwtPayload | undefined, @Param('screen') screen: string, @Res({ passthrough: true }) res: Response) {
    return reply(res, await this.studio.forStaff(staff, 'GET', screen, null, undefined));
  }

  @Post(':screen')
  async mutate(
    @StaffUser() staff: StaffJwtPayload | undefined,
    @Param('screen') screen: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.studio.forStaff(staff, 'POST', screen, null, body));
  }

  @Post(':screen/:id')
  async decide(
    @StaffUser() staff: StaffJwtPayload | undefined,
    @Param('screen') screen: string,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return reply(res, await this.studio.forStaff(staff, 'POST', screen, id, body));
  }
}
