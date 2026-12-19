# GĐ3a D6 — Approval Engine (R2/R3/R4, Sửa & Duyệt, Từ chối, Huỷ, SLA/EXPIRED)

Nhánh `feat/meta-agent-gd3-d6` được tách từ `feat/meta-agent-gd3-d5` tại `73685f78`. Trước khi tạo nhánh, em đã xác nhận
`origin/feat/meta-agent-gd3-d5` đúng là commit này. Draft PR mở về base `feat/meta-agent-gd3-d5`.

Phạm vi và giới hạn:
- Không merge, không deploy, không chạy migration, không trỏ `DATABASE_URL` vào production.
- Mọi cờ GĐ3 và `PTT_META_AGENT_KILL_K0` vẫn mặc định **TẮT**.
- **D6 không có migration mới.** Không thêm API, route hay controller; không sửa guard hay `TENANT_ROLE_TEMPLATES`.
- Không có worker nền và không dùng timer Postgres.

Tóm tắt: D6 thêm `ptt_meta/cr_approvals.py` sau cờ `PTT_META_AGENT_CR_APPROVAL_ENABLED`.
- Người ký được xác định theo role_code mà tenant đã gán trong `tenant_role_assignments` (đọc từ DB). Vai trò do người gọi
  truyền vào không bao giờ được tin.
- Có đủ các luồng: Duyệt, Sửa & Duyệt, Từ chối (bắt buộc lý do), Huỷ, SLA/EXPIRED, và chặn tạo lại CR giống hệt trong 24 giờ.
- Mỗi thao tác chạy trong **một transaction**, khoá dòng CR bằng `SELECT … FOR UPDATE`.
- Khi duyệt, policy luôn được **kiểm lại ở stage `approve`** theo **giờ server + `account_timezone` của CR**.

So với D5: **không có lỗi test mới**, thêm 61 test Python và 8 test Jest. Khi cờ D6 TẮT, hành vi D2–D5 không đổi:
`meta_policy` / `meta_policy_live` không bị sửa, và snapshot `gd3_d4_policy_snapshot_d3.json` vẫn qua.

| Commit | Nội dung |
|---|---|
| `39f72453` | Phần A — RBAC duyệt theo role_code, FR-8.10, bản TS thuần + test |
| `b53dccd4` | Phần B — approve / edit & approve / reject / cancel, policy stage approve theo giờ server, SLA/EXPIRED, chặn tạo lại 24 giờ + test |
| (commit 3) | Phần C — AC-29, test Postgres tạm trên cổng 55451, báo cáo này |

---

## Quyết định đã chốt sau review D5

1. D5 và 20 đề xuất đã được duyệt.
2. **Điểm review #1 (kiểm policy khi duyệt).** `approve_change_request` và `edit_and_approve_change_request` luôn làm
   những việc sau trong cùng transaction với chữ ký (`cr_approvals._sign`, dòng 682):
   - gọi `evaluate_policy(stage="approve")`;
   - ghi `meta_policy_evaluations` qua `unit.record_policy_evaluation(evaluation_row(...))`, cùng đường mà
     `record_live_evaluation` dùng;
   - gắn `policy_evaluation_id` lên CR.

   Nếu policy DENY: không ghi chữ ký, evaluation vẫn được commit, CR ở nguyên `PENDING_APPROVAL`, rồi raise
   `approval_blocked_by_policy`. Nếu cờ D5 TẮT thì raise `policy_live_required` (fail-closed) trước khi chạm DB.
3. **Điểm review #2 (không tin `local_time` của caller).** `server_policy_context` (dòng 325) dựng context như sau:
   - bỏ `local_time`, `now`, `account_timezone`, `local_hour`, `local_date`, `timezone` do caller gửi;
   - lấy `account_timezone` từ cột của CR;
   - đặt `now` bằng giờ server (UTC, có tz; chỉ test mới tiêm được).

   Giờ địa phương vì vậy luôn bằng giờ server quy theo múi giờ của CR. Không cần sửa `meta_policy_live`: hàm
   `account_local_time` đã tự tính từ `now + account_timezone` khi không có `local_time`.

---

## A0 — Khảo sát hiện trạng

**`tenant_role_templates` (DB, `docs/specs/2026-12-15-meta-agent-tenant-rbac.sql`)** có 6 role_code:

