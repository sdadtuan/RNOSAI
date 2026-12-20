# Báo cáo GĐ3a D10 — Mức tự chủ L2/L3 và playbook bảo vệ

Nhánh `feat/meta-agent-gd3-d10`, tách từ `98a5b170` (đầu D9). PR nháp, base `feat/meta-agent-gd3-d9`. Không merge, không deploy.

Ba commit:

1. `e3919de3` — Phần A: xử lý các điểm còn lại sau review D9.
2. `8afa0202` — Phần B: cổng L1→L2, tự áp dụng L2, trì hoãn/hoàn tác, hạ cấp, FR-7.12.
3. Commit thứ ba — Phần C: cổng L3, PB-01/07/08, AC-29, test Postgres, báo cáo này.

**Tóm tắt:** mọi chức năng mới nằm sau hai cờ đã có sẵn từ D0 là `PTT_META_AGENT_L2_AUTO_ENABLED` và `PTT_META_AGENT_L3_PLAYBOOKS_ENABLED` (đều OFF). Khi tắt cờ, hành vi giống hệt D9. Không có migration, không có route mới, không có worker. Kết quả so sánh với D9: danh sách test lỗi giống hệt; chỉ có thêm 74 test mới, tất cả đều qua.

---

## 1. Quyết định sau review D9 và Phần A

| Mục | Đã làm |
|---|---|
| A1 — rollback DRAFT hết hạn | Thêm `rollback_cr_expired` và `refuse_expired_rollback` trong `change_requests.py`. Một CR rollback đã có `meta_response.rollback.expired` sẽ bị từ chối với mã `rollback_expired` ở mọi tầng: `run_policy_check` (cả đường server lẫn gọi trực tiếp), `approve_change_request` và executor. CR ở lại DRAFT, không ghi thêm evaluation hay bước workflow, có audit `change_request.rollback_expired_refused`. Không cần cờ. Rollback DRAFT chưa đến hạn vẫn chạy như D9. |
| A2 — đường lưu đề xuất ngân sách | Kết quả khảo sát: đường GET `fetch_budget_recommendations()` chỉ đọc, không lưu gì, và không có đường lưu nào khác. Thêm `publish_budget_recommendations_from_fetch(store, tenant_id, client_id=…)`, hàm nội bộ chạy trong `tenant_context`: đọc và lưu trên cùng một kết nối, nên `action.old` lấy từ snapshot cấu trúc mới nhất **của đúng tenant đó** (không có snapshot thì None). Chưa nối vào route hay worker nào; job D13 sẽ gọi nó theo từng tenant. |
| A3 — phân trang verify | `run_verify_pass` đọc các CR SUCCESS/PARTIAL/MONITORING theo trang bằng con trỏ `(created_at, id)` (`all_in_states`), nên không còn bỏ sót CR thứ 101 trở đi. Timer vẫn giới hạn `limit` mỗi lượt vì chỉ là gợi ý. |
| A4 — log giải mã ở các kênh khác | Thêm `log_channel_decrypt` cho Zalo, Google, ESP, GSC và GA4. Sự kiện `token_vault.decrypt` có thêm trường `channel` và chỉ ghi khi cờ D9 bật. Không bao giờ ghi token, khoá hay blob. Lỗi khi ghi log được nuốt đi, không làm hỏng việc giải mã. |

Phần A không sửa test cũ nào; test mới nằm trong `tests/test_meta_agent_gd3_d10_review_d9.py` (19 test).

## 2. Phần B — L1 → L2

### B0. Khảo sát

- `meta_autonomy_settings` (GĐ2) có CHECK `level IN ('L0','L1')`, theo từng ad account, không có `action_type`. Không lưu được L2 vào đây nếu không đổi migration, mà migration GĐ2 thì bị cấm sửa.
- `campaign_write_requests` đã có sẵn `autonomy_level`, `execute_after`, `undo_until` (từ D1).
- `meta_trust_scores` (theo account × action_type × ngày), `meta_backtest_runs` và `meta_shadow_actions` (đã có `ad_account_id` và `playbook_code` từ migration c12) đủ dữ liệu cho cổng.
- `meta_playbook_runs` bắt buộc `run_id` của luồng agent GĐ2, nên không dùng cho lượt chạy playbook D10.

