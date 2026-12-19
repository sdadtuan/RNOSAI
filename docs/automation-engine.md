# Automation engine (đợt 1)

Bộ máy chạy workflow nằm trong process riêng. API chỉ ghi job vào hàng đợi. Job không chạy trong process `ptt-crm-api`.

## Kiến trúc

- Hàng đợi là **pg-boss** trên Postgres mà API đang dùng. Không thêm Redis.
- pg-boss tự tạo schema `pgboss` khi worker gọi `PgBoss.start()`. File `deploy/sql/automation-engine-w1.sql` không tạo schema đó.
- Worker: `services/ptt-crm-api/src/worker.main.ts`. Cờ `AUTOMATION_WORKER_ENABLED` mặc định tắt. Process thoát 0 và không lấy job khi cờ không phải `true` / `1` / `yes`. Khi cờ bật mà thiếu `DATABASE_URL`, process thoát mã 1 trước khi Nest khởi động, nên không dùng URL mặc định trong `app-config.service.ts`.
- Kích hoạt: cron theo giờ Việt Nam (`Asia/Ho_Chi_Minh`, UTC+7, **không phải UTC**), event `lead.created` và `lead.status_changed`, chạy tay, webhook HMAC-SHA256. `contract.signed` chưa gắn.
- Lịch (`trigger_type = 'schedule'`): worker tick mỗi 60 giây, đọc mọi workflow `active` và so `definition_json.cron` (5 trường) với giờ VN. Ví dụ `0 6 * * *` chạy lúc 06:00 ICT, tức 23:00 UTC ngày hôm trước. `30 7 * * *` chạy lúc 07:30 ICT, tức 00:30 UTC. Không dùng `pg-boss schedule`, không có bước đăng ký: workflow đã `active` từ trước được lấy ở tick đầu sau khi worker khởi động. Chỉ process worker chạy lịch (API không chạy). Mỗi tick ghi một dòng journal `schedule tick <phút UTC>Z (vn HH:MM): active=N matched=M`. Worker tắt lúc tới giờ hẹn thì lần đó mất (không bù).
- Node chạy đủ: `trigger`, `condition`, `delay`, `update_field` (chỉ `source` và `channel` của lead), `approval`, `webhook` (host phải nằm trong allowlist). Node khác trả `not_implemented` và lần chạy chuyển `failed`.
- Workflow chỉ chạy khi `status = active`. Bật workflow cần cap `automation_workflows.configure` và `isAutomationApprover` (chức vụ `ceo`, `ceo-*`, `ceo_*`, hoặc `mkl`). `admin`, `super-admin`, `mkt-01`, `mkt01` không được duyệt hay bật.
- Sửa trần chi phí: chỉ CEO và MKL. Super-admin xem được, không sửa. Mỗi lần sửa ghi `AdminAuditService`.
- Chưa cấu hình trần global, hoặc chưa cấu hình trần của khách khi lần chạy có khách, thì bước có phí bị chặn (`waiting_budget`). Không có số tiền mặc định trong code.
- `project_id` là UUID nullable, không khóa ngoại. Schema `seo_aeo` chưa có trên DB của app.

## Postgres

App nối **PostgreSQL 15.18**, database `rnosaidb`, qua cổng host **5433** (container `rnosai-postgres`, `postgres:15-alpine`). Postgres 18 trên cổng 5432 là cụm khác (`pttshop`), không phải DB của CRM API.

Migration chỉ thêm cột, bảng, và nới CHECK trạng thái execution. Không đổi `status` của workflow đang có (một dòng `draft`).

Chạy migration lúc deploy, sau `pg_dump` đúng DB `rnosaidb` trên cổng 5433. Chưa chạy trong đợt code này.

## Cài worker (tự làm, không cài sẵn)

1. `pg_dump` database `rnosaidb` trên cổng 5433.
2. Áp `deploy/sql/automation-engine-w1.sql` vào đúng DB đó.
3. Build API (`npm run build` trong `services/ptt-crm-api`) để có `dist/worker.main.js`.
4. Copy unit:

```bash
sudo cp deploy/systemd/ptt-automation-worker.service /etc/systemd/system/ptt-automation-worker.service
sudo systemctl daemon-reload
```

5. Để tắt: giữ `AUTOMATION_WORKER_ENABLED=false`. `systemctl start` sẽ thoát ngay với mã 0. `Restart=on-failure` không kéo lại process đó.
6. Khi muốn chạy job: sửa unit hoặc drop-in thành `AUTOMATION_WORKER_ENABLED=true`, rồi `sudo systemctl restart ptt-automation-worker`. Lần start đó mới tạo schema `pgboss`.

User của unit là `deploy`, giống `ptt-crm-api`. `MemoryMax=300M`.

## Biến môi trường

Tên biến, không ghi giá trị bí mật:

- `AUTOMATION_WORKER_ENABLED`
- `AUTOMATION_WEBHOOK_ENC_KEY` — khóa mã hóa `webhook_secret_enc`. Không có khóa mặc định. Thiếu khóa thì webhook trigger tắt và API trả `webhook_trigger_disabled`.

Webhook vào: `POST /api/v1/automation-hooks/:workflowId` với header `X-Automation-Timestamp` (unix giây) và `X-Automation-Signature` (hex HMAC-SHA256 của `timestamp + "." + raw body`). Lệch quá 5 phút thì từ chối.

## Màn hình

- `/crm/automation` — khách hàng, dự án, trạng thái, lần chạy. Giữ chạy thử khô. **Chạy ngay** khi workflow đang active và có quyền configure.
- `/crm/automation/executions/:id` — timeline từng bước.
- `/crm/automation/approvals` — duyệt / từ chối. Từ chối bắt buộc ghi chú.
- `/admin/automation/budget` — trần toàn hệ thống, allowlist webhook, hạn duyệt. Nút lưu chỉ hiện với CEO và MKL.