| role_code | caps trong DB |
|---|---|
| `admin_tenant` | `meta_agent:configure`, `meta_policy:edit`, `meta_killswitch:tenant`, `tenant_users:manage` |
| `approver` | `meta_campaign_write:approve_high`, `content:approve_ca3`, `content:takedown`, `kb_source:approve` |
| `media_buyer` | `meta_campaign_write:approve`, `meta_object:pin` |
| `account_manager` | `meta_intelligence:view`, `meta_report:send`, `content:approve_ca2_am` |
| `client_viewer` | `client_portal:read` |
| `client_approver` | `client_budget:approve`, `content:approve_ca3`, `kb_source:approve` |

**`TENANT_ROLE_TEMPLATES` (TS, `meta-rbac.util.ts` dòng 42)** có cùng 6 role_code. Bản TS có thêm các cap `meta_agent_*`
cho các trang C20/C21 (tên đề xuất Q-N10).

Những điểm đã xác nhận:
- **`admin_tenant` không có cap duyệt** (`meta_campaign_write:approve*`), cả trong DB lẫn TS; test
  `test_db_templates_admin_has_no_approve_cap` và spec Jest kiểm điều này. Vì vậy D6 quyết định người ký theo **role_code**,
  không theo cap: admin_tenant ký được bước admin của R4 dù không có cap duyệt.
- **`user_ref` = JWT `sub`.** `MetaTenantRbacService.assign/check` dùng `principal.userId` lấy từ JWT nhân viên, so sánh
  `a.user_ref = $1`.
- **`submitted_by` của CR:**
  - Luồng D2 Recommendation → CR (`recommendations.service.ts` dòng 378) ghi `submitted_by = principal.userId`, tức JWT
    `sub` của người bấm chấp nhận, với `source = 'human'`.
  - Hiện **chưa có** đường nào tạo CR với `source = 'agent'`. `create_change_request` bắt buộc `submitted_by` khác rỗng.
  - Đề xuất: khi có CR do agent tạo (D7+), đặt `submitted_by = 'agent:<playbook|run>'`. Giá trị này không bao giờ trùng một
    JWT `sub`, nên luật "người tạo không tự duyệt" không chặn nhầm người thật.
- **`meta-tenant-rbac.service.ts` không sửa.** D6 không có API nên không ai cần một hàm đếm ở tầng NestJS. Logic FR-8.10 nằm
  ở Python (`tenant_write_readiness`) và bản TS thuần `crWriteReadiness`. D13 (Settings) sẽ nối vào service khi có endpoint
  bật ghi.

---

## Phần A — RBAC duyệt (Commit 1: `39f72453`)

### Ma trận ký theo role_code (`APPROVAL_STEPS_BY_RISK`, `cr_approvals.py` dòng 50)

| Mức rủi ro | Số chữ ký | Bước 1 | Bước 2 | Nguồn |
|---|---|---|---|---|
| R0 / R1 (khi cần người) | 1 | `media_buyer` / `approver` / `admin_tenant` | — | **đề xuất** (giống R2) |
| R2 | 1 | `media_buyer` (ưu tiên), hoặc `approver` / `admin_tenant` | — | FR-8.3 (media buyer); approver/admin ký R2 là **đề xuất** |
| R3 | 2 người khác nhau | `media_buyer` | `approver` | FR-8.3 |
| R4 | 2 người khác nhau | `approver` | `admin_tenant` | FR-8.3, D6 |
| không rõ (null) | như R4 | `approver` | `admin_tenant` | **đề xuất**: fail-safe |

Cách áp ma trận:
- **Mỗi người chỉ ký một bước.** Chữ ký lưu kèm role đã dùng. Khi tính lại, chữ ký chiếm bước đầu tiên còn trống có liệt kê
  role đó; chữ ký mang role không khớp bước nào thì không được tính.
- Người có nhiều vai trò dùng role của bước trống đầu tiên mà họ khớp (`role_for_signer`).
- Các role `account_manager`, `client_*` và role không biết **không bao giờ ký** CR.
- Vai trò đọc từ DB bằng `user_roles_cur`: `tenant_role_assignments JOIN tenant_role_templates`, lọc theo
  `(tenant_id, user_ref = actor_id)`. Bảng này dùng policy C4 kiểu cũ, nên code đặt `STRICT_LEGACY_RLS_SQL` (bật cả
  `app.tenant_id` và `app.meta_tenant_rls='on'`) **và** lọc `tenant_id` trong SQL.
- Các hàm duyệt không có tham số "roles", nên caller không thể truyền vai trò vào.

### Mã lỗi phần A

| Mã | Khi nào |
|---|---|
| `self_approval_forbidden` | `actor_id == submitted_by`, áp cho **mọi** mức R0–R4; khi từ chối cũng áp (người tạo thì dùng Huỷ) |
| `duplicate_approval` | Người này đã có một quyết định trên CR (UNIQUE `(tenant_id, cr_id, approver_id)`) |
| `role_not_allowed` | Không có role nào khớp một bước còn trống của mức rủi ro hiện tại; hoặc `actor_id` rỗng |

