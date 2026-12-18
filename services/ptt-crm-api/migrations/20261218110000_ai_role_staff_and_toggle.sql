-- Phase 3: per-role AI staff (all 19 quote roles), ai_enabled toggle, no login, out of human pools.
-- Additive and re-runnable.
-- Safety: NO AI staff is ever granted CEO, GDKD, or SUPER-ADMIN position privileges.

ALTER TABLE crm_staff
  ADD COLUMN IF NOT EXISTS ai_enabled BOOLEAN NOT NULL DEFAULT TRUE;

UPDATE crm_staff
   SET ai_enabled = TRUE
 WHERE COALESCE(is_ai_agent, FALSE) IS TRUE AND ai_enabled IS NULL;

DO $$
DECLARE
  rec RECORD;
  v_pos_id BIGINT;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('AI Account Manager',              'ai.am@ai-agent.local',          'ACM', 'AM',   'account-manager',                  TRUE),
      ('AI Marketing Leader',             'ai.leader@ai-agent.local',      'MKL', 'MKL',  'marketing-leader',                 TRUE),
      ('AI Performance Ads Specialist',   'ai.ads@ai-agent.local',         'ADS', 'ADS',  'performance-ads-specialist',       TRUE),
      ('AI Account Executive',            'ai.ae@ai-agent.local',          'AE',  'AE',   'sales-deal-strategist',            TRUE),
      ('AI Engineer',                     'ai.aie@ai-agent.local',         'AIE', 'AIE',  'ai-engineer',                      TRUE),
      ('AI Marketing Automation',         'ai.auto@ai-agent.local',        'AUTO','AUTO', 'marketing-automation-specialist',  TRUE),
      ('AI Business Analyst',             'ai.ba@ai-agent.local',          'BA',  'BA',   'business-strategist',              TRUE),
      ('AI Data / BI Analyst',            'ai.bi@ai-agent.local',          'BI',  'BI',   'data-bi-analyst',                  TRUE),
      ('AI Content Creator',              'ai.cc@ai-agent.local',          'CC',  'CC',   'marketing-social-media-strategist',TRUE),
      ('AI CRM Specialist',               'ai.crm@ai-agent.local',         'CRM', 'CRM',  'crm-specialist',                   TRUE),
      ('AI Email Marketing Specialist',   'ai.em@ai-agent.local',          'EM',  'EM',   'email-marketing-specialist',       TRUE),
      ('AI Graphic Designer',             'ai.gd@ai-agent.local',          'GD',  'GD',   'graphic-designer',                 TRUE),
      ('AI Marketing Executive',          'ai.mke@ai-agent.local',         'MKE', 'MKE',  'marketing-executive',              TRUE),
      ('AI SEO/AEO Specialist',           'ai.seo@ai-agent.local',         'SEO', 'SEO',  'seo-aeo-specialist',               TRUE),
      ('AI Trade Marketing Specialist',   'ai.tm@ai-agent.local',          'TM',  'TM',   'trade-marketing-specialist',       TRUE),
      ('AI Video Editor',                 'ai.ve@ai-agent.local',          'VE',  'VE',   'video-editor',                     TRUE),
      ('AI Web Developer',                'ai.web@ai-agent.local',         'WEB', 'WEB',  'web-developer',                    TRUE),
      ('AI Zalo OA Specialist',           'ai.zoa@ai-agent.local',         'ZOA', 'ZOA',  'zalo-oa-specialist',               TRUE),
      ('AI Executive Advisor (No Approve)','ai.ceo.advisor@ai-agent.local','MKE', 'CEO',  'support-executive-summary-generator', FALSE)
    ) AS t(staff_name, staff_email, pos_code, role_code, persona, default_enabled)
  LOOP
    SELECT id INTO v_pos_id FROM crm_positions WHERE upper(trim(code)) = rec.pos_code LIMIT 1;
    IF v_pos_id IS NULL THEN
      SELECT id INTO v_pos_id FROM crm_positions WHERE upper(trim(code)) = 'MKE' LIMIT 1;
    END IF;
    IF v_pos_id IS NULL THEN
      CONTINUE;
    END IF;

    INSERT INTO crm_staff (
      name, email, job_title, department, active, notes, position_id, quote_role_id,
      is_ai_agent, agent_persona, ai_enabled,
      can_receive_solution, can_receive_leads, can_receive_project
    )
    SELECT rec.staff_name, rec.staff_email, rec.staff_name, 'AI Agent', TRUE,
           'Nhân sự AI theo vai trò (' || rec.role_code || '). Không bao giờ duyệt; sản phẩm nộp cho CEO nghiệm thu.',
           v_pos_id, rec.role_code, TRUE, rec.persona, rec.default_enabled,
           FALSE, FALSE, FALSE
     WHERE NOT EXISTS (SELECT 1 FROM crm_staff s WHERE lower(trim(s.email)) = lower(rec.staff_email));

    UPDATE crm_staff
       SET is_ai_agent = TRUE,
           agent_persona = rec.persona,
           quote_role_id = rec.role_code,
           can_receive_solution = FALSE,
           can_receive_leads = FALSE,
           can_receive_project = FALSE
     WHERE lower(trim(email)) = lower(rec.staff_email);

    INSERT INTO staff_users (email, password_hash, display_name, position_id, active, account_kind)
    SELECT rec.staff_email, '!ai-agent-no-login', rec.staff_name, v_pos_id, TRUE, 'staff'
     WHERE NOT EXISTS (SELECT 1 FROM staff_users u WHERE lower(trim(u.email)) = lower(rec.staff_email));
  END LOOP;
END $$;
