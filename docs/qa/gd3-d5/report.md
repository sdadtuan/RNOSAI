# GĐ3a D5 — Policy Engine chặn thật (live enforcement)

Nhánh `feat/meta-agent-gd3-d5`, tách từ `feat/meta-agent-gd3-d4` (`cb2dcdf7`, đã xác nhận `origin/feat/meta-agent-gd3-d4`
đúng commit này trước khi tạo nhánh). Draft PR mở về base `feat/meta-agent-gd3-d4`. Không merge, không deploy, không chạy
migration hay trỏ `DATABASE_URL` vào production. Mọi cờ GĐ3 và `PTT_META_AGENT_KILL_K0` vẫn mặc định **TẮT**.
**D5 không có migration mới**, không thêm API/route, không sửa `services/`, không có worker nền.

Tóm tắt: D5 thêm chế độ chặn thật cho Policy Engine sau cờ `PTT_META_AGENT_POLICY_LIVE_ENABLED`:
- Tham số đọc theo cấp từ `meta_policies` (platform → tenant → client → account → playbook).
- 13 bước spec 4.9.3 có biến thể live cho learning/cooldown/đợt tuần/bậc scale/cộng dồn 24h, giờ thực, giờ cấm theo múi giờ
  ad account, `E_STALE_DATA`, campaign mới R4, warm-up, PB-05 và pre-flight.
- Kết quả live được ghi vào `meta_policy_evaluations` và nối vào máy trạng thái CR (`DRAFT → POLICY_CHECK → …`) trong một
  transaction tenant.

Khi cờ D5 TẮT, `evaluate_policy` trả **đúng** `simulate_policy` và `simulate_policy` vẫn khớp
`tests/fixtures/gd3_d4_policy_snapshot_d3.json` từng byte. So với D4: **không có lỗi test mới**, thêm 78 test Python.

| Commit | Nội dung |
|---|---|
| `bc1c6138` | Phần A — khoá tham số GĐ3 + `resolve_policy_params` theo cấp + test |
| `48863d11` | Phần B — `evaluate_policy` live, `preflight_gate`, `record_live_evaluation`, `run_policy_check` + test đơn vị |
| (commit 3) | Phần C — AC-29, test Postgres tạm, báo cáo này |

---

## Quyết định đã chốt sau review D4

1. Ngưỡng cỡ mẫu tối thiểu của CB-01 và các ngưỡng null khác (CB-02/03/04/05/10) giữ null tới trước pilot.
2. CB-02 giữ theo tenant; CB-02 toàn nền tảng làm sau bằng hàm `SECURITY DEFINER` do superuser sở hữu, giống K0.
3. Cổng ghi giữ ở `write_gateway.py`; `gateway.py` không đổi.
4. `MetaWriteMock` giữ mặc định tới D7, khi đó chỉnh theo spec (613/4841018 = sửa cùng đối tượng trong 30 giây). Mã lỗi
   Meta và tên trường header quota phải đối chiếu với phiên bản Graph API thật trước pilot.
5. Trước khi deploy D3: xác nhận role chạy migration trên production là superuser, rồi `verify_k0_function_owner` phải trả
   `ok=True`.

D5 không làm lại các điểm trên.

---

## Phần A — Tham số và phân giải theo cấp (Commit 1: `bc1c6138`)

### Khoá tham số thêm (`ptt_meta/policy_params.py`, `GD3_POLICY_DEFAULTS` dòng 255)

| Khoá | Mặc định | Trạng thái |
|---|---|---|
| `ad_rejection.max_resubmits_per_ad` | 2 | MĐ (cần duyệt) |
| `ad_rejection.min_hours_between_resubmits` | 24 | MĐ |
| `new_campaign.daily_budget_r4_threshold` | `null` | chưa đặt (spec dạng `{value, currency}`, lưu `null`) |
| `warmup.account_age_days` | `null` | chưa đặt |
| `warmup.daily_cap_schedule` | `null` | chưa đặt |
| `warmup.increase_requires_approval` | `true` | MĐ |

Các khoá này nằm trong tuple riêng `GD3_POLICY_DEFAULTS`, không thêm vào `POLICY_DEFAULTS`. Lý do: danh mục GĐ2 (132 dòng),
file JSON sinh ra cho UI cài đặt GĐ2 và test chống lệch `test_meta_agent_gd2_c20` phải giữ nguyên. `policy_param(key)` và
`load_all_policy_defaults()` đọc cả hai tuple. Các khoá Phụ lục A chưa có trong danh mục (`learning.no_touch_statuses`,
`learning.unknown_status_policy`, `learning.exceptions`, `blackout.allow_protective_actions`, `blackout.allow_rollback`) được
dùng như hằng số đúng giá trị spec trong `meta_policy_live.py` (dòng 41–43).

### Phân giải theo cấp (`resolve_policy_params`, dòng 444)