### FR-8.10

- `write_readiness(assignments)` và `tenant_write_readiness(cur, tenant_id)` trả về `{has_admin, has_approver,
  write_allowed, missing_roles, admin_user_refs}`.
- `approvers_available(...)` kiểm xem các bước còn trống có thể được ký bởi những người khác nhau, không phải người tạo và
  chưa ký hay không. Nếu không thể thì `notify_admin_tenant = True`, kèm `admin_user_refs`.
- `approve_change_request` trả `approvers` khi CR còn thiếu bước, nên D13 biết lúc nào cần báo Admin tenant.
- **Chưa nối vào đâu.** Nơi nên gọi:
  - D13: chỉ cho bật ghi (cài đặt tenant) khi `write_allowed`;
  - D10: chỉ cho lên L2 khi `write_allowed`;
  - D13 (thông báo): gửi tới `admin_user_refs` khi `notify_admin_tenant`.
- Không thêm cap nào vào DB.

### Bản TS thuần (`services/ptt-crm-api/src/meta-intelligence/meta-cr-approval.util.ts`)

- Gồm `CR_APPROVAL_FLAG`, `CR_APPROVAL_ROLES_BY_RISK`, `crApprovalRisk`, `crApprovalSteps`, `crRoleCanSign`,
  `crFilledSteps`, `crRoleForSigner`, `crWriteReadiness`, khớp với Python.
- Test Python `test_ts_matrix_matches_python` đọc file TS và so ma trận với Python.
- Spec Jest có 8 test. Không đổi `TENANT_ROLE_TEMPLATES`, route hay guard.

---

## Phần B — Approval Engine (Commit 2: `b53dccd4`)

### Cờ và transaction

- Mọi hàm thay đổi trạng thái cần `PTT_META_AGENT_CR_CORE_ENABLED` **và** `PTT_META_AGENT_CR_APPROVAL_ENABLED`; thiếu
  một trong hai thì raise `cr_approval_disabled` và không thay đổi gì.
- Duyệt và Sửa & Duyệt cần thêm `PTT_META_AGENT_POLICY_LIVE_ENABLED`; thiếu thì raise `policy_live_required`.
  Từ chối, Huỷ và hết hạn không cần cờ D5.
- Mỗi thao tác chạy trong một `repo.unit(tenant)` (một transaction tenant) và bắt đầu bằng `LOCK_CR_SQL`:
  `SELECT … FROM campaign_write_requests WHERE tenant_id = … AND id = … FOR UPDATE`, sau `STRICT_LEGACY_RLS_SQL`.
- `change_request_approvals` (RLS C24 strict) chỉ được **INSERT**, với id UUID sinh ở app, kèm `tenant_id`. Không có
  UPDATE/DELETE nào; app role trong test chỉ được cấp `SELECT, INSERT`.

### Luồng Duyệt (`approve_change_request`, dòng 781; lõi `_sign`, dòng 682)

1. Khoá dòng CR; đọc các chữ ký hiện có.
2. Nếu người này đã ký `approve` và chữ ký chưa bị huỷ do sửa, trả kết quả đã lưu với `replayed=True`: không ghi
   evaluation, không ghi chữ ký mới. Nếu họ đã có một quyết định khác thì raise `duplicate_approval`.
3. CR phải đang `PENDING_APPROVAL`, nếu không thì `status_conflict`.
4. **SLA được kiểm trước.** Nếu `now >= deadline`, CR chuyển `PENDING_APPROVAL → EXPIRED` ngay trong transaction (key
   `sla:expire:<cr_id>`, khoá được nhả), commit, rồi raise `approval_sla_expired`. Lựa chọn này là **đề xuất**: hết hạn
   ngay trong transaction thay vì chỉ từ chối, để người duyệt thấy đúng trạng thái.
5. Kiểm tự duyệt; kiểm người gọi có ít nhất một role duyệt (đọc từ DB).
6. Kiểm lại policy ở stage `approve` với context server (mục "Cách tính giờ"), ghi evaluation và gắn vào CR.
7. Nếu DENY (`approval_blocked`): commit evaluation, rồi raise `approval_blocked_by_policy` kèm `decision_code`,
   `reason_codes`, `evaluation_id`.
