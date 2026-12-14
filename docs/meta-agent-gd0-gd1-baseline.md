# Baseline GĐ0–GĐ1 (đợt B0)

Đo trên commit `main` `029221a94be1eb83a4eb48d42c11b362874d50e4` (khớp `origin/main` lúc fetch ngày 14/12/2026). Worktree chỉ đọc: `/tmp/rnosai-baseline`. B0 không đổi hành vi các module cũ.

## Kết quả test trên main

Chạy ngày 14/12/2026 trên worktree tách tại commit baseline. Đã cài `requirements-dev.txt`. Chưa cài `requirements-temporal.txt`. Không có Postgres test riêng. Suite pytest cần `--continue-on-collection-errors`, nếu không pytest dừng ngay sau lỗi import.

- pytest `tests/`: 1330 passed, 82 failed, 38 skipped, 7 error lúc collect, 78 subtests passed. Lỗi collect: 4 file thiếu module `temporalio`, 3 file import `crm_hdsd_docs` / `crm_hdsd_excel` / `crm_test_cases_workbook` (không có trong repo). 82 failed có sẵn (ví dụ thiếu package `anthropic`, test QA tìm chuỗi không còn trong nav). Không do B0.
- Jest `services/ptt-crm-api` (`npx jest --ci --forceExit`): 5842 passed, 37 failed, 52 skipped. Suites: 1096 passed, 24 failed, 9 skipped (1120 of 1129).
- Vitest `services/ops-web` (`npx vitest run`): 1725 passed, 9 failed (320 file passed, 5 file failed).
- Vitest `services/portal-web` (`npm run test:unit`, dùng node_modules của ops-web): 78 passed; 2 file không load được vì thiếu package `react`.
- `tsc --noEmit` ptt-crm-api: exit khác 0, 2 lỗi có sẵn trong `src/ai-intelligence/` (`ops-presales-autofill.service.spec.ts`, `agent.registry.spec.ts`). Không có lỗi ở `src/meta-agent/`.
- `tsc --noEmit` ops-web: exit 2, 12 lỗi (thiếu kiểu `react` ở `packages/rnosai-ui`, implicit any ở trang CSD).
- `tsc --noEmit` portal-web: không có `node_modules` riêng. Chạy binary TypeScript của ops-web thì lỗi hàng loạt vì không thấy `next/server`. Không dùng được làm số lỗi type thật.
- Lint: `ptt-crm-api` không có script lint và không có eslint. Không có ruff/flake8 trong requirements.

Sau khi thêm test B0, pytest thành 1347 passed (thêm 17), cùng 82 failed / 38 skipped / 7 error, danh sách FAILED và ERROR giống hệt main. Jest thành 5855 passed (thêm 13), cùng 37 failed / 52 skipped.

## Quy ước migration đang có

Script áp dụng: `scripts/apply_pg_ddl_*.sh` (Meta: `scripts/apply_pg_ddl_v4_meta_enterprise.sh` đến `v9`, ví dụ `scripts/apply_pg_ddl_v6_meta_insights_level.sh`). Script gọi hàm trong `ptt_crm/pg_schema.py` (ví dụ `apply_ddl_v6_meta_insights_level`), SQL nằm ở `docs/specs/`. Các script Meta này chỉ có chiều lên.

Nhóm p13 có cặp `*.sql` và `*.down.sql` trong `docs/specs/`. Portal còn một đường DDL lúc khởi động: `services/ptt-crm-api/src/portal/sql/01_portal_meta_insights.sql`.

B0 không thêm migration. Đợt sau, khi thêm bảng, phải có cả chiều lên và chiều xuống, idempotent (`IF NOT EXISTS`), chỉ thêm cột nullable hoặc có default. Không xoá cột cũ trong GĐ0–GĐ1.

## File các đợt sau sẽ đụng

Có = đã có trên main. Chưa có = đợt tương ứng tạo mới.