| Quy tắc | Hành vi |
|---|---|
| Cờ D5 TẮT | Trả mặc định trong code, **không đọc** store (test bằng store "nổ" khi bị gọi). `simulate_policy` vẫn dùng `policy_param`. |
| Không store / không dòng | Mặc định trong code, nguồn `platform`. |
| Thứ tự ghi đè | platform → tenant → client → account → playbook; cấp sau ghi đè cấp trước. |
| Dòng được tính | Chỉ `active = TRUE`; mỗi `(scope, scope_id)` lấy **version cao nhất** (đề xuất). |
| Khớp phạm vi | tenant: `scope_id` rỗng hoặc bằng tenant id; client: `client_id`; account: `ad_account_id`; playbook: `<code>` hoặc `<client_id>:<code>`, dạng có client thắng dạng trơn (đề xuất). |
| Dạng tài liệu | Đọc cả khoá `"a.b.c"` lẫn object lồng; khoá biết trước lấy nguyên giá trị (dict như `velocity.min_hours_between_edits` không bị tách); khoá lạ ghi vào `ignored_keys`, không áp. |
| `null` | `null` ở cấp dưới **không xoá** giá trị cấp trên (ghi `null_ignored`); muốn về null phải liệt kê khoá trong `"_clear": [...]` (đề xuất). Không bao giờ thay null bằng số tự đặt. |
| Trần D2 (FR-7.31) | `risk.budget.auto_max_increase_pct`, `auto_max_decrease_pct`, `scaling.max_step_pct`, `allocation.max_step_pct` > 10 bị kẹp về 10 và ghi vào `cap_violations` (kèm cấp, policy id, version); giá trị không phải số bị bỏ qua và ghi lại (đề xuất). |
| Nguồn | `ResolvedPolicy.sources[key] = (scope, policy_id, version)`; `policy_version` = version của dòng cụ thể nhất được áp (đề xuất), `None` khi chỉ có mặc định. |

### Đọc `meta_policies` dưới RLS kiểu cũ

`meta_policies`, `meta_policy_evaluations`, `campaign_write_requests` dùng policy C4: chỉ cách ly tenant khi
`app.meta_tenant_rls = 'on'`. Chỉ đặt `app.tenant_id` thì **không** cách ly: test Postgres chứng minh role app (NOBYPASSRLS)
khi chỉ đặt `app.tenant_id = A` vẫn đếm được dòng của tenant B. Vì vậy mọi lệnh đọc/ghi D5 trên ba bảng này:
- chạy `STRICT_LEGACY_RLS_SQL` (dòng 537), đặt cả `app.meta_tenant_rls = 'on'` và `app.tenant_id` cục bộ trong transaction;
- lọc thêm `tenant_id` trong SQL (`LIST_ACTIVE_POLICIES_SQL`, `ATTACH_POLICY_SQL`, `POLICY_STATE_SQL`).

Không nới hay siết policy RLS của bảng nào, không migration. `PostgresPolicyDocumentStore` (dòng 561) mở `tenant_transaction`;
`run_policy_check` đọc policy ngay trong transaction của CR (`_PgUnit.active_policies`).

Test: `tests/test_meta_agent_gd3_d5_policy_params.py` (12 test).

---

## Phần B — Policy Engine live (Commit 2: `48863d11`)

### Điểm vào

- `meta_policy.evaluate_policy(action, context=None, *, stage="create", params=None, environ=None, now=None)` (dòng 168).
  Cờ TẮT trả `simulate_policy(action, context)` nguyên vẹn, không thêm khoá. Cờ BẬT gọi
  `meta_policy_live.evaluate_live` (dòng 729).
- Code live nằm ở mô-đun mới `ptt_meta/meta_policy_live.py`. Các bước GĐ2 đã đúng spec được **dùng lại nguyên**:
  `_step_kill_switch`, `_step_breaker`, `_step_permission`, `_step_matrix`, `_step_money`, `_step_conflict`, `_step_quota`.
  Các bước 4, 7, 8, 11, 12, 13 có biến thể live riêng. Nhờ vậy `simulate_policy` và các hàm bước cũ không đổi một dòng.
- `params` có thể là `ResolvedPolicy`, một mapping ghi đè (nguồn `context`), hoặc `None`: khi đó đọc
  `context["policy_store"]` theo tenant, nếu không có thì dùng mặc định.
- Stage lạ thì ném `ValueError("policy_stage_invalid")` (đề xuất).
- Mọi so sánh dùng `Decimal` / basis point. Giá trị null luôn được kiểm `None` an toàn, không TypeError (có test cho mọi
  khoá null).
- Kết quả live có thêm các trường:
  - `mode="live"`, `source`, `auto_eligible`, `next_cr_state`, `cr_path`, `approval_blocked`
  - `reason_codes`, `approval_count_required`, `handoff_suggested`
  - `param_sources`, `policy_version`, `cap_violations`
