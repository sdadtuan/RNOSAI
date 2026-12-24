# Content Agent: baseline trước E0 + E1

## Quyết định E5

`AssetGenerator` nằm ở Python (`ptt_meta/`), cùng mẫu E3/E4. Nest chỉ kiểm quyền rồi chuyển tiếp có chữ ký. E0 chưa ghi quyết định này; E5 chốt như trên.

Số liệu pass/fail/skip của `main` tại `20224b17` (merge PR #89 S2-4), đo ngày 2026-12-22 trước khi thêm cờ và schema Content Agent. Mọi đợt Content Agent sau so với bảng này: không được có fail mới, không có lỗi `tsc` mới.

## Cách đo

- Máy local, Python 3.9 (venv riêng), Node theo `services/ptt-crm-api` và `services/ops-web`.
- Postgres 16 tạm, cổng riêng (không phải 5432/5433), mọi DB tên có `test`. Áp toàn bộ migration `docs/specs` + `deploy/sql` theo thứ tự tên, rồi D1, D2, D3, `seed-old-crs`, S2-4. Mỗi bộ DB chạy trên một bản sao riêng, lần lượt từng bộ.
- Không gọi Meta, LLM, ComfyUI hay dịch vụ ngoài. Không dùng `.env` thật.

| Bộ | Lệnh | Kết quả trên `main` 20224b17 |
|---|---|---|
| pytest Meta agent có DB | `pytest tests/test_meta_agent*.py` với mọi biến `PTT_META_*_TEST_DATABASE_URL` | 7 failed, 1287 passed, 1 skipped |
| pytest toàn bộ, không DB | `pytest tests --continue-on-collection-errors` | 84 failed, 2397 passed, 319 skipped, 7 errors (thu thập) |
| Jest e2e CR API GĐ3 | `jest src/meta-agent/meta-gd3.cr-api.e2e.spec.ts` | 28 passed |
| Jest Meta có DB | `jest --runInBand src/meta-agent src/meta-alerts src/campaign-writes` | 27 suite passed, 2 skipped; 298 passed, 32 skipped |
| Jest toàn bộ, không DB | `jest --maxWorkers=4` trong `services/ptt-crm-api` | 29 suite failed, 13 skipped, 1203 passed; 30 failed, 95 skipped, 6893 passed (7018 test) |
| tsc ptt-crm-api | `tsc --noEmit --incremental false -p tsconfig.json` | 37 lỗi |
| tsc ops-web | `tsc --noEmit --incremental false -p tsconfig.json` | 0 lỗi |

## Lỗi có sẵn trên `main` (không do Content Agent)

**pytest Meta agent có DB (7):** `test_meta_agent_audit_log` (1), `test_meta_agent_audit_stub` (1), `test_meta_agent_brand_kb` (2), `test_meta_agent_gd2_c9` (1), `test_meta_agent_sac` (1), `test_meta_agent_tenant_scope` (1).

**pytest toàn bộ, lỗi thu thập (7):** thiếu thư viện trong venv test: `test_campaign_write_workflow`, `test_client_onboarding_workflow`, `test_creative_approval_workflow`, `test_crm_hdsd_docs`, `test_crm_hdsd_excel`, `test_crm_test_cases_workbook`, `test_launch_qa_workflow`.

**pytest toàn bộ, fail theo file (84):** `test_crm_project_leads` (29), `test_leads_v1_contract` (9), `test_crm_project_deep` (4), `test_crm_lead_ai_segment` (4), `test_rbac_catalog_gate` (3), `test_leads_v1_write_contract` (3), `test_sprint0_migration` (2), `test_seo_aeo_pg_cutover` (2), `test_phase2_prereqs` (2), `test_crm_lead_presales_contract` (2), và 1 test ở mỗi file: `test_wave3_gates`, `test_wave4_gates`, `test_wave4_plus_gates`, `test_wave5_gates`, `test_wave5_plus_gates`, `test_wave5_pp_gates`, `test_wave5_ppp_gates`, `test_seo_p2_qa`, `test_rnos25_order_invoice`, `test_projects_intro`, `test_phase2_remaining`, `test_phase1_pg_primary`, `test_observability`, `test_mkt_permissions_sop`, `test_meta_agent_gd2_c9`, `test_meta_agent_audit_stub`, `test_dual_run_write`, `test_crm_svc_lead_sync`, `test_crm_svc_finance_presales_on_lead`, `test_crm_re_projects`, `test_capi_dispatch`, `test_b9_tracking_qa`, `test_b8_portal_qa`, `test_b10_intelligence_qa`.

Một số test trong bộ toàn bộ ghi đè file đang được git theo dõi (`.local-dev/wave1b-leads-gate-report.json`, `docs/evidence/em5-email-pilot-signoff.json`, `docs/evidence/phase5-prod-signoff.json`, `docs/exports/rbac_catalog.json`, `services/ptt-crm-api/src/staff-permissions/rbac-admin-catalog.json`). Sau khi chạy cần `git restore` các file này.

**Jest toàn bộ, suite fail (29):** `ai-intelligence/ai-tools/ops-presales-autofill.service`, `ai-intelligence/manager-coach.service`, `ai-intelligence/orchestrator/agent.registry`, `automation-engine/budget-sql.integration`, `b2b-projects/b2b-alert.util`, `b2b-projects/b2b-sla-tick.service`, `content-os-portfolio/content-os-portfolio.service`, `http/json-body`, `leads-funnel/client-plan-draft.service`, `leads-funnel/handoff-sla.util`, `leads-funnel/lead-quote-docx`, `leads-funnel/lead-quote-pdf`, `leads-funnel/leads-funnel-pg.repository.handoff-tx`, `leads-funnel/presales-consult-gate.util`, `leads-funnel/quote-case.util`, `leads-funnel/quote-delivery-kpi.util`, `leads/lead-v1.mapper`, `p13/catalog/catalog-library-xlsx`, `revops/revops-pipeline.service`, 7 suite `seo-agent/*.integration`, `service-lifecycle/service-lifecycle.service`, `video-sop/adapters/i-image-gen`, `webhooks/zalo-google-webhook.parser`.

**tsc ptt-crm-api (37):** đều ở file spec: `seo-agent/*.integration.spec.ts` (32), `automation-engine/budget-sql.integration.spec.ts` (3), `ai-intelligence/ai-tools/ops-presales-autofill.service.spec.ts` (1), `ai-intelligence/orchestrator/agent.registry.spec.ts` (1).
