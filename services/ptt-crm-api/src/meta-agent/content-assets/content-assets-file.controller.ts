import { Controller, Get, Header, NotFoundException, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ContentAssetsFileService } from './content-assets-file.service';

@Controller('api/v1/meta-agent/content-assets')
export class ContentAssetsFileController {
  constructor(private readonly files: ContentAssetsFileService) {}

  @Get('file')
  @Header('X-Content-Type-Options', 'nosniff')
  async file(@Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    try {
      const opened = await this.files.open(query ?? {});
      res.setHeader('Content-Type', opened.mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).send(opened.bytes);
    } catch (error) {
      if (error instanceof NotFoundException) {
        res.status(404).json({ ok: false, error: 'not_found' });
        return;
      }
      res.status(404).json({ ok: false, error: 'not_found' });
    }
  }
}
