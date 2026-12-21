# Baseline GĐ3 (D0)

## Mốc code

- Tag `prod-2026-12-19` → commit `4c2e1d815f619723dacb5294953cd8e170f68e80` (trùng `origin/main` ngày 19/12/2026).
- Nội dung: GĐ2 + C23–C24 (`e03bd236`) + `feat/seo-report-xlsx` (`2657a0cb`), cộng một file báo cáo QA. Đây là đúng code đang chạy trên production, mọi cờ meta agent đều tắt.
- Nhánh D0: `feat/meta-agent-gd3-d0`, tạo từ tag này.

## Quyết định Q-D1..Q-D5

Nguyên văn quyết định của anh Tuấn (bổ sung ở D1):

| Mã | Quyết định của anh Tuấn | Điều kiện kèm theo |
|---|---|---|
| Q-D1 | ptt_jobs + state machine Postgres | Tách lớp trừu tượng để sau này chuyển sang Temporal được |
| Q-D2 | Gộp feat/seo-report-xlsx vào main trước, rồi tách D0 | CI xanh và gắn tag trước khi tách (đã xong: tag prod-2026-12-19 = 4c2e1d81) |
| Q-D3 | Chạy mock Meta, song song chuẩn bị ad account thử | Mock phải mô phỏng giới hạn tốc độ của Meta |
| Q-D4 | Tách GĐ3a và GĐ3b | Cổng pilot nằm sau GĐ3a |
| Q-D5 | Giữ bộ mặc định của spec | Mọi tham số chỉnh được qua meta_policies, có audit |

Giải thích kèm theo:

- **Q-D1:** Worker lấy việc bằng FOR UPDATE SKIP LOCKED; handler idempotent và mọi lần gọi Meta đều có khoá chống trùng; timer lưu trong DB (run_at, deadline_at) để SLA 4h và 24h sống sót khi restart. Workflow nằm sau interface (WorkflowPort) để chuyển sang Temporal mà không viết lại nghiệp vụ.
- **Q-D2:** Gộp 6 commit SEO, chạy toàn bộ test, gắn tag prod-2026-12-19, tách D0 từ commit đó.
- **Q-D3:** Mock mô phỏng mutation tối đa 100 QPS cho mỗi cặp app và ad account; ngân sách mỗi ad set đổi tối đa 4 lần mỗi giờ, vượt thì bị chặn 1 giờ; đổi spend cap của tài khoản tối đa 10 lần mỗi ngày. Ad account thử nội bộ dùng token system user, ngân sách tối thiểu, chiến dịch tạo ở trạng thái paused.
- **Q-D4:** Tách như đề xuất. Lõi ghi và an toàn (D0–D10, D13–D14) là phần rủi ro cao nhất, nên cần test nội bộ sớm. M10 và Bandit (D11–D12) tối ưu thêm trên nền đó, và chỉ có ý nghĩa khi đã có dữ liệu thật từ GĐ3a. Cổng pilot nên đặt sau GĐ3a, vì lúc đó các cơ chế an toàn đã được kiểm chứng.
- **Q-D5:** Giữ và chỉnh dần qua meta_policies. Bộ mặc định khớp tốt với giới hạn của Meta: tối đa 10 CR tự động mỗi ngày thấp hơn nhiều so với mức Meta cho đổi ngân sách. Việc giữ pause_* cần người duyệt cũng hợp lý, vì lệnh dừng chạy quảng cáo cần quyền ads_management và nên nằm sau bước phê duyệt khi do agent thực hiện.

Bộ mặc định Q-D5 (spec 10.2):

- SLA duyệt: R2 = 4 giờ, R3 = 24 giờ, R4 = 24 giờ (2 người).
- Giờ cấm 00:00–06:00 theo múi giờ ad account.
- `min_hours_between_edits` ngân sách: 24 giờ.
- Tối đa 10 CR tự động / ngày / ad account.
- Tổng % dịch chuyển / ngày: 30%.
- `pause_ad` / `pause_adset` / `pause_campaign` vẫn cần người duyệt ở L2.

Mọi tham số chỉnh được qua `meta_policies` và có audit.

### Lộ trình

1. GĐ3a: D0 → D1 (migration) → D2–D8 (CR, kill switch, breaker, policy live, duyệt, Executor, rollback) → D9 (token) → D10 (L2/L3) → D13 (API + audit + thông báo) → D14 (ops-web + NFR-R.5 + UI-QA).
2. Cổng pilot sau GĐ3a. Điều kiện cổng pilot giữ null cho tới khi chủ dự án chốt.
3. GĐ3b: D11 (M10 phần 1: campaign nháp ép PAUSED + upload creative), D12 (M10 phần 2: A/B test, Custom/Lookalike audience, creative bandit). Các cờ `PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED`, `PTT_META_AGENT_AUDIENCES_ENABLED`, `PTT_META_AGENT_EXPERIMENTS_ENABLED`, `PTT_META_AGENT_BANDIT_ENABLED` giữ OFF cho tới khi qua cổng.

### Đợt gắn hành vi của 16 cờ (kế hoạch GĐ3 mục 6.1)

| Cờ | Đợt |
|---|---|
| `PTT_META_AGENT_CR_CORE_ENABLED` | D2 |
| `PTT_META_AGENT_KILL_SWITCH_ENABLED` | D3 |
| `PTT_META_AGENT_BREAKERS_ENABLED` | D4 |
| `PTT_META_AGENT_WRITE_GATEWAY_ENABLED` | D4 |
| `PTT_META_AGENT_POLICY_LIVE_ENABLED` | D5 |
| `PTT_META_AGENT_CR_APPROVAL_ENABLED` | D6 |
| `PTT_META_AGENT_EXECUTOR_ENABLED` | D7 |
| `PTT_META_AGENT_ROLLBACK_ENABLED` | D8 |
| `PTT_META_AGENT_TOKEN_ROTATION_ENABLED` | D9 |
| `PTT_META_AGENT_L2_AUTO_ENABLED` | D10 |
| `PTT_META_AGENT_L3_PLAYBOOKS_ENABLED` | D10 |
| `PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED` | D11 (GĐ3b) |
| `PTT_META_AGENT_AUDIENCES_ENABLED` | D12 (GĐ3b) |
| `PTT_META_AGENT_EXPERIMENTS_ENABLED` | D12 (GĐ3b) |
| `PTT_META_AGENT_BANDIT_ENABLED` | D12 (GĐ3b) |
| `NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED` | D14 |

### Điều kiện cổng pilot

`null` cho tới khi chủ dự án chốt. Các mục cần chốt trước khi mở GĐ3b:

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
