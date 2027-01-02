import { Body, Controller, Get, HttpException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { StaffUser } from '../../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { StaffOnlyGuard } from '../staff-only.guard';
import { ContentGenerationService } from './content-generation.service';

type Body_ = Record<string, unknown>;

/** E3 routes. Flag off answers 404 before the principal is resolved. Writes need content_calendar:manage. */
@Controller('api/v1/meta-agent/content-generation')
@UseGuards(StaffOnlyGuard)
export class ContentGenerationController {
  constructor(private readonly generation: ContentGenerationService) {}

  private async answer(work: Promise<unknown>): Promise<unknown> {
    try {
      return await work;
    } catch (error) {
      if (error instanceof HttpException) {
        const body = error.getResponse();
        const code = typeof body === 'object' && body && 'error' in body ? (body as { error: string }).error : 'error';
        const generatedAt = code === 'already_generated' ? (body as { generated_at?: unknown }).generated_at : undefined;
        throw new HttpException(
          { ok: false, error: code, ...(typeof generatedAt === 'string' ? { generated_at: generatedAt } : {}) },
          error.getStatus(),
        );
      }
      throw error;
    }
  }

  @Post('briefs')
  brief(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: Body_) {
    return this.answer(this.generation.createBrief(staff, body ?? {}));
  }

  @Get('items')
  list(@StaffUser() staff: StaffJwtPayload | undefined, @Query() query: Body_) {
    return this.answer(this.generation.listItems(staff, query));
  }

  @Get('items/:id')
  one(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Query() query: Body_) {
    return this.answer(this.generation.getItem(staff, id, query));
  }

  @Post('items/:id/caption')
  caption(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.generation.generateCaption(staff, id, body ?? {}));
  }

  @Post('items/:id/reels')
  reels(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.generation.generateReels(staff, id, body ?? {}));
  }

  @Post('items/:id/variants')
  variants(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.generation.generateVariant(staff, id, body ?? {}));
  }

  @Post('items/:id/draft')
  draft(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.generation.updateDraft(staff, id, body ?? {}));
  }

  @Post('items/:id/verify')
  verify(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string, @Body() body: Body_) {
    return this.answer(this.generation.verify(staff, id, body ?? {}));
  }
}