8. Mức rủi ro dùng để đếm chữ ký = **max(rủi ro đã lưu, rủi ro kiểm lại)**. CR được cập nhật `risk_level` lên mức cao hơn
   và không bao giờ bị hạ. Nếu cả hai đều null thì tính như R4.
9. `check_signer` chọn role cho người ký (mục Phần A), rồi INSERT chữ ký.
10. Nếu còn thiếu bước: CR ở `PENDING_APPROVAL`, kết quả trả `missing_steps` và `approvers` (FR-8.10).
11. Nếu đủ chữ ký: CR đi theo `cr_path` của policy, `APPROVED → SCHEDULED` hoặc `APPROVED → SCHEDULED → ON_HOLD`, với key
    `approval:<cr_id>:approved`, `:scheduled`, `:on_hold`. Đồng thời đặt `approved_by` = người ký cuối (đề xuất) và
    `approved_at = NOW()`.

Kết quả (`ApprovalResult`) gồm: CR, `states`, `signatures` (chữ ký còn được tính), `missing_steps`, `risk_level`,
`evaluation_id`, `decision_code`, `replayed`, `on_hold`, `deadline`, `approvers`, `context_audit`.

### Kết quả policy stage approve → trạng thái CR

| Kết quả kiểm lại (stage `approve`) | Chữ ký | Trạng thái CR | Evaluation |
|---|---|---|---|
| Đã quá SLA (kiểm trước policy) | không ghi | `EXPIRED` (`sla:expire:<cr>`), khoá nhả, raise `approval_sla_expired` | không chạy |
| DENY (`approval_blocked`, ví dụ `E_STALE_DATA`) | **không ghi** | giữ `PENDING_APPROVAL`, giữ khoá, raise `approval_blocked_by_policy` | **có ghi**, gắn vào CR |
| Cho phép, còn thiếu bước | ghi | giữ `PENDING_APPROVAL`, trả `missing_steps` | có ghi |
| Cho phép, đủ chữ ký, không hold | ghi | `APPROVED → SCHEDULED`, giữ khoá | có ghi |
| Cho phép, đủ chữ ký, hold (kill switch / breaker / quota / blackout thành WARN + on_hold, theo D5 `HOLD_RULES_APPROVE`) | ghi | `APPROVED → SCHEDULED → ON_HOLD`, giữ khoá | có ghi, `decision` kết thúc bằng `;ON_HOLD` |
| Kiểm lại nâng rủi ro (ví dụ R2 → R4) | người không hợp role mới bị `role_not_allowed`, transaction rollback | đếm theo R4: cần approver + admin_tenant | có ghi cho người hợp lệ |

### Cách tính giờ (điểm review #2)

- `server_now(now)` trả giờ server UTC; `now` tiêm vào phải có tz (naive thì `ValueError`).
- `server_policy_context(ctx_from_caller, cr_row=…, now=…)`:
  - bỏ các khoá giờ của caller;
  - `account_timezone` = cột của CR. Nếu caller gửi múi giờ khác, giá trị đó được ghi vào `context_audit`
    (`caller_account_timezone`);
  - `tenant_id`, `client_id`, `source`, `ad_account_id` lấy từ CR; giá trị khác của caller được ghi vào
    `caller_values_replaced`;
  - CR **không có** múi giờ thì không tự đặt. Blackout khi đó giữ CR bằng `E_BLACKOUT_TIME_UNKNOWN` (ON_HOLD, fail-safe).
- Test bao các ca:
  - 05:59 so với 06:00 theo múi giờ của CR;
  - caller giả `local_time="12:00"` lúc thật là 03:00 thì vẫn ON_HOLD; ngược lại caller giả "03:00" lúc thật 14:00 thì
    SCHEDULED;
  - cùng một thời điểm UTC: CR theo `Asia/Ho_Chi_Minh` (05:30) bị ON_HOLD, CR theo `America/Los_Angeles` (14:30) được
    SCHEDULED.
- Không thêm `trust_local_time` vào `meta_policy_live`, vì không cần và giữ D5 nguyên vẹn.

### Sửa & Duyệt (`edit_and_approve_change_request`, dòng 804)

- Policy được kiểm lại trên `action` **đã sửa**. Nếu DENY thì CR không đổi gì (bản sửa chưa áp), chỉ có evaluation được ghi.
- Nếu cho phép, sửa **tại chỗ**:
  - `new_value` của CR (theo quy ước `{"value": …}` của `create_change_request`);
  - `diff`;
  - `new_value` của `change_request_items` (CR một item: `{"new_value": X}`; CR nhiều item phải nêu
    `{"items": {object_id: X}}`).
