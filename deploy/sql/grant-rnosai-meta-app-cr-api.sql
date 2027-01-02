-- Minimum privileges rnosai_meta_app needs for the routes of ptt_meta/cr_api.py.
-- Compared with production (has_table_privilege) on 2027-01-02. Run by hand as the table owner:
--   psql -X -v ON_ERROR_STOP=1 -f deploy/sql/grant-rnosai-meta-app-cr-api.sql
-- Only adds privileges and is safe to run twice. It enables no feature flag.
-- Derived from the SQL reachable from each route. Privileges used only by background workers are left out.
-- Sequences: none of these tables uses one. Functions: only ptt_meta_k0_active() is called directly;
-- trigger functions need no EXECUTE and the tables they read are covered below.
-- Tables without RLS get column privileges only.

BEGIN;

-- First needed by /content-compliance
GRANT SELECT, INSERT, UPDATE ON public.asset_provenance TO rnosai_meta_app;
GRANT SELECT, INSERT ON public.asset_reviews TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON public.content_assets TO rnosai_meta_app;
GRANT SELECT, INSERT ON public.content_compliance_checks TO rnosai_meta_app;
GRANT UPDATE ON public.content_variants TO rnosai_meta_app;
GRANT SELECT (client_id, external_campaign_id, active) ON public.hub_campaign_map TO rnosai_meta_app;
GRANT SELECT ON public.meta_client_context TO rnosai_meta_app;
GRANT SELECT ON public.meta_client_preflight_config TO rnosai_meta_app;
GRANT SELECT ON public.meta_entities TO rnosai_meta_app;
GRANT SELECT ON public.meta_preflight_dictionaries TO rnosai_meta_app;

-- First needed by /content-assets
GRANT SELECT, INSERT ON public.asset_generation_jobs TO rnosai_meta_app;
GRANT INSERT ON public.asset_prompts TO rnosai_meta_app;

-- First needed by /content-approvals
GRANT SELECT, INSERT, UPDATE ON public.business_calendars TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.business_holidays TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON public.client_delegations TO rnosai_meta_app;
GRANT SELECT, INSERT ON public.content_approval_events TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON public.content_approvals TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON public.content_auto_approvals TO rnosai_meta_app;
GRANT SELECT, INSERT ON public.content_crisis_events TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON public.content_template_approvals TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON public.content_trust_scores TO rnosai_meta_app;
GRANT SELECT (id, client_id, role, active) ON public.portal_client_users TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON public.publish_jobs TO rnosai_meta_app;
GRANT SELECT (user_id, client_id) ON public.staff_user_clients TO rnosai_meta_app;

-- First needed by /content-channels
GRANT SELECT, INSERT ON public.meta_audit_findings TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON public.meta_connections TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON public.publish_targets TO rnosai_meta_app;

-- First needed by /content-publish
GRANT SELECT, INSERT ON public.content_kill_actions TO rnosai_meta_app;
GRANT SELECT, INSERT, UPDATE ON public.publish_attempts TO rnosai_meta_app;

-- First needed by /content-safety
GRANT SELECT, INSERT, UPDATE ON public.content_post_requests TO rnosai_meta_app;

-- First needed by /content-insights
GRANT SELECT, UPDATE ON public.content_boost_proposals TO rnosai_meta_app;
GRANT SELECT ON public.content_insights TO rnosai_meta_app;
GRANT SELECT ON public.content_pillars TO rnosai_meta_app;
GRANT SELECT ON public.sac_country_policy TO rnosai_meta_app;
GRANT INSERT ON public.sac_decisions TO rnosai_meta_app;

-- First needed by GĐ3: kill switch K5, draft campaigns, real-write pilot
GRANT SELECT ON public.creative_submissions TO rnosai_meta_app;
GRANT SELECT ON public.meta_ad_account_settings TO rnosai_meta_app;
GRANT INSERT, UPDATE ON public.meta_object_pins TO rnosai_meta_app;
GRANT INSERT ON public.meta_preflight_checks TO rnosai_meta_app;

COMMIT;

-- Check: every row should be t. Lists everything the routes use, including what was already granted.