- Bước 7, 11 và 12 gộp nhiều luật con. FAIL đầu tiên thắng; nếu không có FAIL thì WARN (kèm cờ `require_approval` hoặc
  `on_hold`). Danh sách `sub_checks` ghi lại từng luật con để audit.

### Quyết định live

- Có FAIL thì kết quả là `DENY(rule_id)`.
- Không có FAIL thì `auto_eligible` (tức `shadow_if_l2 = ALLOW_AUTO`) chỉ đúng khi không bước nào yêu cầu người duyệt và
  bước 13 cho tự áp dụng.
- `ALLOW_AUTO` chỉ xảy ra khi mức tự chủ hiệu lực ≥ L2. Mức hiệu lực lấy `autonomy.max_level`; giá trị L2/L3 chỉ có hiệu lực
  khi cờ D10 `PTT_META_AGENT_L2_AUTO_ENABLED` bật. D5 chỉ đọc cờ này để chặn và cờ đang TẮT, nên thực tế luôn ở L1 và ra
  `REQUIRE_APPROVAL(Rx)`. Một dòng `meta_policies` không tự nâng được mức.
- `decision_code` thêm `;ON_HOLD` khi có check `on_hold`.
- `approval_count_required` (đề xuất theo FR-8.3, việc thực thi duyệt thuộc D6):
  - R2: 1
  - R3: 2 (media buyer + Approver)
  - R4: 2 (Approver + Admin, hai người khác nhau)
- Lưu ý: tăng ngân sách vẫn luôn cần người duyệt vì guard C6 (`spend_increase_guard.require_independent_model_confirmation`,
  mô hình độc lập chưa cấu hình). Đây là hành vi GĐ2, D5 giữ nguyên. Vì vậy biên "đúng 10% tự áp dụng được" của cộng dồn 24h
  được kiểm trên giảm ngân sách, còn biên bậc scale được kiểm ở luật `SCALE_STEP`.

### Bảng luật

Nguồn mặc định áp cho agent/playbook. "Người" là `source=human`. Ngoài ra `source=rollback` hoặc `action.rollback=true`
được tính là rollback.

