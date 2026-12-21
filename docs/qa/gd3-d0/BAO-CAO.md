# Báo cáo GĐ3a đợt D0: nền, 16 cờ, WorkflowPort, mock ghi Meta

Nhánh `feat/meta-agent-gd3-d0`, tạo từ tag `prod-2026-12-19` (`4c2e1d81`, trùng `origin/main`). Không merge, không deploy, không đụng server hay DB production. Chưa có migration (để D1). Không gọi Meta hay LLM thật.

## File đã thêm / sửa

| File | Thay đổi |
|---|---|
| `ptt_meta/agent_flags.py` | Thêm 15 cờ máy chủ GĐ3 (đợt `D*`), `GD3_UI_FLAGS`, `KILL_K0`, `gd3_flag_names()`, `kill_k0_engaged()`. Chấp nhận mã đợt `D` |
| `services/ptt-crm-api/src/meta-agent/meta-agent-flags.ts` | Cùng danh mục và thứ tự. Thêm `META_AGENT_GD3_UI_FLAGS`, `META_AGENT_KILL_K0`, `gd3FlagNames()`, `killK0Engaged()` |
| `services/ops-web/src/lib/meta-agent/flags.ts` | `metaAgentGd3Enabled()` (chưa trang nào gọi) |
| `services/ptt-crm-api/.env.example`, `services/ops-web/.env.example` | 15 cờ + `PTT_META_AGENT_KILL_K0=0`; cờ trang `=0` |
| `docs/meta-agent-flags.md` | Mục "Cờ GĐ3" và ghi chú công tắc khẩn cấp `KILL_K0` |
| `ptt_meta/workflow_port.py` | **Mới.** Protocol `WorkflowPort`, kiểu `WorkflowStep` / `WorkflowJob` / `WorkflowTimer`, `InMemoryWorkflowAdapter`, khung `PostgresWorkflowAdapter` và SQL hợp đồng |
| `ptt_meta/meta_write_mock.py` | **Mới.** `MetaWriteMock` + `FakeClock` |
| `tests/test_meta_agent_gd3_d0_flags.py`, `..._workflow_port.py`, `..._write_mock.py`, `..._no_llm.py` | **Mới.** 44 test (cờ 7, WorkflowPort 13, mock 20, kiểm tĩnh LLM 4) |
| `services/ptt-crm-api/src/meta-agent/meta-agent-flags.spec.ts` | Thêm 3 test Jest cho cờ GĐ3 |
| `tests/test_meta_agent_flags.py`, `tests/test_meta_agent_gd2_c0.py` | Nhận thêm mã đợt `D`. Vẫn giữ số đếm 20 cờ GĐ1 và 17 cờ GĐ2 |
| `docs/qa/gd3-d0/baseline.md` | SHA tag, Q-D1..Q-D5, lộ trình GĐ3a/GĐ3b, cổng pilot, số liệu baseline |

Không file runtime nào gọi tới module hay hàm mới. Cờ tắt thì hành vi đang chạy không đổi.

## Danh mục 16 cờ (mặc định OFF)

Cột "Đợt" là đợt dự kiến gắn hành vi. Đây là đề xuất, cần anh duyệt khi bắt đầu từng đợt.

| Cờ | Đợt |
|---|---|
| `PTT_META_AGENT_CR_CORE_ENABLED` | D1 |
| `PTT_META_AGENT_KILL_SWITCH_ENABLED` | D3 |
| `PTT_META_AGENT_BREAKERS_ENABLED` | D3 |
| `PTT_META_AGENT_WRITE_GATEWAY_ENABLED` | D4 |
| `PTT_META_AGENT_POLICY_LIVE_ENABLED` | D5 |
| `PTT_META_AGENT_CR_APPROVAL_ENABLED` | D6 |
| `PTT_META_AGENT_EXECUTOR_ENABLED` | D7 |
| `PTT_META_AGENT_ROLLBACK_ENABLED` | D8 |
| `PTT_META_AGENT_TOKEN_ROTATION_ENABLED` | D9 |
| `PTT_META_AGENT_L2_AUTO_ENABLED` | D10 |
| `PTT_META_AGENT_L3_PLAYBOOKS_ENABLED` | D10 |
| `PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED` | D13 |
| `PTT_META_AGENT_AUDIENCES_ENABLED` | D14 |
| `PTT_META_AGENT_EXPERIMENTS_ENABLED` | D11 (GĐ3b) |
| `PTT_META_AGENT_BANDIT_ENABLED` | D12 (GĐ3b) |
| `NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED` | cờ trang ops-web |

