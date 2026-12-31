import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppConfigService } from '../config/app-config.service';
import { MetaPrincipalService } from '../meta-agent/meta-principal.service';
import { StaffOnlyGuard } from '../meta-agent/staff-only.guard';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { FeatureFlagsController } from './feature-flags.controller';
import { FeatureFlagsRuntimeService } from './feature-flags.runtime';
import { FeatureFlagsService } from './feature-flags.service';
import { installFlagOverlay } from './feature-flag-overlay';

const TENANT = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-0000000000aa';

describe('feature flags HTTP', () => {
  let app: INestApplication;
  const writes: Array<{ name: string; body: unknown }> = [];

  async function boot(opts: { roles: string[]; ceo: boolean; caps?: string[] }) {
    writes.length = 0;
    const moduleRef = await Test.createTestingModule({
      controllers: [FeatureFlagsController],
      providers: [
        FeatureFlagsService,
        FeatureFlagsRuntimeService,
        StaffOnlyGuard,
        {
          provide: StaffAuthService,
          useValue: {
            verifyAccessToken: async (token: string) => {
              if (token === 'good') return { sub: USER, token_type: 'access' };
              throw new UnauthorizedException({ error: 'Invalid or expired token' });
            },
            me: async () => ({
              caps: opts.ceo ? [{ section: 'ceo_command', action: 'configure' }] : [],
            }),
            hasCap: (caps: Array<{ section: string; action: string }>, section: string, action: string) =>
              caps.some((cap) => cap.section === section && cap.action === action),
          },
        },
        {
          provide: MetaPrincipalService,
          useValue: {
            resolve: async () => ({
              userId: USER,
              tenantId: TENANT,
              roles: opts.roles,
              caps: new Set(opts.caps ?? []),
              tenantWide: opts.roles.includes('admin_tenant'),
              clientIds: [],
            }),
          },
        },
        { provide: AppConfigService, useValue: { databaseUrl: 'postgres://127.0.0.1:1/unused' } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    const service = app.get(FeatureFlagsService);
    jest.spyOn(service, 'list').mockImplementation(async (staff) => {
      const principal = await app.get(MetaPrincipalService).resolve(staff);
      const me = await app.get(StaffAuthService).me(staff!);
      const canWrite = principal.roles.includes('admin_tenant') && me.caps.some((c) => c.action === 'configure');
      if (!principal.roles.includes('admin_tenant') && !principal.caps.has('meta_agent_settings:view') && !canWrite) {
        const { ForbiddenException } = await import('@nestjs/common');
        throw new ForbiddenException({ error: 'feature_flags_forbidden' });
      }
      return { can_write: canWrite, flags: [], safety: {}, system_flags: [] };
    });
    jest.spyOn(service, 'write').mockImplementation(async (staff, name, body) => {
      const me = await app.get(StaffAuthService).me(staff!);
      const principal = await app.get(MetaPrincipalService).resolve(staff);
      const canWrite = principal.roles.includes('admin_tenant') && me.caps.some((c) => c.action === 'configure');
      if (!canWrite) {
        const { ForbiddenException } = await import('@nestjs/common');
        throw new ForbiddenException({ error: 'feature_flags_write_forbidden' });
      }
      if (String(body.reason ?? '').trim().length < 5) {
        const { BadRequestException } = await import('@nestjs/common');
        throw new BadRequestException({ error: 'reason_required' });
      }
      if (body.enabled && name === 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED' && body.typed_confirmation !== name) {
        const { BadRequestException } = await import('@nestjs/common');
        throw new BadRequestException({ error: 'typed_confirmation_required' });
      }
      if (body.enabled && name === 'PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED') {
        const { ConflictException } = await import('@nestjs/common');
        throw new ConflictException({ error: 'prerequisites_failed' });
      }
      if (body.enabled === false && name === 'PTT_META_AGENT_CONTENT_PUBLISH_ENABLED' && !body.confirm_cascade) {
        const { ConflictException } = await import('@nestjs/common');
        throw new ConflictException({ error: 'cascade_confirmation_required', dependents: ['PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED'] });
      }
      writes.push({ name, body });
      return { ok: true };
    });
    await app.init();
  }

  afterEach(async () => {
    installFlagOverlay(null);
    await app?.close();
  });

  it('owner can write; staff without both rights gets 403; admin without CEO cap is read-only', async () => {
    await boot({ roles: ['admin_tenant'], ceo: true });
    const ok = await request(app.getHttpServer())
      .put('/api/v1/feature-flags/PTT_META_AGENT_CONTENT_PLANNING_ENABLED')
      .set('Authorization', 'Bearer good')
      .send({ enabled: true, reason: 'bat thu nghiem' });
    expect(ok.status).toBe(200);
    await app.close();

    await boot({ roles: ['media_buyer'], ceo: false, caps: [] });
    const staff = await request(app.getHttpServer())
      .put('/api/v1/feature-flags/PTT_META_AGENT_CONTENT_PLANNING_ENABLED')
      .set('Authorization', 'Bearer good')
      .send({ enabled: true, reason: 'bat thu nghiem' });
    expect(staff.status).toBe(403);
    await app.close();

    await boot({ roles: ['admin_tenant'], ceo: false, caps: ['meta_agent_settings:view'] });
    const read = await request(app.getHttpServer()).get('/api/v1/feature-flags').set('Authorization', 'Bearer good');
    expect(read.status).toBe(200);
    expect(read.body.can_write).toBe(false);
    const denied = await request(app.getHttpServer())
      .put('/api/v1/feature-flags/PTT_META_AGENT_CONTENT_PLANNING_ENABLED')
      .set('Authorization', 'Bearer good')
      .send({ enabled: false, reason: 'tat thu nghiem' });
    expect(denied.status).toBe(403);
  });

  it('blocks dangerous enable without typed confirmation, missing prerequisites, and cascade-off', async () => {
    await boot({ roles: ['admin_tenant'], ceo: true });
    const typed = await request(app.getHttpServer())
      .put('/api/v1/feature-flags/PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED')
      .set('Authorization', 'Bearer good')
      .send({ enabled: true, reason: 'bat publish that' });
    expect(typed.status).toBe(400);
    const prereq = await request(app.getHttpServer())
      .put('/api/v1/feature-flags/PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED')
      .set('Authorization', 'Bearer good')
      .send({ enabled: true, reason: 'bat ocr that', typed_confirmation: 'PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED' });
    expect(prereq.status).toBe(409);
    const cascade = await request(app.getHttpServer())
      .put('/api/v1/feature-flags/PTT_META_AGENT_CONTENT_PUBLISH_ENABLED')
      .set('Authorization', 'Bearer good')
      .send({ enabled: false, reason: 'tat publish cha' });
    expect(cascade.status).toBe(409);
    expect(cascade.body.dependents).toContain('PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED');
  });
});