### Lưu trữ không cần migration

Mỗi sự kiện (nâng mức, hạ mức, fact, yêu cầu chờ, đóng băng, lượt chạy playbook) là **một dòng `meta_policies` mới** với:

- `active = FALSE`, `scope = 'account'`, `scope_id` = ad account;
- `document.meta_autonomy = {seq, kind, at, client_id, actor_id, …}`.

Sổ này chỉ ghi thêm, không bao giờ UPDATE. Khi ghi trên Postgres, code giữ `pg_advisory_xact_lock` theo (tenant, account) để `seq` không trùng. Vì D5 resolve và snapshot D3 chỉ đọc `active = TRUE`, các dòng này không ảnh hưởng gì tới policy. RLS tenant của `meta_policies` giữ nguyên; test DB chứng minh tenant B không thấy, không UPDATE/DELETE được và không chèn được dòng mang tenant_id của A.

### Cổng L2 (`ptt_meta/l2_gate.py`) — mười hai điều kiện, thiếu dữ liệu là trượt

| Điều kiện | Ngưỡng | Nguồn dữ liệu |
|---|---|---|
| l2_flag | cờ L2 bật | env |
| write_readiness | tenant có cả admin_tenant lẫn approver | `tenant_role_assignments` |
| l1_four_weeks | ở L1 liên tục ≥ 28 ngày | `meta_autonomy_settings` (chuỗi L1 hiện tại) |
| decided_proposals | ≥ 30 quyết định | `meta_trust_scores.n_decisions` |
| acceptance_rate | ≥ max(0,60; policy) | `meta_trust_scores.acceptance_rate` |
| shadow_agreement | ≥ max(0,80; `shadow.min_agreement_rate`) | `meta_trust_scores.shadow_agreement_rate` |
| trust_score | FR-7.34 (eligible, improve_72h, rollback ≤ worsen_tolerance); ngưỡng null thì trượt | `meta_trust_scores` |
| backtest | `passed` và `l2_ready`; ngưỡng backtest null thì trượt | `meta_backtest_runs` |
| policy_violations | 0 lần DENY của CR agent/playbook trong `trust_score.window_days` | `meta_policy_evaluations` ⨝ CR |
| kill_switch_rollback_test | có fact `kill_switch_rollback_test` passed | sổ (do admin ghi qua `record_fact`) |
| token_scope | có `ads_management`; mảng rỗng thì trượt (`token_unknown`) | `client_channel_accounts.token_scopes` |
| two_person_approval | một admin_tenant và một approver, hai người khác nhau | luồng request/confirm |

Dòng trust score cũ hơn 1 ngày được coi là không có dữ liệu (mức "đề xuất").

### Luồng nâng mức

- `request_promotion`: người gửi là admin hoặc approver, cổng (trừ điều kiện hai người) phải qua, rồi ghi một dòng `pending`.
- `confirm_promotion`: người thứ hai phải khác người gửi và có vai trò bù cho đủ cặp. Cổng được kiểm tra lại đầy đủ tại thời điểm xác nhận. Yêu cầu chờ hết hạn theo SLA R4.
- Kết quả là một bản ghi `promoted` L2, theo từng (account, action_type).

### Cách tính mức hiệu lực

Mức hiệu lực = min(`autonomy.max_level` của policy, `AutonomyGrant` do server đọc trong transaction của CR).

- Grant chỉ do server tạo, qua `AutonomyHook` trong `run_policy_check_server` và trong `_pre_execute` của executor.
- Grant do người gọi tự đưa vào ctx bị xoá; khoá `_autonomy_grant` nằm trong `FORBIDDEN_FACT_KEYS`.
- `autonomy_level` do người gọi đưa vào chỉ có thể hạ mức, không nâng được.
- Khi cờ L2 bật mà không có grant, mức tối đa là L1.