- Chỉ được sửa giá trị đích, không được đổi object, nên khoá giữ nguyên. Khoá sửa không hợp lệ cho các lỗi `edit_empty`,
  `edit_field_unknown`, `edit_items_required`, `edit_object_unknown`.
- **Chữ ký trước khi sửa không còn được tính.** Một dấu sửa được nối vào `meta_response.cr_edits` (JSONB có sẵn, không đổi
  schema; **đề xuất**), gồm `by`, `approval_id`, `at`, `fields`, `void_approval_ids`, `previous`. Chữ ký của người sửa là
  chữ ký đầu tiên được tính.
  - Em **không** so `decided_at` với giờ sửa như prompt gợi ý. Trên Postgres, `decided_at` = `NOW()` = giờ **bắt đầu**
    transaction. Một transaction bắt đầu trước rồi chờ khoá dòng có thể có `decided_at` sớm hơn bản sửa dù commit sau, nên
    so thời gian sẽ sai.
  - Danh sách id bị huỷ thì xác định chính xác, không phụ thuộc đồng hồ.
- Comment chữ ký có tiền tố `[edit&approve] ` (đề xuất).
- Người có chữ ký đã bị huỷ **không ký lại được** (UNIQUE `(tenant_id, cr_id, approver_id)`), nên bước đó phải do người khác
  ký. Xem câu hỏi Q2.

### Từ chối (`reject_change_request`, dòng 826)

- Bắt buộc lý do; rỗng hoặc chỉ có khoảng trắng thì raise `reason_required` trước khi chạm DB.
- Kiểm SLA giống luồng Duyệt (quá hạn thì EXPIRED).
- Người từ chối phải có role khớp **một bước bất kỳ** của mức rủi ro đã lưu (null thì tính như R4) và không phải người tạo.
- Ghi chữ ký `decision = 'reject'` với comment = lý do, rồi chuyển `PENDING_APPROVAL → REJECTED` (key
  `approval:<cr>:rejected`), khoá được nhả. Gọi lại cùng người thì trả `replayed`.

### Huỷ (`cancel_change_request`, dòng 878)

- Chỉ `submitted_by` hoặc người mang role `admin_tenant` (đọc từ DB); người khác bị `cancel_forbidden`.
- Chỉ huỷ được từ `PENDING_APPROVAL`, nếu không thì `status_conflict`.
- Chuyển `PENDING_APPROVAL → CANCELLED` (key `approval:<cr>:cancelled`, reason = lý do hoặc "cancelled"), khoá được nhả.
  **Chỉ có workflow step, không có dòng approvals.** Gọi lại thì trả `replayed`.

### SLA và EXPIRED

- Hạn duyệt (`approval_sla_deadline`) = `expires_at` nếu đã có; nếu không thì = bước `meta_workflow_steps` **mới nhất** có
  `to_state = 'PENDING_APPROVAL'` + `workflow_port.APPROVAL_SLA` (R2 4 giờ, R3/R4 24 giờ). R0/R1 tính như R2, rủi ro null
  tính như R4 (đề xuất).
- `now == deadline` được tính là quá hạn.
- D6 **không ghi** `expires_at` (đề xuất). Hạn được tính từ bước workflow; D7/D13 có thể ghi `expires_at` khi cần lọc nhanh.
- `expire_overdue_approvals(repo, *, tenant_id, now, limit, environ)` (dòng 907):
  - liệt kê các CR `PENDING_APPROVAL` của tenant, lọc ra CR quá hạn, sắp theo hạn sớm nhất và cắt theo `limit`;
  - mỗi CR được xử lý trong **một transaction riêng**: khoá dòng, kiểm lại, rồi `→ EXPIRED` (key `sla:expire:<cr_id>`,
    actor `system:approval_sla`, lý do `approval_sla_expired`), khoá được nhả;
  - chạy lại thì không hết hạn thêm CR nào;
  - không có worker hay timer: D7 quyết định ai gọi hàm này và khi nào.
- Trên Postgres, bước `PENDING_APPROVAL` mang `created_at` theo đồng hồ DB. Test DB lấy mốc này rồi tiêm `now` = mốc + 4 giờ
  (hoặc + 24 giờ).

### Không tạo lại CR giống hệt trong 24 giờ (`recently_expired_identical`, dòng 942)

- Một CR được coi là giống hệt khi cùng tenant, cùng `object_level` + `external_object_id`, cùng `action`, và cùng giá trị
  đích (khi `compare_value`), và đã `EXPIRED` trong `RECREATE_WINDOW` = 24 giờ (spec 3.8, giá trị đề xuất).
  Khi có CR như vậy thì `blocked = True`.
