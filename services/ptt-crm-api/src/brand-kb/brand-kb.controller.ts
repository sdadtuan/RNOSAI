import { Controller, Get, NotFoundException } from '@nestjs/common';
import { brandKbEnabled } from './brand-kb.util';

@Controller('api/v1/meta/brand-kb')
export class BrandKbController {
  @Get('claims')
  claims(): { ok: true; read_only: true } {
    if (!brandKbEnabled()) throw new NotFoundException({ error: 'brand_kb_disabled' });
    return { ok: true, read_only: true };
  }
}