`PTT_META_AGENT_KILL_K0` (mặc định `0`) là công tắc khẩn cấp. Khi bật, mọi lệnh ghi Meta bị chặn bất kể các cờ khác. D0 chưa có đường ghi thật; bộ mock đã tôn trọng công tắc này (trả `E_KILL_K0`), và cổng ghi D4 phải kiểm nó trước mọi lệnh ghi.

## Thiết kế WorkflowPort (Q-D1)

Nghiệp vụ ChangeRequest (D2–D8) chỉ gọi `WorkflowPort`, không gọi thẳng `job_queue`/`ptt_jobs` hay Temporal. Interface gồm ba nhóm:

- **Máy trạng thái:**
  - `start`, `transition`, `current_state`, `history`.
  - `transition` là compare-and-set: nếu trạng thái hiện tại khác `from_state` thì trả `WorkflowConflict`.
  - Phát lại cùng `idempotency_key` không ghi thêm bước nào.
- **Job:**
  - `enqueue` chống trùng theo `idempotency_key`. Job loại `meta_write*` bắt buộc có `meta_call_key`.
  - `claim` có lease: một job không bao giờ nằm trong tay hai worker cùng lúc; lease hết hạn thì worker khác lấy lại được.
  - `complete` / `fail` chỉ chấp nhận từ đúng worker đang giữ job. `fail` có thời điểm thử lại, hết lượt thì job chuyển `dead`.
- **Timer SLA bền:**
  - `schedule_timer(run_at, deadline_at)`, `due_timers`, `fire_timer`, `cancel_timer`.
  - `APPROVAL_SLA`: R2 4 giờ, R3 và R4 24 giờ.

Hợp đồng của `PostgresWorkflowAdapter` (triển khai SQL ở D2/D7; ở D0 mọi lệnh đều trả `NotImplementedError`):

- `CLAIM_JOB_SQL` và `DUE_TIMERS_SQL` dùng `FOR UPDATE SKIP LOCKED`.
- `ENQUEUE_JOB_SQL` dùng `ON CONFLICT (tenant_id, idempotency_key) DO NOTHING` và có cột `meta_call_key`.
- `TRANSITION_SQL` có điều kiện `AND state = %(from_state)s`.
- Mỗi transaction đặt `SET LOCAL app.tenant_id` cho RLS.
- Tên bảng `meta_workflow_jobs` / `meta_workflow_state` / `meta_workflow_timers` là đề xuất cho migration D1.

`InMemoryWorkflowAdapter` giữ cùng hợp đồng, nhận đồng hồ từ ngoài vào. Truyền cùng một store cho adapter mới là mô phỏng worker khởi động lại: timer vẫn còn và vẫn đến hạn đúng giờ.

## Kết quả test MetaWriteMock (Q-D3)

Toàn bộ 20 test xanh, chạy bằng đồng hồ ảo, không có kết nối mạng.