WITH need(tbl, priv, col) AS (VALUES
  ('asset_generation_jobs', 'SELECT', NULL),
  ('asset_generation_jobs', 'INSERT', NULL),
  ('asset_prompts', 'INSERT', NULL),
  ('asset_provenance', 'SELECT', NULL),
  ('asset_provenance', 'INSERT', NULL),
  ('asset_provenance', 'UPDATE', NULL),
  ('asset_reviews', 'SELECT', NULL),
  ('asset_reviews', 'INSERT', NULL),
  ('brand_kits', 'SELECT', NULL),
  ('business_calendars', 'SELECT', NULL),
  ('business_calendars', 'INSERT', NULL),
  ('business_calendars', 'UPDATE', NULL),
  ('business_holidays', 'SELECT', NULL),
  ('business_holidays', 'INSERT', NULL),
  ('business_holidays', 'UPDATE', NULL),
  ('business_holidays', 'DELETE', NULL),
  ('campaign_write_requests', 'SELECT', NULL),
  ('campaign_write_requests', 'INSERT', NULL),
  ('campaign_write_requests', 'UPDATE', NULL),
  ('change_request_approvals', 'SELECT', NULL),
  ('change_request_approvals', 'INSERT', NULL),
  ('change_request_items', 'SELECT', NULL),
  ('change_request_items', 'INSERT', NULL),
  ('change_request_items', 'UPDATE', NULL),
  ('client_channel_accounts', 'SELECT', NULL),
  ('client_delegations', 'SELECT', NULL),
  ('client_delegations', 'INSERT', NULL),
  ('client_delegations', 'UPDATE', NULL),
  ('clients', 'SELECT', NULL),
  ('content_approval_events', 'SELECT', NULL),
  ('content_approval_events', 'INSERT', NULL),
  ('content_approvals', 'SELECT', NULL),
  ('content_approvals', 'INSERT', NULL),
  ('content_approvals', 'UPDATE', NULL),
  ('content_assets', 'SELECT', NULL),
  ('content_assets', 'INSERT', NULL),
  ('content_assets', 'UPDATE', NULL),
  ('content_auto_approvals', 'SELECT', NULL),
  ('content_auto_approvals', 'INSERT', NULL),
  ('content_auto_approvals', 'UPDATE', NULL),
  ('content_boost_proposals', 'SELECT', NULL),
  ('content_boost_proposals', 'UPDATE', NULL),
  ('content_calendar', 'SELECT', NULL),
  ('content_compliance_checks', 'SELECT', NULL),
  ('content_compliance_checks', 'INSERT', NULL),
  ('content_crisis_events', 'SELECT', NULL),
  ('content_crisis_events', 'INSERT', NULL),
  ('content_generation_costs', 'SELECT', NULL),
  ('content_generation_costs', 'INSERT', NULL),
  ('content_insights', 'SELECT', NULL),
  ('content_items', 'SELECT', NULL),
  ('content_items', 'INSERT', NULL),
  ('content_items', 'UPDATE', NULL),
  ('content_kill_actions', 'SELECT', NULL),
  ('content_kill_actions', 'INSERT', NULL),
  ('content_pillars', 'SELECT', NULL),
  ('content_post_requests', 'SELECT', NULL),
  ('content_post_requests', 'INSERT', NULL),
  ('content_post_requests', 'UPDATE', NULL),
  ('content_template_approvals', 'SELECT', NULL),
  ('content_template_approvals', 'INSERT', NULL),
  ('content_template_approvals', 'UPDATE', NULL),
  ('content_trust_scores', 'SELECT', NULL),
  ('content_trust_scores', 'INSERT', NULL),
  ('content_trust_scores', 'UPDATE', NULL),
  ('content_variants', 'SELECT', NULL),
  ('content_variants', 'INSERT', NULL),
  ('content_variants', 'UPDATE', NULL),
  ('creative_submissions', 'SELECT', NULL),
  ('daily_performance', 'SELECT', NULL),
  ('feature_flag_states', 'SELECT', NULL),
  ('hub_campaign_map', 'SELECT', 'client_id'),
  ('hub_campaign_map', 'SELECT', 'external_campaign_id'),
  ('hub_campaign_map', 'SELECT', 'active'),
  ('kb_claims', 'SELECT', NULL),
  ('kb_sources', 'SELECT', NULL),
  ('llm_model_prices', 'SELECT', NULL),
  ('llm_provider_selections', 'SELECT', NULL),
  ('meta_ad_account_settings', 'SELECT', NULL),
  ('meta_agent_audit_log', 'SELECT', NULL),
  ('meta_agent_audit_log', 'INSERT', NULL),
  ('meta_api_calls', 'SELECT', NULL),
  ('meta_api_calls', 'INSERT', NULL),
  ('meta_audit_findings', 'SELECT', NULL),
  ('meta_audit_findings', 'INSERT', NULL),
  ('meta_autonomy_settings', 'SELECT', NULL),
  ('meta_backtest_runs', 'SELECT', NULL),
  ('meta_circuit_breakers', 'SELECT', NULL),
  ('meta_circuit_breakers', 'INSERT', NULL),
  ('meta_circuit_breakers', 'UPDATE', NULL),
  ('meta_client_context', 'SELECT', NULL),
  ('meta_client_preflight_config', 'SELECT', NULL),
  ('meta_connections', 'SELECT', NULL),
  ('meta_connections', 'INSERT', NULL),
  ('meta_connections', 'UPDATE', NULL),
  ('meta_cr_object_locks', 'SELECT', NULL),
  ('meta_cr_object_locks', 'INSERT', NULL),
  ('meta_cr_object_locks', 'UPDATE', NULL),
  ('meta_cr_object_locks', 'DELETE', NULL),
  ('meta_entities', 'SELECT', NULL),
  ('meta_entity_snapshots', 'SELECT', NULL),
  ('meta_kill_switches', 'SELECT', NULL),
  ('meta_kill_switches', 'INSERT', NULL),
  ('meta_kill_switches', 'UPDATE', NULL),
  ('meta_llm_platform_spend', 'SELECT', NULL),
  ('meta_llm_platform_spend', 'INSERT', NULL),
  ('meta_llm_platform_spend', 'UPDATE', NULL),
  ('meta_llm_spend', 'SELECT', NULL),
  ('meta_llm_spend', 'INSERT', NULL),
  ('meta_llm_spend', 'UPDATE', NULL),
  ('meta_llm_spend', 'DELETE', NULL),
  ('meta_object_pins', 'SELECT', NULL),
  ('meta_object_pins', 'INSERT', NULL),
  ('meta_object_pins', 'UPDATE', NULL),
  ('meta_playbook_runs', 'SELECT', NULL),
  ('meta_policies', 'SELECT', NULL),
  ('meta_policies', 'INSERT', NULL),
  ('meta_policy_evaluations', 'SELECT', NULL),
  ('meta_policy_evaluations', 'INSERT', NULL),
  ('meta_preflight_checks', 'INSERT', NULL),
  ('meta_preflight_dictionaries', 'SELECT', NULL),
  ('meta_recommendations', 'SELECT', NULL),
  ('meta_shadow_actions', 'SELECT', NULL),
  ('meta_trust_scores', 'SELECT', NULL),
  ('meta_workflow_state', 'SELECT', NULL),
  ('meta_workflow_state', 'INSERT', NULL),
  ('meta_workflow_state', 'UPDATE', NULL),
  ('meta_workflow_steps', 'SELECT', NULL),
  ('meta_workflow_steps', 'INSERT', NULL),
  ('meta_workflow_timers', 'SELECT', NULL),
  ('meta_workflow_timers', 'UPDATE', NULL),
  ('notification_outbox', 'SELECT', NULL),
  ('notification_outbox', 'INSERT', NULL),
  ('portal_client_users', 'SELECT', 'id'),
  ('portal_client_users', 'SELECT', 'client_id'),
  ('portal_client_users', 'SELECT', 'role'),
  ('portal_client_users', 'SELECT', 'active'),
  ('publish_attempts', 'SELECT', NULL),
  ('publish_attempts', 'INSERT', NULL),
  ('publish_attempts', 'UPDATE', NULL),
  ('publish_jobs', 'SELECT', NULL),
  ('publish_jobs', 'INSERT', NULL),
  ('publish_jobs', 'UPDATE', NULL),
  ('publish_targets', 'SELECT', NULL),
  ('publish_targets', 'INSERT', NULL),
  ('publish_targets', 'UPDATE', NULL),
  ('sac_country_policy', 'SELECT', NULL),
  ('sac_decisions', 'INSERT', NULL),
  ('staff_user_clients', 'SELECT', 'user_id'),
  ('staff_user_clients', 'SELECT', 'client_id'),
  ('tenant_role_assignments', 'SELECT', NULL),
  ('tenant_role_templates', 'SELECT', NULL),
  ('tenants', 'SELECT', NULL)
), checked AS (
  SELECT tbl || COALESCE('.' || col, '') AS object, priv,
         CASE WHEN col IS NULL THEN has_table_privilege('rnosai_meta_app', 'public.' || tbl, priv)
              ELSE has_column_privilege('rnosai_meta_app', 'public.' || tbl, col, priv) END AS ok
  FROM need
  UNION ALL
  SELECT 'ptt_meta_k0_active()', 'EXECUTE', has_function_privilege('rnosai_meta_app', 'public.ptt_meta_k0_active()', 'EXECUTE')
)
SELECT object, priv, ok FROM checked ORDER BY ok, object, priv;