### AC-6

Ở L2, CR tự áp dụng khi:

- thay đổi ngân sách ≤ 10% và tổng thay đổi trong 24h vẫn trong giới hạn;
- không phải R3/R4;
- không phải pause, kích hoạt hay tăng ngân sách — các hành động này vẫn cần người (tăng ngân sách bị guard mô hình độc lập chặn);
- giới hạn số CR mỗi ngày vẫn áp dụng.

Kill switch và breaker phải đang được thực thi (cả hai cờ bật), và `data_age_minutes` phải biết được; thiếu một điều kiện thì về L1.

### Trì hoãn và hoàn tác

- Khi ALLOW_AUTO, CR đi thẳng vào SCHEDULED không cần chữ ký, với `execute_after` = now + `autonomy.pre_execute_delay_minutes` (15; PB-01/PB-07 là 0). `autonomy_level` và `meta_response.autonomy` được ghi trong cùng transaction.
- Trước khi chạy, mức và điều kiện được kiểm tra lại. Nếu tụt dưới L2 hoặc không còn đủ điều kiện tự áp dụng, CR chuyển ON_HOLD (`autonomy_level_dropped` / `auto_not_eligible`).
- Sau khi chạy SUCCESS/PARTIAL: `undo_until` = executed_at + `autonomy.undo_window_hours` (24).
- Huỷ trong lúc chờ: dùng `cancel_scheduled_change_request` sẵn có.

### Hạ cấp

| Nguyên nhân | Mức sau khi hạ |
|---|---|
| Breaker CB-05 hoặc CB-11 | L1; ghi dòng `demoted` vào sổ (actor `system:autonomy`), phải qua cổng lại |
| Breaker CB-04 | L0 |
| Kill switch đang chặn | L0 |
| GĐ2 đặt account về L0 | L0 |
| Không có dòng `meta_autonomy_settings` | L1 |
| Ngưỡng delay/undo bị null | L1 |
| PB-07 đang đóng băng và hành động là tối ưu hoá | L1 |

Hạ mức thủ công qua `demote` có hiệu lực ngay, cho admin_tenant, approver hoặc media_buyer, không cần cờ.

### FR-7.12

`auto_rollback` sẵn có hoạt động với CR tự áp dụng: tạo CR rollback, source `rollback`, người gửi `AUTO_ACTOR`. Tuy nhiên rollback của một lần **giảm** là một lần **tăng**, nên guard mô hình độc lập đưa nó vào PENDING_APPROVAL (xem câu hỏi 2). Lần rollback tự động thứ hai trong 72h chỉ là gợi ý (`auto_rollback_cap`). Thay đổi do người duyệt chỉ được gợi ý rollback.

### Test cũ đã sửa ở Phần B (thay đổi hành vi có chủ đích)

- `tests/test_meta_agent_gd3_d5_policy_live.py`:
  - Thêm `l2_grant()` và `GrantHook`.
  - `test_l1_never_auto_and_no_self_raise`: policy L2 cộng cờ mà không có grant giờ ra REQUIRE_APPROVAL; ALLOW_AUTO cần grant.
  - `test_increase…`, `test_blackout_is_hold_not_deny` và `test_pause_needs_a_person_at_l2` nay truyền grant.
  - `test_auto_schedules_and_blackout_holds` dùng `GrantHook()` và có thêm kiểm tra: grant giả trong ctx → PENDING_APPROVAL.
- `tests/test_meta_agent_gd3_d5_db.py`: `_GrantHook(account)` được truyền khi chạy ở chế độ AUTO.

Lý do: D5 cho ALLOW_AUTO chỉ dựa vào `autonomy.max_level` của policy. D10 yêu cầu thêm cổng do server kiểm tra.

## 3. Phần C — L2 → L3 và playbook bảo vệ