| Bước | Luật (rule_id) | Điều kiện / biên | Kết quả live | Mã lý do | Tham số | Áp cho |
|---|---|---|---|---|---|---|
| 1 | KILL_SWITCH | như D3 | create: agent FAIL, người WARN + on_hold; approve/pre_execute: FAIL → WARN + on_hold | `E_KILL_SWITCH*` | cờ D3 | mọi nguồn (K5 như D4) |
| 2 | WRITE_BREAKER | như D4 | như trên | `E_BREAKER_*` | cờ D4 | như D4 |
| 4 | E_STALE_DATA | tuổi `>` ngưỡng → FAIL (bằng ngưỡng là còn tươi); thiếu tuổi → FAIL; ngưỡng loại hành động null → FAIL kèm lý do (đề xuất). Loại: bảo vệ (PB-01/07, pause_*) 30, ngân sách 30, cấu trúc/creative 1440 phút | DENY, chỉ cảnh báo, không tạo CR; `handoff_suggested` khi thiếu tuổi hoặc `data_error` | `E_STALE_DATA` | `data_freshness.max_age_minutes_by_action` | agent/playbook; người: PASS, ghi "không áp" (đề xuất) |
| 7 | MIN_HOURS | giờ thực `<` tối thiểu → FAIL (23,9h chặn, 24,0h qua); thiếu mốc → cần duyệt (agent) | DENY | `MIN_HOURS` | `velocity.min_hours_between_edits` | mọi nguồn trừ rollback, PB-01/07 |
| 7 | EDIT_GAP_30S | giây `<` 30 → FAIL, rollback **không** miễn | create: DENY; pre_execute: ON_HOLD | `EDIT_GAP_30S` | `velocity.meta_min_seconds_between_edits` | mọi nguồn |
| 7 | CR_PER_DAY | số CR tự động đã có hôm nay `>=` 10 → FAIL (CR thứ 11); thiếu số đếm → cần duyệt | DENY | `CR_PER_DAY` | `velocity.max_agent_crs_per_day_per_ad_account` | agent/playbook (người và rollback không đếm, đề xuất) |
| 7 | SHIFT_PCT | đã dịch + hành động `>` 30% → FAIL (đúng 30% qua); thiếu tổng hôm nay → cần duyệt (agent) | DENY | `SHIFT_PCT` | `velocity.max_budget_shift_pct_per_day` | mọi nguồn trừ rollback |
| 7 | VELOCITY | `max_abs_change_per_day` null | WARN "chưa kiểm" | — | `risk.budget.max_abs_change_per_day` | — |
| 8 | BLACKOUT | giờ ad account trong `[start, end)`: 05:59 trong, 06:00 ngoài. Giờ lấy từ `local_time`, hoặc `now` (UTC) + `account_timezone` (IANA, `zoneinfo`) | WARN + on_hold, không DENY; `hold_until_local` | `E_BLACKOUT` | `blackout.windows_ad_account_tz` | mọi nguồn (spec 4.9.5, đề xuất cho người); miễn rollback, PB-01/07 |
| 8 | BLACKOUT | không xác định được giờ (thiếu, hoặc múi giờ sai) | agent: on_hold; người: WARN "chưa kiểm" | `E_BLACKOUT_TIME_UNKNOWN` (đề xuất) | — | — |
| 11 | LEARNING | trạng thái LEARNING / UNKNOWN / thiếu → FAIL (`treat_as_learning`) | DENY | `E_LEARNING` | hằng số Phụ lục A | agent/playbook, hành động tối ưu (tăng/giảm/realloc ngân sách, `ad_copy_apply`, `targeting_change`); ngoại lệ PB-01, PB-07, AUD-27 (`playbook_code` hoặc `trigger_code`), `hard_cap_breach`, rollback; người: WARN nhãn "sẽ làm học lại" |
| 11 | LEARNING_COOLDOWN | ngày sau thay đổi lớn `<` 7 → FAIL (6 chặn, 7 qua); thiếu mốc → cần duyệt (trừ `no_significant_edit`) | DENY | `E_LEARNING_COOLDOWN` | `learning.cooldown_days_after_significant_edit` | như trên |
| 11 | LEARNING_SIGNIFICANT | % ngân sách `>=` 20 (đề xuất ≥) | WARN thông tin | — | `learning.budget_change_significant_pct` | như trên |
| 11 | CHANGE_BATCH | đợt đã dùng `>=` 2 và không thuộc đợt đang mở (`batch_open` / `batch_id`) → không tự áp dụng; thiếu số đợt → cần duyệt | REQUIRE_APPROVAL + `defer_to_next_batch` (đề xuất, không DENY) | `E_BATCH_FULL` (đề xuất) | `change_batching.max_batches_per_week` | agent/playbook, thay đổi không khẩn (khẩn: PB-01/07, `urgent`) |
| 11 | SCALE_STEP | tăng `>` 10% → cần duyệt (10% qua; 10,01%/10,1% cần duyệt) | REQUIRE_APPROVAL | — | `scaling.max_step_pct` | agent/playbook, `budget_increase` |
| 11 | SCALE_STEP_GAP | bậc trước `<` 3 ngày → cần duyệt hoặc hoãn (2 ngày chặn tự áp dụng, 3 ngày qua); thiếu mốc → cần duyệt (trừ `first_scale_step`) | REQUIRE_APPROVAL | — | `scaling.min_days_between_steps` | như trên |
| 11 | SCALE_CRM_CONFLICT | `crm_conflict` | DENY | `E_CRM_CONFLICT` | — | như trên |
| 12 | PREFLIGHT | xem mục pre-flight | BLOCK: DENY; WARN: cần duyệt; chưa chạy: cần duyệt | `E_PREFLIGHT_*` | — | hành động nội dung (`ad_copy_apply`, `content_publish_unreviewed`, `sac_targeting_or_creative_change`, `activate`) và gửi lại ad |
| 12 | PB05_RESUBMIT | đã gửi lại `>=` 2 → FAIL, khoá ad với agent, chuyển người; thiếu số lần → FAIL; cách lần trước `<` 24h → cần duyệt (23,9h chặn tự gửi, 24h qua) | DENY / REQUIRE_APPROVAL | `E_RESUBMIT_LIMIT` (đề xuất) | `ad_rejection.*` | agent/playbook; người: WARN ghi chú (kháng nghị do người) |
| 12 | WARMUP | tuổi ad account `<` `warmup.account_age_days`, hoặc `has_spend_history=false` → tăng ngân sách cần duyệt; không biết cả hai → "chưa kiểm warm-up" | REQUIRE_APPROVAL | — | `warmup.*` | `budget_increase` |
| 12 | WARMUP_CAP | lịch null → "chưa kiểm"; lịch dạng `[{until_day, value, currency}]` (đề xuất) và chi dự kiến `>` trần → FAIL; khác tiền tệ → cần duyệt | DENY (đề xuất) | `E_WARMUP_CAP` | `warmup.daily_cap_schedule` | như trên |
| 12 | NEW_CAMPAIGN_R4 | `activate`: ngưỡng null → giữ R3, ghi `param_missing`; ngân sách ngày `>` ngưỡng hoặc tổng campaign mới trong ngày `>` ngưỡng → R4 (bằng ngưỡng giữ R3); ngưỡng thiếu/khác tiền tệ hoặc thiếu ngân sách ngày → R4 (đề xuất, không quy đổi) | nâng R4, 2 người | — | `new_campaign.daily_budget_r4_threshold` | mọi nguồn |
| 12 | ACCOUNT_HEALTH / GUARD | CB-08/CB-09 dùng kết quả bước 2 khi cờ breaker bật; mô hình độc lập, cỡ mẫu null | ghi chú | — | — | — |
| 13 | RISK | ma trận R với tham số đã phân giải (`r2_max_*`, `max_objects_per_request`, trần auto ≤ 10). Cộng dồn 24h: tổng \|%\| trong `budget_changes_24h` + hành động `<=` 10% mới tự áp dụng (6%+4% qua; 6%+4,1% cần duyệt); thiếu lịch sử với agent → cần duyệt, không coi là 0. `pause_*` luôn cần duyệt (Q-D5 A). Tham số null: R2 bound null → R3, trần auto null → không tự áp dụng (đề xuất) | `risk_level`, `shadow_if_l2`, `cumulative_24h_pct` | — | `risk.*` | mọi nguồn (thiếu lịch sử chỉ chặn agent) |

