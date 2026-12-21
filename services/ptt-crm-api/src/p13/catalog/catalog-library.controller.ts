import { Body, Controller, ForbiddenException, Get, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { StaffJwtOrInternalKeyStrictGuard } from '../../staff-auth/staff-jwt-or-internal-key-strict.guard';
import { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { P13PricingLibraryManageGuard, P13PricingLibraryViewGuard } from './catalog-library.guard';
import { P13EnabledGuard } from '../p13-enabled.guard';
import {
  P13CatalogLibraryService,
  type LibraryConfigPatch,
  type LibraryItemPatch,
  type LibraryRolePatch,
} from './catalog-library.service';

type StaffRequest = Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' };

function actorOf(req: StaffRequest): string {
  return req.staffUser?.email || req.staffUser?.sub || 'internal';
}

@Controller('api/crm/p13/pricing-library')
@UseGuards(P13EnabledGuard, StaffJwtOrInternalKeyStrictGuard)
export class P13CatalogLibraryController {
  constructor(
    private readonly library: P13CatalogLibraryService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  @Get('items')
  @UseGuards(P13PricingLibraryViewGuard)
  async items(@Query('q') q: string | undefined, @Query('group') group: string | undefined, @Req() req: StaffRequest) {
    const access = await this.access(req);
    return this.library.listItems({ q, group }, access.money);
  }

  @Get('roles')
  @UseGuards(P13PricingLibraryViewGuard)
  async roles(@Req() req: StaffRequest) {
    const access = await this.access(req);
    return this.library.listRoles(access.money);
  }

  @Get('settings')
  @UseGuards(P13PricingLibraryViewGuard)
  async settings(@Req() req: StaffRequest) {
    const access = await this.access(req);
    return this.library.getConfig(access.money);
  }

  @Patch('items')
  @UseGuards(P13PricingLibraryManageGuard)
  async patchItem(@Body() body: LibraryItemPatch & { code: string }, @Req() req: StaffRequest) {
    const access = await this.access(req);
    const code = String(body.code ?? '').trim().toUpperCase();
    if (!code) throw new ForbiddenException({ error: 'code_required' });
    const { code: _drop, ...patch } = body;
    return this.library.patchItem(code, patch, actorOf(req), access.money);
  }

  @Patch('roles')
  @UseGuards(P13PricingLibraryManageGuard)
  async patchRole(@Body() body: LibraryRolePatch & { role_id: string }, @Req() req: StaffRequest) {
    const access = await this.access(req);
    const role_id = String(body.role_id ?? '').trim().toUpperCase();
    const { role_id: _drop, ...patch } = body;
    return this.library.patchRole(role_id, patch, actorOf(req), access.money);
  }

  @Patch('settings')
  @UseGuards(P13PricingLibraryManageGuard)
  async patchSettings(@Body() body: LibraryConfigPatch, @Req() req: StaffRequest) {
    const access = await this.access(req);
    return this.library.patchConfig(body, actorOf(req), access.money);
  }

  @Post('import-xlsx')
  @UseGuards(P13PricingLibraryManageGuard)
  async importXlsx(@Body() body: { file_path?: string; dry_run?: boolean }, @Req() req: StaffRequest) {
    const access = await this.access(req);
    if (!access.money) throw new ForbiddenException({ error: 'pricing_forbidden' });
    const filePath = body.file_path || 'tmp/qa124/excel-review-20261123.xlsx';
    return this.library.importFromPath(filePath, {
      dryRun: body.dry_run === true,
      fileName: filePath.split(/[/\\]/).pop() || 'library.xlsx',
      actor: actorOf(req),
      libraryVersion: 'qa124-20261123',
    });
  }

  private async access(req: StaffRequest): Promise<{ money: boolean }> {
    if (!req.staffUser) return { money: false };
    const me = await this.staffAuth.me(req.staffUser);
    return { money: this.library.assertCanViewMoney(me.position_code) };
  }
}