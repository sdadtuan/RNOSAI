import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AppConfigService } from './config/app-config.service';
import { mountJsonBody } from './http/json-body';
import { initSentry } from './observability/sentry.init';

async function bootstrap(): Promise<void> {
  initSentry('ptt-crm-api');
  const app = await NestFactory.create(AppModule, { logger: ['log', 'warn', 'error'], bodyParser: false });
  const config = app.get(AppConfigService);
  const origins = [
    ...new Set([...config.portalCorsOrigins, ...config.opsCorsOrigins, ...config.gtmCorsOrigins]),
  ];
  if (origins.length > 0) {
    app.enableCors({
      origin: origins,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-PTT-Internal-Key',
        'X-PTT-Actor',
        'X-Correlation-Id',
        'X-Request-Id',
        'X-Automation-Timestamp',
        'X-Automation-Signature',
      ],
    });
  }
  mountJsonBody(app);
  await app.listen(config.port, '0.0.0.0');
}

void bootstrap();