### Khác biệt theo stage (`_hold_instead` dòng 171, `_cr_path` dòng 711)

| Stage | Kill switch / breaker / quota / giờ cấm | 30 giây | FAIL khác | `next_cr_state` |
|---|---|---|---|---|
| create | agent: DENY (D3/D4); người: WARN + on_hold; giờ cấm/quota: on_hold | DENY | DENY → `REJECTED_BY_POLICY` | DENY → `REJECTED_BY_POLICY`; cần duyệt → `PENDING_APPROVAL`; ALLOW_AUTO → `SCHEDULED` (on_hold → `SCHEDULED → ON_HOLD`) |
| approve (D6 gọi) | FAIL → WARN + on_hold (`converted_from: FAIL`) | DENY | DENY → `approval_blocked = true`, `next_cr_state = None` (CR giữ PENDING_APPROVAL, đề xuất) | `SCHEDULED`, hoặc `ON_HOLD` khi on_hold (`APPROVED → SCHEDULED → ON_HOLD` do D6 làm) |
| pre_execute (D7 gọi) | FAIL → WARN + on_hold | WARN + on_hold | DENY → `ON_HOLD` (đề xuất: giữ để kiểm lại, D3 resume sẽ hết hạn sau 24h) | `EXECUTING`, hoặc `ON_HOLD` |

Ở approve/pre_execute, dữ liệu, learning, giờ cấm, kill switch và breaker đều được đọc lại tại thời điểm gọi, vì mỗi lần gọi
chạy lại toàn bộ 13 bước.

### Pre-flight (`preflight.preflight_gate`, dòng 86)

`run_preflight` và đầu ra hiện có không đổi. `preflight_gate(result, required=True)` chỉ đọc kết quả:
- BLOCK → FAIL `E_PREFLIGHT_BLOCK`.
- WARN → WARN + `require_approval`, mã `E_PREFLIGHT_WARN`.
- PASS → PASS.
- Verdict không đọc được → FAIL.
- Chưa chạy (`ran=False`) với hành động cần pre-flight → WARN + cần duyệt, mã `E_PREFLIGHT_NOT_RUN` (đề xuất).
- Không cần pre-flight thì PASS.

Metadata audit giữ `ruleset_version`, `verdict` và `rule_id`/`verdict` từng check. Lý do chi tiết không được giữ, giống
`save_check`. Gate chỉ được gọi từ pipeline live, tức chỉ khi cờ D5 bật.

### Ghi `meta_policy_evaluations` (`meta_policy_live.py` dòng 836–907)

- `record_live_evaluation(cur, *, tenant_id, result, cr_id=None, recommendation_id=None, environ=None)` chỉ ghi khi đủ ba
  điều kiện: cờ D5 BẬT, `result.mode == "live"`, và stage ∈ {create, approve, pre_execute}. Ngược lại trả `None` và không
  chạy SQL (có test con trỏ "nổ"). Simulate GĐ2 vẫn dùng `publish_simulation` như cũ.
- `id` UUID sinh phía ứng dụng.
- `decision` lưu `decision_code`, có `;ON_HOLD` (đề xuất). TS chỉ đọc dòng `stage='simulate'`, nên không bị ảnh hưởng.
- `checks` gồm 13 kết quả bước, cộng thêm một mục `POLICY_AUDIT` ghi:
  - `decision_code`, `source`, `applied_level`, `auto_eligible`, `next_cr_state`
  - `reason_codes`, `approval_count_required`
  - `policy_version`, `param_sources`, `cap_violations`
- Trước khi INSERT luôn chạy `STRICT_LEGACY_RLS_SQL`.

### Nối máy trạng thái CR (`change_requests.run_policy_check`, dòng 491)

- Chỉ chạy khi cả `cr_core_enabled` và `policy_live_enabled` đều bật. Thiếu một trong hai thì ném `PolicyLiveDisabled`
  (đề xuất); CR giữ `DRAFT`, không ghi gì.
- Chỉ drive stage `create`. `approve` và `pre_execute` ném `policy_stage_unsupported`: D6/D7 sẽ tự gọi `evaluate_policy` +
  `record_live_evaluation` trong luồng của mình (đề xuất). CR không ở `DRAFT` ném `status_conflict`.
