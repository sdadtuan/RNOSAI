-- Phase 2: AI Marketing Leader (MKL position, no login, out of automatic human leader pool).
-- Additive and re-runnable.

INSERT INTO crm_staff (name, email, job_title, department, active, notes, position_id, quote_role_id,
                       is_ai_agent, agent_persona, can_receive_solution, can_receive_leads, can_receive_project)
SELECT 'AI Marketing Leader', 'ai.leader@ai-agent.local', 'AI Marketing Leader', 'AI Agent', TRUE,
       'Nhân sự AI (Marketing Leader). Nhận dự án Triển khai của luồng Giao AI, lập Marketing Plan & Kế hoạch Triển khai, kích hoạt việc. Không bao giờ duyệt/nghiệm thu (CEO nghiệm thu).',
       p.id, 'MKL', TRUE, 'marketing-leader', FALSE, FALSE, FALSE
  FROM crm_positions p
 WHERE upper(trim(p.code)) = 'MKL'
   AND NOT EXISTS (SELECT 1 FROM crm_staff s WHERE lower(trim(s.email)) = 'ai.leader@ai-agent.local')
 LIMIT 1;

UPDATE crm_staff
   SET is_ai_agent = TRUE,
       agent_persona = 'marketing-leader',
       quote_role_id = 'MKL',
       can_receive_solution = FALSE,
       can_receive_leads = FALSE,
       can_receive_project = FALSE
 WHERE lower(trim(email)) = 'ai.leader@ai-agent.local';

INSERT INTO staff_users (email, password_hash, display_name, position_id, active, account_kind)
SELECT 'ai.leader@ai-agent.local', '!ai-agent-no-login', 'AI Marketing Leader', p.id, TRUE, 'staff'
  FROM crm_positions p
 WHERE upper(trim(p.code)) = 'MKL'
   AND NOT EXISTS (SELECT 1 FROM staff_users u WHERE lower(trim(u.email)) = 'ai.leader@ai-agent.local')
 LIMIT 1;
