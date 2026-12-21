-- QT package quote → P13 pricing library (T438). Idempotent.
-- Reference mapping: legacy DV portfolio nav group → library group code (consumers of crm_catalog_services unchanged).

CREATE TABLE IF NOT EXISTS crm_catalog_dv_library_group (
    dv_code              VARCHAR(8) PRIMARY KEY,
    library_group_code   VARCHAR(16) NOT NULL,
    nav_group_key        VARCHAR(40),
    note                 TEXT,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_crm_catalog_dv_library_group_lib
    ON crm_catalog_dv_library_group (library_group_code);

INSERT INTO crm_catalog_dv_library_group (dv_code, library_group_code, nav_group_key, note) VALUES
    ('DV01', 'CS',   'branding',    'Branding / creative → Content & Social library'),
    ('DV02', 'CS',   'content',     'Content & social'),
    ('DV03', 'WEB',  'web',         'Web / landing / CRO'),
    ('DV04', 'ADS',  'performance', 'Performance media / paid'),
    ('DV05', 'SEO',  'seo',         'SEO / organic'),
    ('DV06', 'EM',   'retention',   'Email / retention'),
    ('DV07', 'CRM',  'crm',         'CRM automation'),
    ('DV08', 'CRM',  'crm',         'CRM automation'),
    ('DV09', 'CRM',  'crm',         'CRM automation'),
    ('DV10', 'CRM',  'crm',         'CRM automation'),
    ('DV11', 'CRM',  'crm',         'CRM automation'),
    ('DV12', 'BI',   'strategy',    'Strategy / research / GTM'),
    ('DV13', 'DSH',  'data',        'Data / analytics / dashboard'),
    ('DV14', 'MAU',  'pr',          'PR / reputation'),
    ('DV15', 'MAU',  'production',  'Video / production'),
    ('DV16', 'MAU',  'pr',          'KOL / influencer'),
    ('DV17', 'MAU',  'event',       'Event / activation'),
    ('DV18', 'ADS',  'performance', 'Media plan'),
    ('DV19', 'ADS',  'performance', 'E-commerce ads'),
    ('DV20', 'EM',   'retention',   'Lifecycle email'),
    ('DV21', 'MAU',  'event',       'POSM / activation')
ON CONFLICT (dv_code) DO UPDATE SET
    library_group_code = EXCLUDED.library_group_code,
    nav_group_key = EXCLUDED.nav_group_key,
    note = EXCLUDED.note,
    updated_at = NOW();

INSERT INTO schema_migrations (version, description) VALUES
    ('2026-11-23-p13-qt-quote-library', 'QT catalog uses P13 library; DV→library group reference map')
ON CONFLICT (version) DO NOTHING;