- `conditions_clearly_worse=True` (caller tự quyết) cho phép vượt chặn và trả `overridden = True`.
- **Chưa gắn vào `create_change_request`** để không đổi D2 khi cờ D6 tắt. Đề xuất: D7 gọi hàm này ở chỗ agent tạo CR.

### Idempotency và khoá dòng

| Thao tác | Key / cách chống lặp |
|---|---|
| Duyệt (đủ chữ ký) | `approval:<cr>:approved`, `:scheduled`, `:on_hold` |
| Duyệt (gọi lại cùng người) | chữ ký `(tenant, cr, approver)` đã có thì trả `replayed`, không ghi gì thêm |
| Từ chối | `approval:<cr>:rejected` + chữ ký reject |
| Huỷ | `approval:<cr>:cancelled` |
| Hết hạn | `sla:expire:<cr>` |

Hai người ký bước cuối của R4 cùng lúc: người thứ hai chờ ở `FOR UPDATE`, sau khi người thứ nhất commit thì thấy CR đã
`SCHEDULED` và nhận `status_conflict`. Test DB chạy hai thread thật: CR chỉ chuyển trạng thái một lần, có đúng 2 chữ ký và
một bước `approval:<cr>:approved`.

### Mã lỗi (`ERROR_CODES`, dòng 252)

`cr_approval_disabled`, `not_found`, `status_conflict`, `self_approval_forbidden`, `duplicate_approval`,
`role_not_allowed`, `reason_required`, `approval_sla_expired`, `approval_blocked_by_policy`, `policy_live_required`,
`cancel_forbidden`. Sửa & Duyệt có thêm các lỗi dữ liệu `edit_*` (lớp `ChangeRequestError`).

### Thay đổi ngoài `cr_approvals.py`

`change_requests.py`: `InMemoryChangeRequestStore` thêm hai danh sách `approvals` và `role_assignments` (chỉ dùng cho test
in-memory), và `approvals` được khôi phục khi transaction lỗi. Ngoài ra không đổi dòng logic nào của D2–D5.

---

## Phần C — AC-29, Postgres tạm, so sánh, dọn dẹp

### AC-29 (`tests/test_meta_agent_gd3_d0_no_llm.py`)

- `PY_PATTERNS` thêm `cr_approvals*.py` và `*approval*.py`. Test xác nhận `ptt_meta.cr_approvals` có trong danh sách quét và
  `llm_paths("ptt_meta.cr_approvals") == []`.
- Bản quét TS thêm mẫu `approval` và thư mục `src/meta-intelligence`, nên quét được `meta-cr-approval.util.ts` (có
  assertIn). Không file nào chạm LLM.

### Test mới

| File | Số test | Nội dung |
|---|---|---|
| `tests/test_meta_agent_gd3_d6_rbac.py` | 16 | cờ, ma trận R0–R4, tự duyệt / trùng / sai role, so TS và SQL, đọc role từ DB (2 GUC + lọc tenant), FR-8.10 |
| `tests/test_meta_agent_gd3_d6_approvals.py` | 31 | cờ (mọi tổ hợp) và D5 tắt; R2/R3/R4; replay; R2 → R4; DENY; blackout 05:59/06:00; `local_time` giả; hai múi giờ; CR không múi giờ; kill switch; context server; từ chối/huỷ; biên SLA; hết hạn lặp lại + `limit`; chặn 24 giờ; Sửa & Duyệt |
| `tests/test_meta_agent_gd3_d6_db.py` | 14 (1 test không cần DB) | luồng trên Postgres thật, append-only, UNIQUE/CHECK, cô lập tenant, blackout giữ khoá, khoá về 0, tranh chấp R4, SLA đồng hồ giả, schema/RLS không đổi |
| `meta-cr-approval.util.spec.ts` | 8 | ma trận TS, admin_tenant không có cap nhưng ký bước R4, readiness |

### Test Postgres tạm (`tests/test_meta_agent_gd3_d6_db.py`)

- Postgres 16 tạm ở `127.0.0.1:55451`, thư mục dữ liệu `/tmp/pgd6`, DB `rnosai_d6_test`. Biến môi trường là
  `PTT_META_GD3_D6_TEST_DATABASE_URL`. Test tự skip nếu tên DB không chứa `test` hoặc cổng là 5432/5433.
- App role `gd3_d6_rls_app` có `LOGIN NOSUPERUSER NOBYPASSRLS`, chỉ được `SELECT, INSERT` trên `change_request_approvals`
  và `SELECT` trên `tenant_role_*`.