| Đợt | File | Trên main |
|---|---|---|
| B1 | `ptt_meta/graph_insights.py`, `campaign_write.py`, `graph_tokens.py`, `graph_capi.py`, `insights_sync.py` | Có |
| B2 | `ptt_meta/token_vault.py`, `token_crypto.py` | Có |
| B3 | `ptt_jobs/db.py`, repository NestJS `meta-*` | Có `ptt_jobs/db.py`. Chưa có tầng tenant |
| B4 | `staff-permissions/`, `staff-permission-sets/`, `meta-intelligence/meta-rbac.util.ts` | Có |
| B5 | `ptt_meta/gateway.py` | Chưa có |
| B6 | `ptt_meta/insights_sync.py`, `insights_daily.py`, DDL v6 | Có. Xem chỗ khác spec về `external_ad_id` |
| B7 | `ptt_meta/alerts.py`, `ptt_jobs/handlers/meta_alerts_eval.py`, `ptt_agency/notifications.py`, `ptt_meta/ops_webhooks.py`, `ptt_jobs/handlers/meta_ops_webhook.py` | Có |
| B7 | `ptt_jobs/handlers/notification_dispatch.py`, ZaloNotifier | Chưa có |
| B8 | `ptt_meta/insights_sync.py`, `ptt_worker/__main__.py`, `anomaly.py`, `alerts.py`, `tracking_health.py` | Có |
| B8 | `ptt_jobs/handlers/meta_hot_sync.py` | Chưa có |
| B9 | `ptt_meta/report_schedule.py`, `ptt_jobs/report_schedule_gate.py`, `channel-report-schedules/` | Có |
| B10 | `ptt_meta/entity_sync.py`, module `meta-audit` | Chưa có |
| B11 | `ptt_meta/account_health.py`, `ptt_jobs/handlers/meta_account_health.py` | Chưa có |
| B12 | `ptt_meta/anomaly.py`, `anomaly_stat.py` | Có |
| B12 | `ptt_meta/seasonality.py`, `handoff.py`, `freshness.py` | Chưa có |
| B13 | `ptt_meta/capi_dispatch.py` | Có |
| B13 | `ptt_meta/signal_quality.py`, `ptt_jobs/handlers/meta_signal_quality.py` | Chưa có |
| B14 | `ptt_meta/human_decisions.py` | Chưa có |
| B15 | NestJS brand-kit / kb, ops-web, portal-web | Chưa có module brand-kit/kb của agent |
| B16 | `meta_client_context`, ops-web khai SAC | Chưa có |

`services/ops-web` và `services/portal-web` đã có. E2E Meta hiện có: `services/ops-web/e2e/meta-hub.spec.ts`, `meta-intelligence.spec.ts`, `meta-tracking.spec.ts`.

Đếm `services/ptt-crm-api/src/**/*.module.ts`: 134 file. Spec mục 2.1 ghi "khoảng 130 module".

## Chỗ code khác spec

Đối chiếu mục 2.2, 2.3 và 9.2 của spec v2.6 với code tại commit baseline. Chỗ khớp thì không liệt kê lại.

1. **Cột ad id trên `daily_performance`.** Spec mục 2.3 nói bảng chưa có cột ad id, khoá duy nhất là `(client_id, channel, external_campaign_id, external_adset_id, insight_level, performance_date)`. DDL v6 (`docs/specs/2026-07-24-postgresql-ddl-v6-meta-insights-level.sql`) đúng như vậy, không có `external_ad_id`. `ptt_meta/insights_sync.py` không ghi `external_ad_id`. Nhưng `services/ptt-crm-api/src/portal/sql/01_portal_meta_insights.sql` đã thêm `external_ad_id`, `external_ad_name` và unique index đã gồm `external_ad_id`. Hai đường DDL không giống nhau. Đợt B6 phải đọc cả hai, không giả định cột chưa tồn tại trên DB đã chạy portal SQL.

2. **Hằng `v19.0`.** Đúng ở `ptt_meta/graph_insights.py` dòng 13 và `ptt_meta/campaign_write.py` dòng 15. `graph_tokens.py` và `graph_capi.py` không chép lại chuỗi `v19.0`; chúng import `_GRAPH_VER` từ `graph_insights.py`. Spec T0.2 liệt kê hai file đó như chỗ cứng phiên bản. Sửa hằng ở `graph_insights.py` là đủ cho token và CAPI; `campaign_write.py` vẫn có bản sao riêng.

3. **`currency: "VND"`.** Đúng trong khối dựng record của `insights_sync.py` (dòng 320), cùng `conversions` và `conversion_value` gán 0 (dòng 331–332). Spec T0.3 không nhắc hai chỗ khác cũng gán VND: tham số mặc định `currency: str = "VND"` trong `ptt_meta/capi_dispatch.py`, và `custom_data["currency"] = "VND"` trong `ptt_meta/conversion_rules.py`. B1 theo prompt chỉ đụng khối record của insights. Hai chỗ kia ghi lại đây, chưa sửa.

4. **Dòng Zalo webhook.** Spec T1.3 trỏ `ptt_agency/notifications.py:226`. Hàm `notify_agency_ops` đúng dòng 159 (khớp T1.1). Biến `PTT_SLA_ZALO_WEBHOOK_URL` nằm ở dòng 227.

5. **`notified_at` và `tenant_id`.** Trong `ptt_meta` không có lệnh gán `notified_at` và không có `tenant_id`. Khớp spec. Cột `notified_at` có trong `docs/specs/2026-07-24-postgresql-ddl-v4-meta-enterprise.sql`.

6. **Đường token thô.** `token_vault.py` vẫn đọc `meta.access_token` ở bước 4, ghi chú "staging only". Khớp T0.7. B0 không đổi file này.

7. **Audit cũ không phải audit agent.** `admin-audit/` và `config/prod-h.stub-audit.service.ts` là audit admin / chặn cờ stub trên môi trường production. Không phải `meta_agent_audit_log`. Stub B0 là interface mới, chưa ghi bảng.

8. **NestJS không có `ConfigService` của `@nestjs/config`.** Spec/prompt nói NestJS đọc ConfigService. API dùng `AppConfigService` và `process.env`. Module cờ B0 dùng reader có phương thức `get()`, không thêm dependency `@nestjs/config`.
