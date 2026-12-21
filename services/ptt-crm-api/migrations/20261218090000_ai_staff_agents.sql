-- AI staff (Giao AI = same CRM flow as Giao AM). Additive and re-runnable.
-- crm_staff gets is_ai_agent / agent_persona. One AI Account Manager (ACM position) acts as the AM:
-- claims the Solution case, writes and submits Solution, builds the quote sheet, drafts the contract, sends the quote to the CEO.
-- It never approves anything. It is kept out of the automatic Solution/lead/project pools (can_receive_* = FALSE).
-- A staff_users row gives it an identity for the CRM services; its password hash is not a valid hash, so nobody can log in as it.

ALTER TABLE crm_staff
  ADD COLUMN IF NOT EXISTS is_ai_agent BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS agent_persona TEXT NOT NULL DEFAULT '';

INSERT INTO crm_staff (name, email, job_title, department, active, notes, position_id, quote_role_id,
                       is_ai_agent, agent_persona, can_receive_solution, can_receive_leads, can_receive_project)
SELECT 'AI Account Manager', 'ai.am@ai-agent.local', 'AI Account Manager', 'AI Agent', TRUE,
       'Nhân sự AI (AI Agent quản lý). Làm việc như AM trong luồng chuẩn; không bao giờ duyệt.',
       p.id, 'AM', TRUE, 'account-manager', FALSE, FALSE, FALSE
  FROM crm_positions p
 WHERE upper(trim(p.code)) = 'ACM'
   AND NOT EXISTS (SELECT 1 FROM crm_staff s WHERE lower(trim(s.email)) = 'ai.am@ai-agent.local')
 LIMIT 1;

UPDATE crm_staff
   SET is_ai_agent = TRUE,
       agent_persona = 'account-manager',
       can_receive_solution = FALSE,
       can_receive_leads = FALSE,
       can_receive_project = FALSE
 WHERE lower(trim(email)) = 'ai.am@ai-agent.local';

INSERT INTO staff_users (email, password_hash, display_name, position_id, active, account_kind)
SELECT 'ai.am@ai-agent.local', '!ai-agent-no-login', 'AI Account Manager', p.id, TRUE, 'staff'
  FROM crm_positions p
 WHERE upper(trim(p.code)) = 'ACM'
   AND NOT EXISTS (SELECT 1 FROM staff_users u WHERE lower(trim(u.email)) = 'ai.am@ai-agent.local')
 LIMIT 1;

-- AI runs follow the standard approval chain (ceo_only is dropped).
UPDATE crm_ai_orch_runs SET approval_policy = 'standard_chain' WHERE approval_policy <> 'standard_chain';
ALTER TABLE crm_ai_orch_runs ALTER COLUMN approval_policy SET DEFAULT 'standard_chain';