### Cổng L3 (`ptt_meta/l3_gate.py`)

Áp dụng cho từng (tenant, client, ad account, playbook), với playbook ∈ {PB-01, PB-07, PB-08}. Playbook khác bị từ chối với mã `l3_playbook_not_allowed` (đề xuất).

Mười điều kiện, thiếu dữ liệu hoặc ngưỡng null là trượt:

- `l3_flag`: cờ L3 bật;
- `account_at_l2`: account đang có grant L2 còn hiệu lực;
- `l2_four_weeks`: ở L2 ≥ 28 ngày;
- `undo_rollback_rate`: ≤ 10% trên mọi dòng trust score;
- `shadow_two_weeks`: có shadow ≥ `shadow.min_days` (14) theo `meta_shadow_actions.playbook_code`;
- `test_account_trial`: có fact `test_account_trial` của playbook đó, được ghi bằng `record_fact(…, playbook_code=…)`;
- `backtest`: backtest của playbook qua;
- `trust_score`: Trust Score qua;
- `no_cb11_in_window`: không có CB-11 mở hay mới mở trong `trust_score.window_days`;
- `admin_approval`: được admin_tenant duyệt.

`promote_playbook_l3` ghi một bản ghi `promoted` L3 cho playbook đó.

### Playbook (`ptt_meta/playbook_l3.py`) — mã tất định, 0 LLM, 0 lệnh gọi Meta

Thứ tự kiểm tra trong một lượt chạy:

1. playbook có hợp lệ không;
2. cờ L3;
3. kill switch (K0–K4, K4 theo từng playbook);
4. replay theo `run_key` (FR-7.15);
5. giới hạn số lượt chạy mỗi ngày: `MAX_RUNS_PER_DAY` = 24 (đề xuất);
6. chế độ: **live** nếu có grant L3, account ở L2 và cờ bật; nếu không thì **shadow** (chỉ audit kế hoạch, không tạo gì).

Mỗi lượt chạy được ghi vào sổ với kind `playbook_run`.

**PB-01 — vượt trần chi tiêu ngày**

- Đọc `caps.daily_spend_per_client` / `caps.daily_spend_per_ad_account` (mặc định null, kiểu UNSET). Cả hai null → chỉ audit (`cap_unset`). Không biết số đã chi → chỉ audit.
- Khi vượt trần: tạo CR pause cho các đối tượng chi nhiều nhất trước, tối đa `risk.max_objects_per_request`. Các CR đi qua `create_change_request` (source `playbook`, idempotency key `playbook:PB-01:<run>:<object>`) rồi `run_policy_check_server`.
- Pause vẫn **chờ người duyệt** (Q-D5 A). Policy live sẵn có cho PB-01 chạy trong giờ blackout. Lock đối tượng giữ mỗi đối tượng chỉ có một CR mở.
- Giới hạn dữ liệu: số chi trong ngày và danh sách đối tượng do bên gọi truyền vào từ insights/snapshot đã lưu; D10 không tự đọc Meta.

**PB-07 — sự cố đo lường**

- Điều kiện: có chi tiêu 24h, và ít nhất một trong `pixel_events_24h`, `capi_events_24h`, `crm_leads_24h` bằng 0.
- Hành động: audit và ghi bản ghi `freeze` vào sổ (không đổi schema). Trong lúc đóng băng, các hành động tối ưu (`budget_increase`, `budget_reallocate`, `raise_cap`, `scale`) bị hạ về L1, nên cần người duyệt. Hành động bảo vệ (giảm ngân sách, pause) vẫn chạy.
- **Cách gỡ băng:** admin_tenant hoặc approver gọi `lift_freeze(…, reason)`, hoặc một lượt PB-07 sau thấy mọi tín hiệu đã có lại thì tự ghi `unfreeze`.
- Giới hạn dữ liệu: thiếu tín hiệu hoặc thiếu số chi → chỉ audit (`signals_unknown`).