- Nền: 239/243 migration cũ; `2026-12-15-meta-agent-ad-insights-index.sql` chạy không dùng `-1`; seed
  `docs/qa/gd3-d1/seed-old-crs.sql`; D1 (cr-core, risk-controls, workflow), D2, D3.
- Nội dung đã chứng minh:
  - R2 đi tới SCHEDULED: có bước workflow, evaluation stage `approve` gắn vào CR, `approved_by`, khoá giữ nguyên, replay.
  - Tự duyệt / sai role / role của tenant B đều bị chặn; `user_roles_cur` không thấy role tenant B; `tenant_write_readiness`.
  - Đường blackout: `APPROVED → SCHEDULED → ON_HOLD` đúng bước, khoá giữ 1, `decision` kết thúc bằng `;ON_HOLD`, dù caller
    gửi `local_time="12:00"`.
  - DENY: không có chữ ký, có evaluation `DENY(E_STALE_DATA)` stage `approve`, CR vẫn PENDING, khoá giữ.
  - REJECTED / CANCELLED / EXPIRED: khoá về 0; huỷ và hết hạn không có dòng approvals; có bước `sla:expire:<cr>`.
  - SLA với đồng hồ giả (mốc lấy từ bước workflow trong DB): trước hạn 1 giây vẫn từ chối được; đúng hạn thì hết hạn; chạy
    lại thì trả `[]`; `recently_expired_identical` chặn ngay sau đó và hết chặn sau 25 giờ.
  - Sửa & Duyệt tại chỗ: `new_value` của CR và của item, `meta_response.cr_edits`, người có chữ ký bị huỷ nhận
    `duplicate_approval`.
  - Hai thread ký bước cuối R4: chỉ một chuyển trạng thái, người kia nhận `status_conflict`.
  - Trigger append-only chặn UPDATE, DELETE và TRUNCATE ngay cả với superuser; vi phạm UNIQUE và CHECK `decision` đều bị
    chặn; tenant B không đọc hay ghi được approvals của tenant A.
  - `tenant_role_assignments`: chỉ `app.tenant_id` thì vẫn thấy tenant B (policy C4), bật `app.meta_tenant_rls='on'` thì
    thấy 0.
  - RLS của `change_request_approvals` không đổi (strict, USING = WITH CHECK); 2 trigger vẫn bật; không có role BYPASSRLS
    nào; snapshot schema trước và sau giống nhau; không có file SQL `gd3-d6`.
- **Chạy 2 lần liên tiếp: 14 passed / 14 passed.**

### So sánh với D5 (chạy tuần tự, D5 = `73685f78`)

| Bộ test | D5 | D6 | Ghi chú |
|---|---|---|---|
| pytest có DB | 7 failed / 530 passed / 1 skipped | 7 failed / **591** passed / 1 skipped | +61 test mới; **7 test lỗi giống hệt D5** (lỗi cũ) |
| pytest không DB | 2 failed / 452 passed / 84 skipped | 2 failed / **500** passed / **97** skipped | +48 passed, +13 skipped (test DB D6); lỗi giống hệt D5 |
| studio | 49 passed | 49 passed | |
| Jest | 28 suite / 32 test failed, 6296 passed, 10 skipped | 28 suite / 32 test failed, **6304** passed, 10 skipped | +1 suite, +8 test (`meta-cr-approval.util.spec.ts`); danh sách test lỗi giống hệt D5 |
| Vitest (ops-web) | 6 file / 9 test failed, 1771 passed | 6 file / 9 test failed, 1771 passed | giống hệt (D6 không sửa ops-web) |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | 37 lỗi giống hệt từng dòng (lỗi cũ) |

Số liệu D5 khớp đúng baseline D5. File kết quả nằm trong store của agent (`gd3-d6/d5-*.txt`, `gd3-d6/d6-*.txt`).

### Dọn dẹp Postgres tạm

Đã dừng Postgres tạm (`pg_ctl -D /tmp/pgd6 -m fast stop`) và xoá `/tmp/pgd6`; cổng 55451 không còn tiến trình lắng nghe.
Hai file `tsconfig.tsbuildinfo` do `tsc` sinh ra đã được hoàn nguyên.

---

## Đề xuất / câu hỏi cần anh duyệt

Các đề xuất (chưa có trong spec, cần anh duyệt):
1. **R2 được ký bởi approver hoặc admin_tenant**, không chỉ media buyer. R0/R1 khi cần người thì ký như R2.
2. **Rủi ro null tính như R4** cho cả việc đếm chữ ký lẫn SLA. R0/R1 đang chờ duyệt dùng SLA 4 giờ của R2.
3. **R3 không cho admin_tenant ký** bước nào (spec chỉ nêu media buyer + approver). Nếu anh muốn admin thay được approver ở R3
   thì chỉ cần sửa `APPROVAL_STEPS_BY_RISK`.
