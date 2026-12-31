import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import { FeatureFlagsRuntimeService } from '../../feature-flags/feature-flags.runtime';
import { withMetaTenantTransaction } from '../../meta-alerts/meta-tenant-scope';
import { assetGenerationEnabled } from './content-assets.rules';
import { verifyAssetSignature } from './content-assets.sign';

const TENANT_GUC = { alwaysTenant: true } as const;
const KEY = /^tenant\/[0-9a-f-]{36}\/client\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|jpeg|png|webp|mp4)$/;

/** Public download. Signature is checked before any database or file read. */
@Injectable()
export class ContentAssetsFileService {
  private pool: Pool | null = null;

  constructor(@Optional() private readonly runtime?: FeatureFlagsRuntimeService) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: process.env.DATABASE_URL });
    return this.pool;
  }

  async open(query: Record<string, unknown>): Promise<{ bytes: Buffer; mime: string }> {
    const tenantId = String(query.tenant_id ?? '');
    const clientId = String(query.client_id ?? '');
    const assetId = String(query.asset_id ?? '');
    const ok = verifyAssetSignature({
      tenantId,
      clientId,
      assetId,
      exp: String(query.exp ?? ''),
      sig: String(query.sig ?? ''),
    });
    if (!ok) throw new NotFoundException({ error: 'not_found' });
    if (this.runtime) {
      await this.runtime.primeTenant(tenantId);
      const enabled = this.runtime.runWithTenant(tenantId, () => assetGenerationEnabled());
      if (!enabled) throw new NotFoundException({ error: 'asset_generation_disabled' });
    } else if (!assetGenerationEnabled()) {
      throw new NotFoundException({ error: 'asset_generation_disabled' });
    }
    const row = await withMetaTenantTransaction(this.db, tenantId, async (client) => {
      const found = await client.query(
        `SELECT mime, storage_ref FROM content_assets
         WHERE tenant_id = $1::uuid AND client_id = $2::uuid AND id = $3::uuid AND selected IS TRUE`,
        [tenantId, clientId, assetId],
      );
      return found.rows[0] as { mime: string; storage_ref: string } | undefined;
    }, TENANT_GUC);
    const root = (process.env.PTT_META_ASSET_STORAGE_DIR ?? '').trim();
    if (!row || !root || !KEY.test(row.storage_ref)) throw new NotFoundException({ error: 'not_found' });
    const path = resolve(root, row.storage_ref);
    if (!path.startsWith(resolve(root))) throw new NotFoundException({ error: 'not_found' });
    return { bytes: readFileSync(path), mime: row.mime };
  }
}