**PB-08 — sự cố account, billing hoặc token**

- `token_error = E_AUTH` → mở CB-01. Billing có vấn đề, hoặc trạng thái account khác ACTIVE → mở CB-08. Breaker mở ở scope ad_account qua `open_breaker`.
- Không tạo CR. Không biết trạng thái account → chỉ audit.

Kill switch và breaker luôn thắng: kill switch chặn từ trước khi chạy; breaker tác động qua policy của từng CR. Không có worker hay timer.

### AC-29

`tests/test_meta_agent_gd3_d0_no_llm.py`:

- Thêm vào `PY_PATTERNS`: `autonomy*.py`, `trust_score*.py`, `backtest*.py`, `playbook*.py`, `l2_*.py`, `l3_*.py`.
- Thêm `D10_MODULES` = `autonomy`, `autonomy_grant`, `autonomy_promotion`, `autonomy_repo`, `trust_score`, `backtest`, `l2_gate`, `l3_gate`, `playbook_l3`. Với mỗi module có `assertIn` và `llm_paths == []`.

Kết quả: 6/6 qua, **không có đường import bắc cầu nào tới LLM** (kể cả các module GĐ2 `autonomy`, `trust_score`, `backtest`). Không nới test.

### Test mới

| File | Số test | Nội dung |
|---|---|---|
| `test_meta_agent_gd3_d10_review_d9.py` | 19 | Phần A |
| `test_meta_agent_gd3_d10_autonomy.py` | 31 | Cổng L2 (từng điều kiện thiếu → trượt, ngưỡng null, dữ liệu cũ), request/confirm, AC-6, trì hoãn/hoàn tác, hạ cấp, FR-7.12, snapshot D3 byte-identical khi cờ D5 tắt |
| `test_meta_agent_gd3_d10_playbooks.py` | 14 | Cổng L3 (mỗi điều kiện thiếu → trượt), playbook khác bị từ chối, chế độ shadow, PB-01 (trần null → chỉ audit; vượt trần → pause chờ người; replay; lock), PB-07 (đóng băng chặn tối ưu nhưng không chặn bảo vệ; gỡ băng; hồi phục), PB-08 (CB-08 / CB-01), K4 chặn playbook |
| `test_meta_agent_gd3_d10_db.py` | 10 | Postgres (xem bên dưới) |

Ở Phần C, helper `promote()` trong `test_meta_agent_gd3_d10_autonomy.py` đổi một dòng: đặt `score_date` theo đồng hồ hiện tại, để các test L3 (đã tua đồng hồ 29 ngày) không dùng điểm trust cũ.

### Test Postgres (`tests/test_meta_agent_gd3_d10_db.py`)

**Điều kiện chạy:**

- Chỉ chạy khi có `PTT_META_GD3_D10_TEST_DATABASE_URL`, tên DB chứa "test", và cổng khác 5432/5433; ngược lại thì skip.
- Role ứng dụng `gd3_d10_rls_app` LOGIN NOSUPERUSER NOBYPASSRLS.
- Dựng DB như D9: migration dự án (239/243; 4 file lỗi giống các lần trước) → `docs/qa/gd3-d1/seed-old-crs.sql` → D1 → D2 → D3.

**Các case:**

- Lưu nâng mức L2 và đọc lại theo tenant; tenant B không thấy và không đổi được dữ liệu của A (RLS chặn UPDATE, DELETE, và INSERT mang tenant_id của A).
- CR tự áp dụng L2: SCHEDULED (không chữ ký, `autonomy_level` = L2, `execute_after` +15 phút) → `not_due` → SUCCESS trên MetaWriteMock (`undo_until` = executed + 24h) → MONITORING → auto-rollback, CR rollback ở PENDING_APPROVAL. Khi tắt cờ, giống D9.
- Rollback DRAFT hết hạn: chạy lại policy check → `rollback_expired`; CR vẫn DRAFT, không ghi thêm evaluation.
- `run_verify_pass` với hơn 100 CR (105): đọc đủ trong một lượt, không trùng.
- Đường lưu đề xuất ngân sách: lấy snapshot của tenant A (90000); chiến dịch của tenant B → None.
- PB-08 mở CB-08 qua `PostgresCircuitBreakerStore`, tenant B không thấy, không tạo CR, replay đúng.
- PB-01 tạo 2 CR pause ở PENDING_APPROVAL (source `playbook`); tenant B không thấy; mock không ghi lần nào.
- Schema và RLS giống hệt trước khi chạy; không có role BYPASSRLS nào ngoài superuser; không có file SQL gd3-d10.