- Mọi việc diễn ra trong một transaction tenant (`repo.unit`):
  1. Đọc policy của tenant (`active_policies`).
  2. `DRAFT → POLICY_CHECK` với khoá idempotency `policy:create:<cr_id>`.
  3. Chạy `evaluate_policy`.
  4. Ghi evaluation.
  5. `attach_policy` gắn `policy_evaluation_id`, `risk_level` (chỉ khi thuộc R0–R4) và `policy_version`
     (`COALESCE` giữ giá trị cũ nếu null).
  6. Đi theo `cr_path`, mỗi bước dùng khoá `policy:create:<cr_id>:<state>`.
- `REJECTED_BY_POLICY` là trạng thái kết thúc nên khoá đối tượng được nhả bằng `transition_in_unit` có sẵn.
- Gọi lại cùng CR: tìm thấy bước `policy:create:<cr_id>` thì trả `replayed=True` với evaluation id đã lưu, không đánh giá
  lại và không ghi thêm dòng.
- `ChangeRequestUnit` thêm 4 phương thức tối thiểu cho cả unit bộ nhớ và Postgres: `active_policies`,
  `record_policy_evaluation`, `attach_policy`, `policy_state`. `InMemoryChangeRequestStore` thêm `evaluations` và
  `policies`, và rollback cả `evaluations` khi có lỗi. `create_change_request`, luồng Recommendation → CR của D2 và TS
  `change-requests` không đổi.

Test: `tests/test_meta_agent_gd3_d5_policy_live.py` (57 test), phủ mọi biên trong C2.

---

## Phần C — AC-29, Postgres tạm, so sánh, dọn dẹp

### AC-29

`PY_PATTERNS` của `tests/test_meta_agent_gd3_d0_no_llm.py` thêm `preflight*.py`, `policy_params*.py` và `meta_policy*.py`
(mục cuối là đề xuất, để quét cả mô-đun mới `meta_policy_live.py`). Test khẳng định `ptt_meta.preflight`,
`ptt_meta.policy_params`, `ptt_meta.meta_policy` và `ptt_meta.meta_policy_live` nằm trong tập quét. `llm_paths == []`
cho cả bốn mô-đun và `ptt_meta.change_requests`, kể cả import bắc cầu của `preflight` (`autonomy`, `sac_audit`,
`tenant_scope`…). Không phải dừng vì lý do LLM.

### Test Postgres tạm (`tests/test_meta_agent_gd3_d5_db.py`, 9 test)

Thiết lập:
- Postgres 16 tạm `/tmp/pgd5`, cổng **55450**, chỉ nghe `127.0.0.1`, DB `rnosai_d5_test`.
- DB được dựng theo thứ tự: migration dự án (239/243 như D4), `ad-insights-index` (không `-1`), seed
  `docs/qa/gd3-d1/seed-old-crs.sql`, rồi D1 → D2 → D3.
- Role app `gd3_d5_rls_app` có `LOGIN NOSUPERUSER NOBYPASSRLS`.
- Biến `PTT_META_GD3_D5_TEST_DATABASE_URL`. Test bỏ qua nếu tên DB không chứa `test`, hoặc cổng là 5432/5433, hoặc không có
  cổng.

| Test | Kiểm |
|---|---|
| `TestNoD5Migration` | không có file `gd3-d5*.sql` |
| `test_override_order_active_rows_cap_and_tenant_isolation` | ghi đè tenant → client → account; dòng inactive bị bỏ; trần 15 kẹp về 10; `policy_version` của account; tenant B không thấy dòng của A và ngược lại; cờ TẮT không đọc store |
| `test_app_tenant_id_alone_does_not_isolate_legacy_tables` | chỉ `app.tenant_id` thì vẫn thấy dòng tenant B (đúng hành vi C4); bật `app.meta_tenant_rls` thì 0 dòng; INSERT dòng tenant B bị RLS chặn; strict mà không có tenant thì đọc 0 dòng ở cả 3 bảng |
| `test_write_read_isolation_check_and_fk` | ghi evaluation (`REQUIRE_APPROVAL(R2);ON_HOLD`, `checks` có `POLICY_AUDIT`), cờ TẮT không ghi, tenant B không đọc được; stage lạ → `CheckViolation`; gắn evaluation của tenant B vào CR tenant A → `ForeignKeyViolation`; gắn đúng tenant thì được |
| `test_end_to_end_states_locks_evaluation_and_replay` | `REJECTED_BY_POLICY` và nhả `meta_cr_object_locks`; `PENDING_APPROVAL` giữ khoá, `risk_level=R2`; ALLOW_AUTO (L2 + cờ D10 trong env test) → `SCHEDULED`; giờ cấm → `SCHEDULED → ON_HOLD` với đúng khoá bước workflow; gọi lại thì `replayed`, vẫn 1 evaluation |
| `test_account_policy_row_drives_the_decision` | dòng `meta_policies` cấp account (freshness 5 phút) làm CR bị `REJECTED_BY_POLICY`, `policy_version=6`, `param_sources` trỏ đúng policy id |
| `test_either_flag_off_keeps_draft` | thiếu một trong hai cờ thì CR giữ `DRAFT`, không có evaluation |
| `test_legacy_policies_unchanged_and_no_bypassrls_role` | 3 bảng giữ RLS + FORCE với policy C4 gốc; role app không super, không BYPASSRLS; không có role BYPASSRLS nào ngoài superuser |
| `test_schema_unchanged_by_d5_code` | snapshot schema trước/sau như D4 (`docs/qa/gd3-d1/snapshot.sql`) không đổi |

