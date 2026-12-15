-- C12 review: shadow rows carry the ad account of the run that wrote them.

ALTER TABLE meta_shadow_actions ADD COLUMN IF NOT EXISTS run_id UUID;
ALTER TABLE meta_shadow_actions ADD COLUMN IF NOT EXISTS ad_account_id TEXT;

UPDATE meta_shadow_actions AS s
SET ad_account_id = r.ad_account_id
FROM meta_agent_runs AS r
WHERE s.run_id = r.id
  AND s.tenant_id = r.tenant_id
  AND s.ad_account_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_meta_shadow_actions_account
    ON meta_shadow_actions (tenant_id, ad_account_id, playbook_code, proposed_at DESC);

INSERT INTO schema_migrations (version, description)
VALUES ('c12-shadow-account', 'shadow rows store ad_account_id from the run')
ON CONFLICT (version) DO NOTHING;
