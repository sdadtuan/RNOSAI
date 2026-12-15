-- C14 review: one version number per memory item. Not applied in production yet.

CREATE UNIQUE INDEX IF NOT EXISTS uq_meta_client_memory_version
    ON meta_client_memory (tenant_id, client_id, kind, source_ref, version);

INSERT INTO schema_migrations (version, description)
VALUES ('c14-memory-version', 'unique memory version per client item')
ON CONFLICT (version) DO NOTHING;