4. Chữ ký giữ role đã dùng lúc ký. Khi kiểm lại nâng rủi ro (R2 → R4), chữ ký `media_buyer` cũ không lấp được bước nào của
   R4 và người đó cũng không ký lại được (UNIQUE).
5. **Quá SLA khi đang duyệt hoặc từ chối thì hết hạn ngay trong transaction** (commit EXPIRED rồi báo `approval_sla_expired`),
   thay vì chỉ từ chối.
6. Người tạo CR **không được từ chối** CR của mình (dùng Huỷ). Huỷ **không** kiểm SLA.
7. `approved_by` = người ký cuối; danh sách đầy đủ người ký nằm trong `change_request_approvals`.
8. Dấu Sửa & Duyệt nằm trong `meta_response.cr_edits` (JSONB có sẵn); comment có tiền tố `[edit&approve] `.
9. D6 không ghi `expires_at`; actor của bước hết hạn là `system:approval_sla`.
10. `RECREATE_WINDOW` = 24 giờ (giá trị MĐ của spec 3.8); việc "điều kiện xấu hơn rõ rệt" do caller quyết định.
11. CR do agent tạo nên mang `submitted_by = 'agent:<…>'` (mục A0).

Câu hỏi cần anh quyết:
- **Q1 (FR-8.10 / D13):** Khi `notify_admin_tenant` mà tenant **không có** admin nào (danh sách rỗng) thì báo cho ai? Đề xuất:
  báo AM phụ trách và chặn bật ghi.
- **Q2 (Sửa & Duyệt, schema):** Người có chữ ký bị huỷ do sửa có được ký lại không? Hiện **không** được, vì UNIQUE
  `(tenant_id, cr_id, approver_id)` của D1. Muốn cho ký lại thì cần đổi schema (ví dụ thêm `edit_version` vào UNIQUE) hoặc
  làm Sửa & Duyệt bằng CR thay thế (`parent_cr_id`, huỷ CR cũ). D6 không đổi schema.
- **Q3 (điểm review #2 ở stage create):** `run_policy_check` của D5 (stage `create`) vẫn nhận `local_time` từ caller. D6
  chưa đổi để giữ D5 nguyên vẹn khi cờ D6 tắt. Đề xuất: D7 gọi `server_policy_context` cho cả stage `create` và
  `pre_execute`.
- **Q4:** Spec câu 2 hỏi "Tenant có được tự đổi SLA không?". D6 dùng `APPROVAL_SLA` cố định của `workflow_port`, chưa đọc từ
  `meta_policies`.

---

## Xác nhận

- Không sửa, amend hay force-push `feat/meta-agent-gd3-d5`, `-d4`, `-d3`, `-d2`, `-d1`, `-d0`, `main` hay các nhánh C0–C24.
- Không sửa migration D1 (3 file), D2, D3, các file `.down.sql`, hay migration GĐ2 (kể cả
  `2026-12-15-meta-agent-tenant-rbac.sql`). **D6 không có migration.**
- Không merge, không deploy, không chạm server hay DB production (rs.pttads.vn, portal.pttads.vn, cổng 5432/5433). Test DB
  chỉ chạy trên Postgres tạm ở cổng 55451, trong các DB có chữ `test`.
- 16 cờ GĐ3 và `PTT_META_AGENT_KILL_K0` vẫn TẮT. Khi cờ D6 tắt, D2–D5 không đổi: `meta_policy*.py` không bị sửa, snapshot D4
  vẫn qua, các test D2–D5 vẫn qua.
- Không gọi Meta API thật, không gọi LLM thật, test không dùng mạng.
- Không thêm API/route/controller. TS chỉ có hằng số và hàm thuần trong file mới; guard, endpoint và dữ liệu
  `tenant_role_templates` không đổi.
- Không có worker nền hay timer Postgres, không có Executor, rollback, L2/L3 hay thông báo.
- Không tạo role BYPASSRLS, không nới policy RLS của bảng nào, không tắt hay né trigger append-only của
  `change_request_approvals`.
- Không in, log hay commit secret, token, `.env` thật, `database.db`, `html-templates*` hay PDF khách.
- Các bộ test chạy **tuần tự**, đã kiểm dung lượng ổ trước khi chạy (còn khoảng 15–16 GB).
- **Dừng sau D6**, chờ review trước khi làm D7.
