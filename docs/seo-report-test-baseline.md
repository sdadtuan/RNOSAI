# Baseline test Jest `ptt-crm-api`

Đo trên `origin/main` `47dcdd36f3bbbf361cccbf5340c924acbdf3d382`, ngày 31/12/2026.

Lệnh: `npx jest --runInBand --forceExit --shard=N/4 --testPathIgnorePatterns='recommendations.pg.spec'`.

`recommendations.pg.spec.ts` không nằm trong 4 shard vì suite này drop bảng `clients`.

Tổng đã chạy: 7206 test đạt, 64 test lỗi, 8 test skip. **29 suite lỗi.**

GĐ1-F không được làm số suite lỗi vượt 29 suite dưới đây.

| # | Suite |
|---|---|
| 1 | `src/campaign-writes/change-requests.pg.spec.ts` |
| 2 | `src/meta-agent/meta-studio.flask.spec.ts` |
| 3 | `src/leads-funnel/quote-case.util.spec.ts` |
| 4 | `src/leads-funnel/quote-delivery-kpi.util.spec.ts` |
| 5 | `src/revops/revops-pipeline.service.spec.ts` |
| 6 | `src/service-lifecycle/service-lifecycle.service.spec.ts` |
| 7 | `src/b2b-projects/b2b-alert.util.spec.ts` |
| 8 | `src/p13/catalog/catalog-library-xlsx.spec.ts` |
| 9 | `src/video-sop/adapters/i-image-gen.spec.ts` |
| 10 | `src/meta-agent/meta-gd3.cr-api.e2e.spec.ts` |
| 11 | `src/content-os-portfolio/content-os-portfolio.service.spec.ts` |
| 12 | `src/webhooks/zalo-google-webhook.parser.spec.ts` |
| 13 | `src/leads/lead-v1.mapper.spec.ts` |
| 14 | `src/leads-funnel/leads-funnel-pg.repository.handoff-tx.spec.ts` |
| 15 | `src/http/json-body.spec.ts` |
| 16 | `src/leads-funnel/presales-consult-gate.util.spec.ts` |
| 17 | `src/gtm/gtm-sandbox-auth.service.spec.ts` |
| 18 | `src/seo-agent/seo-results.integration.spec.ts` |
| 19 | `src/webhooks/gd4-4b-nest-db.spec.ts` |
| 20 | `src/b2b-projects/b2b-sla-tick.service.spec.ts` |
| 21 | `src/meta-agent/content-planning/content-planning.pg.spec.ts` |
| 22 | `src/leads-funnel/lead-quote-docx.spec.ts` |
| 23 | `src/leads-funnel/lead-quote-pdf.spec.ts` |
| 24 | `src/ai-intelligence/orchestrator/agent.registry.spec.ts` |
| 25 | `src/seo-admin/seo-admin.repository.identity.spec.ts` |
| 26 | `src/leads-funnel/handoff-sla.util.spec.ts` |
| 27 | `src/leads-funnel/client-plan-draft.service.spec.ts` |
| 28 | `src/ai-intelligence/manager-coach.service.spec.ts` |
| 29 | `src/ai-intelligence/ai-tools/ops-presales-autofill.service.spec.ts` |

Tổng suite skip trong 4 shard: 6. Các suite này không tính vào 29 suite lỗi. Lần đo không bật điều kiện DB/`rnosaidb` nên suite gắn cờ môi trường bị skip.