Chạy 2 lần liên tiếp đều `9 passed`. Test tự dọn các dòng `meta_policies` nó thêm, và xoá dòng cấp platform/tenant của tenant
A/B khi bắt đầu.

### Lệnh đã chạy

```
python3 -m pytest tests/test_meta_agent_gd3_d5_policy_params.py tests/test_meta_agent_gd2_c0.py tests/test_meta_agent_gd2_c20.py
python3 -m pytest tests/test_meta_agent_gd3_d5_policy_live.py tests/test_meta_agent_gd3_d4_policy.py tests/test_meta_agent_gd3_d0_no_llm.py
PTT_META_GD3_D5_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55450/rnosai_d5_test \
  python3 -m pytest tests/test_meta_agent_gd3_d5_db.py        # 2 lần liên tiếp
zsh /tmp/gd3_d5_pytest_cmp.sh d4 .worktrees/meta-agent-gd3-d4  # rồi d5, lần lượt
zsh /tmp/gd3_d5_js_cmp.sh                                      # Jest, Vitest, tsc: d4 rồi d5, lần lượt
```

Trước mỗi bộ đều kiểm dung lượng đĩa (còn khoảng 17 GB). Các bộ chạy tuần tự, DB được reset từ template trước mỗi lượt.

### So sánh với D4 (chạy lần này, D4 = `cb2dcdf7`)

| Bộ | D4 | D5 | Ghi chú |
|---|---|---|---|
| pytest `test_meta_agent*.py` có DB | 7 failed / 452 passed / 1 skipped | 7 failed / 530 passed / 1 skipped | cùng 7 test lỗi có sẵn; +78 test D5 |
| pytest `test_meta_agent*.py` không DB | 2 failed / 382 passed / 76 skipped | 2 failed / 452 passed / 84 skipped | cùng 2 lỗi; +70 đạt, +8 bỏ qua (8 test cần DB của D5) |
| pytest `test_meta_studio*.py` | 49 passed | 49 passed | |
| Jest `services/ptt-crm-api` (`--maxWorkers=4`, có DB) | 28 suite / 32 test lỗi, 6296 đạt, 10 skip | 28 suite / 32 test lỗi, 6296 đạt, 10 skip | danh sách test lỗi giống hệt (`diff` rỗng); `meta-insights.http.spec.ts` không gặp "socket hang up" nên không phải chạy lại |
| Vitest `services/ops-web` | 6 file / 9 test lỗi, 1771 đạt | 6 file / 9 test lỗi, 1771 đạt | danh sách file lỗi giống hệt |
| `tsc --noEmit` ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | 37 lỗi giống hệt từng dòng; `tsbuildinfo` đã revert |

7 test Python lỗi có sẵn, giống hệt D4:
- `audit_log` (chặn update/delete)
- `audit_stub` (null sink)
- `brand_kb` × 2
- `gd2_c9` (PDF)
- `sac` (cách ly tenant)
- `tenant_scope` (up/down/up)

Không có test cũ nào phải sửa ngoài `test_meta_agent_gd3_d0_no_llm.py`, nơi chỉ thêm mẫu tên file và khẳng định cho AC-29.

Test mới (đếm bằng `--collect-only`): 12 (`policy_params`) + 57 (`policy_live`) + 9 (`d5_db`: 8 cần DB, 1 không) = 78.

### Dọn dẹp Postgres tạm

Đã dừng Postgres tạm (`pg_ctl -D /tmp/pgd5 -m fast stop`) và xoá thư mục dữ liệu `/tmp/pgd5` cùng log. Cổng 55450 không còn
tiến trình nghe. Script so sánh (`/tmp/gd3_d5_*.{py,sh}`) chỉ nằm ở `/tmp`, không commit. Worktree D4 sạch, `tsbuildinfo`
đã revert.

---

## Đề xuất / câu hỏi cần anh duyệt

1. Khoá GĐ3 nằm trong tuple riêng `GD3_POLICY_DEFAULTS` để không đổi danh mục, JSON và UI của GĐ2. Có muốn đưa vào UI cài
   đặt ở batch sau không?
2. `new_campaign.daily_budget_r4_threshold` lưu `null`; tài liệu policy được dùng dạng `{value, currency}` hoặc một số.
   Ngưỡng thiếu hoặc khác tiền tệ ad account thì nâng R4, không quy đổi.
