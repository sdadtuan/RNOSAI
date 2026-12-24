import { Body, Controller, Get, HttpCode, HttpException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { StaffUser } from '../../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentAssetsService } from './content-assets.service';

type Body_ = Record<string, unknown>;

@Controller('api/v1/meta-agent/content-assets')
@UseGuards(StaffOnlyGuard)
export class ContentAssetsController {
  constructor(private readonly assets: ContentAssetsService) {}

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

  @Post('jobs')
  @HttpCode(202)
  create(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.assets.createJob(staff, body ?? {}));
  }

  @Get('jobs/:id')
  job(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Query() query: Body_) {
    return this.answer(this.assets.getJob(staff, id, query));
  }

  @Post('import')
  importAsset(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.assets.importAsset(staff, body ?? {}));
  }

  @Get('items/:id')
  list(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Query() query: Body_) {
    return this.answer(this.assets.list(staff, id, query));
  }

  @Post(':id/crop')
  crop(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.assets.crop(staff, id, body ?? {}));
  }

  @Post(':id/select')
  select(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.assets.select(staff, id, body ?? {}));
  }

  @Post(':id/review')
  review(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.assets.review(staff, id, body ?? {}));
  }

  @Post(':id/signed-url')
  signed(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.assets.signedUrl(staff, id, body ?? {}));
  }

  @Get(':id/preview')
  preview(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Query() query: Body_) {
    return this.answer(this.assets.preview(staff, id, query));
  }
}
