import 'reflect-metadata';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

@Controller('health')
class StudioHealthController {
  @Get()
  health(): { ok: true; service: string } {
    return { ok: true, service: 'nest-studio' };
  }
}

@Module({ controllers: [StudioHealthController] })
class StudioRootModule {}

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(StudioRootModule);
  app.enableCors();
  await app.listen(process.env.STUDIO_NEST_PORT ?? 3001);
}

void bootstrap();
