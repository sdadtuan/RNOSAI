const { Controller, Get, Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');

class StudioHealthController {
  health() {
    return { ok: true, service: 'nest-studio' };
  }
}

Controller('health')(StudioHealthController);
Get()(
  StudioHealthController.prototype,
  'health',
  Object.getOwnPropertyDescriptor(StudioHealthController.prototype, 'health'),
);

class PublicBrandController {
  brand() {
    return {
      logo_url: 'http://127.0.0.1:3200/icons/icon.svg',
      hero_url: 'http://127.0.0.1:3200/icons/icon.svg',
      updated_at: '2026-12-15T00:00:00.000Z',
    };
  }
}

Controller('api/v1/public')(PublicBrandController);
Get('brand')(
  PublicBrandController.prototype,
  'brand',
  Object.getOwnPropertyDescriptor(PublicBrandController.prototype, 'brand'),
);

class StudioRootModule {}
Module({ controllers: [StudioHealthController, PublicBrandController] })(StudioRootModule);

NestFactory.create(StudioRootModule).then((app) => {
  app.enableCors();
  return app.listen(process.env.STUDIO_NEST_PORT || 3001);
});