**Kết quả:**

- Hai lần chạy liên tiếp: `10 passed` / `10 passed`.
- Chạy bằng python3 hệ thống: `10 passed`.

### Lệnh đã chạy

```bash
# Postgres tạm: /tmp/pgd10, cổng 55457 (initdb trust, chỉ 127.0.0.1)
PTT_META_GD3_D10_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55457/rnosai_d10_test \
  /tmp/d10venv/bin/python -m pytest -q tests/test_meta_agent_gd3_d10_db.py   # chạy 2 lần
/tmp/d10venv/bin/python -m pytest -q tests/test_meta_agent_gd3_d10_*.py tests/test_meta_agent_gd3_d0_no_llm.py \
  tests/test_meta_agent_gd3_d5_policy_live.py                               # 128 passed, 9 skipped (DB)
```

### So sánh tuần tự D9 (`98a5b170`) với D10

Chạy lần lượt, không song song. Trước khi chạy, ổ đĩa còn 16 GiB trống; sau khi chạy còn 13 GiB. Mỗi bộ được reset DB từ template trước khi chạy. Bên D10 là worktree D10 có các file Phần C. `/tmp/d9venv` không còn, nên cả hai bên đều dùng `/tmp/d10venv`.

| Bộ test | D9 (đo trong lần chạy này) | D10 | Danh sách lỗi |
|---|---|---|---|
| pytest có DB (venv) | 7 failed / 801 passed / 1 skipped | 7 failed / 875 passed / 1 skipped | giống hệt |
| pytest có DB (python3 hệ thống) | 7 failed / 769 passed / 33 skipped | 7 failed / 843 passed / 33 skipped | giống hệt |
| pytest không DB (python3) | 2 failed / 653 passed / 154 skipped | 2 failed / 718 passed / 163 skipped | giống hệt |
| Studio | 49 passed | 49 passed | — |
| Token (python3) | 3 failed / 24 passed / 1 skipped | 3 failed / 24 passed / 1 skipped | giống hệt |
| Token (venv) | 27 passed / 1 skipped | 27 passed / 1 skipped | — |
| GĐ2 autonomy/trust/backtest/shadow/agent-loop (c7, c10–c14, c16, c19_scope) | 29 passed / 17 skipped | 29 passed / 17 skipped | — |
| Jest (`--maxWorkers=4`) | 32 failed / 6311 passed / 10 skipped | 32 failed / 6311 passed / 10 skipped | giống hệt |
| Vitest | 9 failed / 1771 passed | 9 failed / 1771 passed | giống hệt |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | giống hệt |

Số liệu D9 khớp đúng với baseline trong prompt. Có thêm 74 test (= 19 + 31 + 14 + 10), tất cả đều qua.

Các lỗi đã có từ trước, giống nhau ở cả hai bên:

- `test_meta_agent_audit_stub` (sink mặc định);
- `test_meta_agent_gd2_c9` PDF (`unicode_font_missing`);
- `audit_log` / `brand_kb` / `sac` / `tenant_scope` khi chạy có DB;
- ba test token khi chạy bằng python3 hệ thống (thiếu `cryptography`).

### Dọn Postgres tạm

`pg_ctl stop` xong, cổng 55457 không còn lắng nghe, `/tmp/pgd10` đã xoá (không bị chặn). Log `/tmp/pgd10*.log` và venv `/tmp/d10venv` vẫn còn; có thể xoá tay bất cứ lúc nào.