| Ca | Kết quả |
|---|---|
| 100 mutation trong 1 giây cho cùng (app, ad account), lần 101 | Chặn với `E_RATE_LIMIT` (mã 80004), `retry_after` sau 1 giây; tài khoản khác và app khác có cửa sổ riêng; cửa sổ trượt mở lại đúng sau 1 giây |
| 4 lần đổi ngân sách / ad set / giờ, lần 5 | Chặn với `E_BUDGET_CHANGE_LIMIT` (613/4841018) ở phút 59:59; mở lại đúng sau 1 giờ; ad set khác và trường không phải ngân sách không bị ảnh hưởng; lần bị từ chối không trừ hạn mức |
| 10 lần đổi spend cap / ngày, lần 11 | Chặn với `E_SPEND_CAP_CHANGE_LIMIT` tới 23:59:59; mở lại lúc 00:00 hôm sau; ngày tính theo múi giờ tài khoản (có test UTC+7) |
| Precondition lệch snapshot | `E_CONFLICT`, không áp dụng, trả giá trị hiện tại |
| Trùng `meta_call_key` | Chỉ áp dụng một lần; phát lại không tính QPS hay hạn mức ngân sách |
| Bơm lỗi 613/4841018, 80004, mã 4, `E_AUTH` (190), timeout | Đúng mã, không áp dụng; có thể nhắm vào một object và lặp N lần; ca "timeout sau khi đã áp dụng" được phát hiện khi phát lại cùng `meta_call_key` |
| `KILL_K0` | Chặn mọi lệnh ghi; mặc định đọc từ biến môi trường |

Mã lỗi Meta trong mock (80004, 613/4841018, 4, 190) là theo kế hoạch. Cổng ghi D4 cần đối chiếu lại với phiên bản Graph đang dùng.

## Kiểm tĩnh 0 đường gọi LLM (AC-29)

`tests/test_meta_agent_gd3_d0_no_llm.py` mở rộng kiểm tra của C14 (vốn chỉ đọc `agent_roles.py`):

- Tự quét mọi module khớp `executor*.py`, `*_executor.py`, `workflow_*.py`, `meta_write*.py`, `write_gateway*.py`. Module mới thêm sau này tự động nằm trong diện kiểm.
- Đọc import bằng AST, kể cả import đặt trong hàm, import tương đối và `__import__`.
- Lần theo chuỗi import `ptt_meta` để tìm `openai`, `anthropic`, `xai`, `ptt_meta.llm*`, chat, lời kể, hoặc chuỗi host LLM.
- File TS khớp tên executor/workflow/meta-write/write-gateway trong `src/meta-agent` không được import SDK LLM hay `*llm*`.
- Có test tự kiểm, xác nhận bộ quét bắt được cả import trực tiếp, import bắc cầu, chuỗi host và `__import__`.

## So với baseline `prod-2026-12-19`

| Bộ | Baseline | D0 | Lỗi mới |
|---|---|---|---|
| pytest `tests/test_meta_agent*.py` | 7 fail / 230 pass / 1 skip | 7 fail / **274** pass / 1 skip | 0 (cùng 7 test; +44 test D0) |
| pytest studio | 49 pass | 49 pass | 0 |
| Jest toàn bộ | 28 suite / 32 test fail, 6256 pass | 29 suite / 33 test fail, 6258 pass | 0 (xem ghi chú) |
| Vitest ops-web | 9 fail / 1771 pass | 9 fail / 1771 pass | 0 (cùng file) |
| tsc ops-web / portal-web / ptt-crm-api | 0 / 0 / 37 | 0 / 0 / 37 | 0 (trùng từng dòng) |

Ghi chú Jest: suite thêm vào danh sách fail là `meta-insights.http.spec.ts` (C21), lỗi "socket hang up" khi chạy cả bộ song song. Suite này không dính tới file D0. Chạy riêng 3 lần đều xanh 28/28. Bỏ ca chập chờn đó thì danh sách fail trùng baseline. `meta-agent-flags.spec.ts` xanh 7/7.

## Việc cần anh xác nhận

1. Nguyên văn Q-D4/Q-D5. Repo chỉ suy ra được quyết định tách GĐ3a/GĐ3b.
2. Đợt dự kiến của từng cờ trong bảng trên.
3. Điều kiện cổng pilot trước GĐ3b (hiện để `null`).
4. Tên ba bảng workflow cho migration D1.

D0 dừng ở đây, chờ anh duyệt trước khi qua D1.
