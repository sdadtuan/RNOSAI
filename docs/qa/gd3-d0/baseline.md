# Baseline GĐ3 (D0)

## Mốc code

- Tag `prod-2026-12-19` → commit `4c2e1d815f619723dacb5294953cd8e170f68e80` (trùng `origin/main` ngày 19/12/2026).
- Nội dung: GĐ2 + C23–C24 (`e03bd236`) + `feat/seo-report-xlsx` (`2657a0cb`), cộng một file báo cáo QA. Đây là đúng code đang chạy trên production, mọi cờ meta agent đều tắt.
- Nhánh D0: `feat/meta-agent-gd3-d0`, tạo từ tag này.

## Quyết định Q-D1..Q-D5

Nguyên văn các quyết định chưa có trong repo. Phần dưới đây là nội dung em đọc được từ prompt D0 và prompt merge SEO. Anh cần xác nhận lại nguyên văn, nhất là số hiệu của Q-D4 và Q-D5.

| Mã | Quyết định | Nguồn |
|---|---|---|
| Q-D1 | Máy trạng thái ChangeRequest chạy trên Postgres + `ptt_jobs`, nằm sau interface `WorkflowPort`. Nghiệp vụ D2–D8 chỉ gọi `WorkflowPort`, để sau này có thể cắm adapter Temporal mà không viết lại nghiệp vụ | Prompt D0, mục 2 |
| Q-D2 | Gộp `feat/seo-report-xlsx` vào `main` và gắn tag `prod-2026-12-19` làm mốc sạch trước D0 | Prompt merge SEO (đã xong, [PR #66](https://github.com/sdadtuan/RNOSAI/pull/66)) |
| Q-D3 | Test GĐ3 dùng mock ghi Meta, mô phỏng đúng ba giới hạn thật (100 QPS / app + ad account, 4 lần đổi ngân sách / ad set / giờ, 10 lần đổi spend cap / tài khoản / ngày). Không gọi Meta thật | Prompt D0, mục 3 |
| Q-D4 / Q-D5 | Tách GĐ3 thành hai phần. **GĐ3a** là lõi ghi an toàn D0–D10 và D13–D14. **GĐ3b** gồm M10/Bandit (D11–D12) và chỉ bắt đầu sau cổng pilot của GĐ3a. Từ prompt chỉ suy ra được quyết định này; quyết định còn lại chưa rõ nội dung | Prompt D0, phần mở đầu |

### Lộ trình

1. GĐ3a: D0 (nền, cờ, `WorkflowPort`, mock) → D1 (migration) → D2–D8 (ChangeRequest, cổng ghi, policy live, duyệt, Executor, rollback) → D9 (xoay token) → D10 (L2/L3) → D13–D14 (chiến dịch nháp, tệp đối tượng).
2. Cổng pilot sau GĐ3a.
3. GĐ3b: D11 (thử nghiệm), D12 (bandit). Cờ `PTT_META_AGENT_EXPERIMENTS_ENABLED` và `PTT_META_AGENT_BANDIT_ENABLED` giữ OFF cho tới khi qua cổng.

### Điều kiện cổng pilot

Chưa có số liệu được duyệt. Theo quy ước của dự án, ngưỡng chưa duyệt để `null`. Các mục cần chốt trước khi mở GĐ3b:

- số tenant / ad account pilot;
- số ngày chạy;
- tỉ lệ CR lỗi hoặc rollback tối đa;
- số lần chạm giới hạn tốc độ của Meta;
- không có sự cố ghi ngoài trần.

## Số liệu test trên `prod-2026-12-19`

Chạy local ngày 19/12/2026, Postgres tạm ở cổng 55444 (không dùng 5432/5433).

| Bộ | Kết quả |
|---|---|
| pytest `tests/test_meta_agent*.py` | 7 fail / 230 pass / 1 skip |
| pytest studio (signature + db) | 49 pass |
| Jest `services/ptt-crm-api` toàn bộ | 28 suite / 32 test fail, 6256 pass, 10 skip |
| Vitest ops-web | 9 fail / 1771 pass (6 file) |
| tsc ops-web / portal-web / ptt-crm-api | 0 / 0 / 37 lỗi |

Các lỗi có sẵn (đã có từ trước, cùng danh sách ở C24):

- pytest: 7 test trong `test_meta_agent_audit_log`, `audit_stub`, `brand_kb` (2), `gd2_c9`, `sac`, `tenant_scope`. Lỗi là assertion lệch danh sách khi chạy trên Postgres tạm local; chưa tìm nguyên nhân ở đợt này.
- Jest và tsc: các suite `*.integration.spec.ts` thiếu gói `@electric-sql/pglite` trên máy local, và một số lỗi kiểu ở `ai-intelligence`/`automation-engine`.
- `meta-insights.http.spec.ts` (C21) đôi khi báo "socket hang up" khi chạy cả bộ Jest song song; chạy riêng thì xanh.