---

## 4. Câu hỏi cần anh quyết định

1. **Lưu L2/L3 — có cần migration không?** D10 dùng sổ trên `meta_policies` (dòng inactive, chỉ ghi thêm), chạy được và có RLS. Nếu muốn có bảng riêng, đây là bản nháp **đề xuất (không commit file .sql)**:

   ```sql
   -- Đề xuất, CHƯA áp dụng
   CREATE TABLE meta_autonomy_grants (
     id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), client_id uuid NOT NULL,
     ad_account_id text NOT NULL, action_type text, playbook_code text,
     kind text NOT NULL CHECK (kind IN ('promoted','demoted','pending','fact','freeze','unfreeze','playbook_run')),
     level text CHECK (level IN ('L0','L1','L2','L3')), record jsonb NOT NULL, actor_id text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (tenant_id, id)
   );
   ALTER TABLE meta_autonomy_grants ENABLE ROW LEVEL SECURITY; ALTER TABLE meta_autonomy_grants FORCE ROW LEVEL SECURITY;
   -- policy tenant giống ptt_meta_tenant_meta_autonomy_settings; trigger append-only giống meta_policy_evaluations
   ```

2. **Tăng ngân sách ở L2** vẫn bị guard mô hình độc lập chặn, nên rollback của một lần giảm tự động cũng phải chờ người duyệt. Giữ nguyên, hay cho rollback tự động được miễn guard này?
3. **PB-01 ở L3:** theo Q-D5 A, pause vẫn chờ người. Có cho PB-01 pause tự áp dụng ở L3 không? Hiện tại là không.
4. **Thời gian trì hoãn 15 phút và cửa sổ hoàn tác 24h** (hiện là mặc định MĐ trong `policy_params`): giữ nguyên hay đổi?
5. **Ai duyệt L1→L2:** hiện tại cần cả admin_tenant lẫn approver (hai người khác nhau). Có muốn chỉ cần admin không?
6. **Fact "kill switch + rollback test" và "thử playbook trên account test"** hiện do admin ghi vào sổ bằng `record_fact`. Có nên lấy từ một nguồn khác (biên bản QA, job) không?
7. **`token_scopes` rỗng** hiện làm cổng L2 trượt (`token_unknown`), vì các dòng cũ chưa đồng bộ scope. Đồng ý không?
8. **Đề xuất mới:** `MAX_RUNS_PER_DAY` = 24; trust score cũ hơn 1 ngày bị coi là không có dữ liệu; mã `l3_playbook_not_allowed`.

## 5. Cam kết

- Không merge, không deploy, không đụng server hay DB production (rs.pttads.vn, portal.pttads.vn, cổng 5432/5433).
- Mọi cờ GĐ3 (16 cờ) và K0 vẫn OFF. Không thêm cờ mới (hai cờ L2/L3 đã có từ D0).
- Không gọi Meta thật (chỉ qua WriteQuotaGate + MetaWriteMock, đọc lại qua reader mock), không gọi LLM thật, không mở kết nối mạng trong test.
- Không dùng khoá hay token thật; không đọc `.env` thật. Không in, log, audit hay commit khoá, token, blob, `.env`, `database.db`, `html-templates*` hay PDF khách.
- Không có role BYPASSRLS, không nới policy RLS, không tắt trigger append-only.
- Không sửa migration D0–D3, GĐ0–GĐ2 hay các file `.down.sql`; không thêm file `.sql`.
- Không thêm API, route hay controller; không sửa `ptt_temporal/*`; không có worker, vòng lặp hay timer; không làm M10, thông báo hay UI.
- Snapshot D3 byte-identical khi cờ D5 tắt.
- `meta_response` chỉ được ghi qua các hàm merge; `cr_edits` và `kill_switch_halt` không bao giờ bị ghi đè.

**Dừng ở đây, chờ anh duyệt trước khi sang D13.**