3. Phân giải: version cao nhất cho mỗi `(scope, scope_id)`; `<client>:<playbook>` thắng `<playbook>`; null không xoá, trừ
   khi khoá nằm trong `_clear`; khoá lạ bị bỏ qua và ghi lại; trần > 10 bị kẹp về 10 và ghi `cap_violations`;
   `policy_version` lấy từ dòng cụ thể nhất được áp.
4. Dòng `scope='platform'` được đọc từ chính các dòng của tenant (bảng không có tenant nền tảng dùng chung qua RLS). Nếu cần
   policy nền tảng chung, làm sau theo cách K0 (hàm `SECURITY DEFINER`).
5. Múi giờ ad account chỉ lấy từ context (`account_timezone`, hoặc cột `campaign_write_requests.account_timezone` do người
   gọi truyền vào). `meta_ad_account_settings` khoá theo `client_channel_account_id` nên D5 không tự tra.
6. Mức hiệu lực L2/L3 chỉ có hiệu lực khi cờ D10 `PTT_META_AGENT_L2_AUTO_ENABLED` bật (D5 chỉ đọc để chặn).
7. `approval_count_required`: R2 = 1, R3 = 2, R4 = 2 (việc thực thi duyệt thuộc D6).
8. Đợt tuần đầy: REQUIRE_APPROVAL kèm `defer_to_next_batch`, không DENY; mã `E_BATCH_FULL`.
9. Hai bậc scale gần nhau, hoặc gửi lại ad dưới 24h: REQUIRE_APPROVAL (không hoãn tự động ở D5).
10. Thiếu dữ liệu với agent không bao giờ được coi là 0 để tự áp dụng. Danh sách: lịch sử 24h, số CR hôm nay, tổng dịch
    chuyển, mốc lần sửa, mốc thay đổi lớn, mốc bậc scale, số đợt. Tất cả đều dẫn tới REQUIRE_APPROVAL. Riêng số lần gửi lại
    bị thiếu thì DENY.
11. Giờ cấm áp cho cả CR của người (spec 4.9.5 không giới hạn nguồn); không xác định được giờ với agent thì on_hold, mã
    `E_BLACKOUT_TIME_UNKNOWN`.
12. FR-9.28 (độ tươi) và FR-7.26 (learning) chỉ chặn agent/playbook; với CR của người chỉ ghi nhận, không chặn. CR/ngày
    không đếm CR của người và rollback.
13. pre_execute: FAIL không thuộc nhóm giữ (ví dụ dữ liệu cũ) thì CR → `ON_HOLD` thay vì `CANCELLED`. approve: DENY thì
    chặn duyệt, CR giữ `PENDING_APPROVAL`.
14. Pre-flight chưa chạy với hành động nội dung → REQUIRE_APPROVAL; `activate` cũng nằm trong nhóm cần pre-flight.
15. Warm-up: định dạng lịch `[{until_day, value, currency}]`; vượt trần → DENY `E_WARMUP_CAP`.
16. `meta_policy_evaluations.decision` lưu `decision_code`.
17. `run_policy_check` chỉ drive stage create; thiếu cờ thì ném `PolicyLiveDisabled`.
18. Đếm 24h cộng tổng |%| của mọi lần đổi (cả tăng lẫn giảm) trên cùng đối tượng (chặt hơn việc tách theo chiều).
19. Thay đổi lớn tính theo `>= 20%` (spec không ghi rõ biên).
20. Câu hỏi schema: không cần cột mới. Lưu nguồn tham số trong `checks` (JSONB) đã đủ để audit.

---

## Xác nhận

- Không merge, không deploy, không đụng server/DB production (`rs.pttads.vn`, `portal.pttads.vn`, cổng 5432/5433). DB test
  chỉ chạy trên Postgres tạm cổng 55450, tên DB chứa `test`.
- Mọi cờ GĐ3 và `PTT_META_AGENT_KILL_K0` vẫn TẮT. Cờ chỉ được bật trong `environ` truyền vào test.
- Không gọi Meta thật, không gọi LLM, test không dùng mạng.
- Không tạo role BYPASSRLS. Không nới hay siết policy RLS nào. Không sửa migration D0–D3, các file `.down.sql`, hay
  migration GĐ2. Không có migration D5.
- Không sửa `services/`, không thêm API/route, không có worker nền.
- `simulate_policy` khớp `tests/fixtures/gd3_d4_policy_snapshot_d3.json` từng byte khi cờ D5 TẮT, kể cả khi chỉ bật riêng
  cờ D3/D4. `evaluate_policy` khi cờ TẮT trả đúng `simulate_policy`.
- Không in, log hay commit secret, `.env` thật, `database.db`, `html-templates*`, hay PDF khách.

**DỪNG sau D5**, chờ anh duyệt trước khi qua D6.
