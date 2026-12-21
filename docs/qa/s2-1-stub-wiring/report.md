# S2-1 — Nối Write Gate + Reader stub (đọc DB) & Policy Check cho CR từ đề xuất

Nhánh `feat/meta-agent-s2-1-stub-wiring`, tách từ `origin/main` = `e2342ce2` (merge PR #83). Chỉ chế độ stub. Không có token thật, không có HTTP ra Meta, không có worker.

## Bước 0 — khảo sát

- `git log -1 origin/main` cho ra `e2342ce2 Merge pull request #83 from sdadtuan/feat/meta-agent-gd3-release`. Lệnh `git merge-base --is-ancestor dbcfe7e2 origin/main` trả về đúng.
- Số dòng thật trên main khớp với prompt:
  - `cr_api.py`: `Deps.write_gate` ở dòng 131, `Deps.reader` ở 132, `_stores` ở 289, `_rollback` ở 398–409 (dòng 402 trả 503 `reader_unavailable`), `ROUTES` ở 1027, `build_deps` ở 1250.
  - `meta_policy._step_quota` bắt đầu ở 531 (WARN `WRITE_QUOTA` ở 544).
  - `WriteQuotaGate` ở 372.
  - `executor._mock_of` ở 158–162; `mock.objects` ở 689.
  - `cr_verify`: `Reader` ở 194, `MockReader` ở 198, `resolve_reader` ở 211.
  - `cr_rollback`: `check_validity` ở 177, `request_rollback` ở 203.
  - `recommendations.service.ts`: `draftChangeRequest` ở 364.
  - Test cũ đang khoá hành vi: E2E (b) ở dòng 334–335, `gd3_e2e_seed.direct()` ở 167–169, `d13_api` ở 198–202.
- Khác với prompt:
  - `campaign_write_stub_mode()` nằm ở **dòng 22**, không phải 21.
  - Các PR #67–#82 **đã đóng hoặc đã gộp**, không còn mở. Danh sách PR đang mở hiện chỉ tới #65.

## Thay đổi

```
 ptt_meta/agent_flags.py                            |  12 +
 ptt_meta/cr_api.py                                 |  48 +++-
 ptt_meta/cr_api_runtime.py                         | 142 +++++++++++
 .../ptt-crm-api/src/meta-agent/meta-gd3-forward.ts |  64 +++++
 .../src/meta-agent/meta-gd3.cr-api.e2e.spec.ts     | 151 +++++++++++
 .../ptt-crm-api/src/meta-agent/meta-gd3.service.ts |  46 +---
 .../src/meta-agent/recommendations.module.ts       |   3 +-
 .../recommendations.policy-check.spec.ts           | 197 +++++++++++++++
 .../src/meta-agent/recommendations.service.ts      |  51 +++-
 tests/gd3_e2e_seed.py                              |  60 +++++
 tests/test_meta_agent_s2_1_db.py                   | 269 ++++++++++++++++++++
 tests/test_meta_agent_s2_1_stub_wiring.py          | 281 +++++++++++++++++++++
 12 files changed, 1273 insertions(+), 51 deletions(-)
```

Ngoài 12 file trên còn có báo cáo này. **Không có file `.sql` nào.** Test cũ chỉ được thêm, không có dòng nào bị xoá: E2E thêm 151 dòng, xoá 0; seed thêm 60, xoá 0. 51 dòng bị xoá đến từ việc chuyển phần ký/gửi của `MetaGd3Service.forward` sang `meta-gd3-forward.ts`, giữ nguyên logic.

### Cờ mới `PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED` (mặc định 0)

- Cờ được khai báo trong `ptt_meta/agent_flags.py`, ngay sau `KILL_K0` và **nằm ngoài `CATALOG`**. Ba test cờ cũ khoá cứng `CATALOG`:
  - `d0_flags` yêu cầu đợt D đúng 15 tên;
  - `gd2_c0` yêu cầu chỉ có các đợt {B, C, D};
  - `test_meta_agent_flags` yêu cầu danh sách TS bằng đúng `CATALOG`.
  
  Vì vậy cờ được để ngoài `CATALOG` giống `KILL_K0`. Nest không cần đọc cờ này.
- Runtime stub chỉ bật khi cờ = 1 **và** `campaign_write_stub_mode()` đúng (`PTT_META_CAMPAIGN_WRITE_STUB=1`). Thiếu một trong hai điều kiện thì hành vi y như main: ON_HOLD [WRITE_QUOTA] và 503.
- Không dùng được cách chỉ dựa vào STUB=1, vì E2E cũ đã chạy với STUB=1 và kỳ vọng ON_HOLD [WRITE_QUOTA].

### A. Write gate stub — `ptt_meta/cr_api_runtime.py`

- `build_deps` gọi `runtime_deps(...)`, hàm này dựng:

  ```python
  WriteQuotaGate(mock=MetaWriteMock(clock=utc_now), environ=..., default_access_tier="limited",
                 kill_switch_store=PostgresKillSwitchStore, breaker_store=PostgresCircuitBreakerStore,
                 persist_calls=True)
  ```

  Gate **không bao giờ có transport**, và `executor._mock_of` vẫn từ chối transport như cũ.
- Store kill switch và breaker được dựng một lần, dùng chung cho policy và gate.
- Thứ tự kiểm K0, kill switch, breaker, quota giữ nguyên của GĐ3.

### B. Reader đọc DB

- `TenantStubReader.read(object_id, field)` trả về `(exists, value)`, đúng giao thức `cr_verify.Reader`. Reader không đọc RAM.
- Nguồn dữ liệu là `change_request_items` JOIN `campaign_write_requests.meta_response->'execution'->'items'->object_id`.
- Cách suy ra giá trị:
  - Nếu có mục `state = "applied"` cho đúng `field`: lấy `value` của lần ghi mới nhất, sắp theo `finished_at`, rồi `executed_at`, rồi `cr_id`.
  - Nếu chưa có lần ghi applied nào: lấy `expected` của CR sớm nhất (theo `created_at`).
  - Không có dữ liệu: trả `(False, None)`.
  - Lỗi DB được ném ra để `check_validity` trả `read_failed` (fail closed).
  - Không dùng `meta_entities`.
- Cách gắn tenant:
  - `DbStubReader` dùng chung trong `Deps`. `_rollback` gọi `deps.reader.for_tenant(c.who.tenant)` cho mỗi request, với tenant lấy từ header đã ký.
  - `read()` mở `repo.unit(tenant)`, tức `tenant_transaction` đặt `app.tenant_id`, rồi chạy `legacy_rls` và SQL lọc `i.tenant_id`, `r.tenant_id`.
  - Nếu gọi `read()` khi chưa gắn tenant thì lỗi `reader_tenant_required`.
  - Rollback và undo dùng chung đường `_rollback`, nên cả hai đều được gỡ 503.

### C. Policy check khi chấp nhận đề xuất

- Route `POST /change-requests/<cr_id>/policy-check` trong cr_api:
  - Thông số: cờ `("cr_core", "executor")`, kind staff, roles PROMOTE (admin_tenant, approver), body rỗng.
  - Route không có trong `meta-gd3-routes.ts`, nên trình duyệt không gọi được.
  - Xử lý: `_cr(c)` kiểm tenant và client scope. Nếu CR là DRAFT thì gọi `run_policy_check_server(...)` và trả `{cr_id, status, decision_code, replayed}`. Nếu CR không còn DRAFT thì trả trạng thái hiện tại với `replayed: true`.
  - Audit `gd3_api.cr.policy_check` được ghi tự động.
- Nest:
  - Phần ký HMAC và gửi được tách thành `forwardGd3` / `Gd3InternalClient` trong `meta-gd3-forward.ts`. `MetaGd3Service` dùng lại đúng hàm đó.
  - `RecommendationsService.feedback()` gọi route này **sau khi transaction commit**, chỉ khi có `change_request_id` và CR_CORE + EXECUTOR đều bật. Identity gồm tenant, `actor = principal.userId`, kind staff, clientScope của principal và request id.
  - Thành công: trả thêm `change_request_status`.
  - Lỗi (cr_api tắt, 404, 5xx, ném lỗi): quyết định chấp nhận vẫn giữ, trả thêm `change_request_policy: "pending"`, log chỉ ghi mã HTTP/tên lỗi, không ghi khoá.
  - `Gd3InternalClient` được thêm vào providers của `RecommendationsModule`. Không đổi `recommendationsImports`.
  - Route này không phụ thuộc cờ runtime stub.

## Kết quả test

Postgres tạm `127.0.0.1:55470`. Mọi DB đều có chữ `test`, dựng từ migration của repo. Tất cả chạy **tuần tự**, mỗi bộ 2 lượt.

| Bộ | Lượt 1 | Lượt 2 |
|---|---|---|
| S2-1 memory `test_meta_agent_s2_1_stub_wiring.py` | 23 passed | 23 passed |
| S2-1 DB `test_meta_agent_s2_1_db.py` (role ứng dụng, RLS thật) | 13 passed | 13 passed |
| E2E `meta-gd3.cr-api.e2e.spec.ts` (22 cũ + 5 mới) | 27/27 | 27/27 |
| NFR-R.5 `test_meta_agent_gd3_safety.py` | 37 passed | 37 passed |
| AC-29 `test_meta_agent_gd3_d0_no_llm.py` | 7 passed | 7 passed |
| Snapshot D3 | 6 passed | 6 passed |
| `d13_api` / `d13_db` | 31 / 15 passed | 31 / 15 passed |
| `d8_*` (db, review_d7, rollback, verify) | 67 passed | 67 passed |
| Jest `recommendations.*` (kể cả `.pg.spec` có DB) | 64/64 | 64/64 |

Năm ca E2E mới:
- (s1) chấp nhận đề xuất tạm dừng ad set → DRAFT → PENDING_APPROVAL, có audit policy_check;
- (s1b) đề xuất giảm ngân sách → REJECTED_BY_POLICY `DENY(CURRENCY)`, xem câu hỏi 5;
- (s2) duyệt qua Nest trên cr_api runtime stub → APPROVED → SCHEDULED, không ON_HOLD [WRITE_QUOTA];
- (s3) CR MONITORING stub đã seed: tiến trình cờ tắt trả 503 `reader_unavailable`, tiến trình runtime stub trả 200 `outcome: created`;
- (s4) cr_api tắt lúc chấp nhận → `accepted_manual`, CR ở DRAFT, `change_request_policy: "pending"`.

Mạng ra ngoài:
- Test Python mới dùng `block_outbound_network`.
- Test Jest mới mock `fetch` và kiểm URL loopback `127.0.0.1:5056`.
- E2E chỉ gọi `127.0.0.1`. AC-29 xanh.

### So với baseline `origin/main` (worktree tạm tách rời tại `e2342ce2`, chạy tuần tự)

| Bộ | main | S2-1 | Danh sách lỗi |
|---|---|---|---|
| pytest `test_meta_agent*.py` có DB | 7 failed / 1121 passed | 7 failed / 1157 passed | giống hệt |
| pytest `test_meta_agent*.py` không DB | 2 failed / 903 passed | 2 failed / 927 passed | giống hệt |
| Jest (toàn bộ, 4 worker) | 32 failed / 6325 passed | 33 failed / 6332 passed | +1 flaky, xem dưới |
| Vitest ops-web | 9 failed / 1793 passed | 9 failed / 1793 passed | giống hệt |
| portal test:unit | 103 passed | 103 passed | giống hệt |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | giống hệt |

- Các lỗi pytest đều có sẵn từ trước: audit_log, audit_stub, brand_kb ×2, gd2_c9 PDF, sac, tenant_scope.
- Ca Jest lệch duy nhất là `meta-studio: Nest and the real studio Flask › the creator cannot approve…`, lỗi "socket hang up" khi chạy 4 worker song song với Flask thật. Chạy riêng thì qua 6/6 cả hai lượt trên S2-1 và 6/6 trên main. S2-1 không đụng tới studio, nên đây là lỗi flaky, không phải lỗi mới.
- Jest có thêm 5 ca skipped: đó là 5 ca E2E mới, tự skip khi không có DB E2E, giống 22 ca cũ.

## Xác nhận

- 0 file `.sql`, không migration, không đổi schema hay GRANT. Test DB chỉ GRANT/REVOKE tạm `SELECT meta_object_pins` trên DB tạm, giống seed E2E cũ.
- 16 cờ GĐ3 và `PTT_META_AGENT_KILL_K0` giữ nguyên mặc định. Cờ mới mặc định 0.
- Không có transport thật: gate luôn dùng `MetaWriteMock`, executor vẫn từ chối transport.
- Không BYPASSRLS: test DB kiểm `rolbypassrls`.
- Không secret: khoá ký sinh ngẫu nhiên trong tiến trình. Không đọc `.env`.
- Đã dừng và xoá Postgres tạm `/tmp/pgs21` cùng log, script tạm và worktree baseline tạm. Không còn tiến trình `ptt_meta.cr_api`.

## Câu hỏi chờ duyệt

1. **Sổ quota trong RAM.** `WriteQuotaGate.ledger` là `QuotaLedger()` riêng của mỗi tiến trình cr_api. Ở S2-1, quota chỉ được đếm trong tiến trình đó và mất khi khởi động lại. Sổ bền vững thuộc S2-2.
2. **Executor vẫn đọc `mock.objects`** (`executor.py:689`). Reader DB chỉ phục vụ rollback/undo. Việc executor/worker dùng chung trạng thái stub bền vững để ở S2-2.
3. **`default_access_tier="limited"`** (60 điểm). Nếu không đặt tier, `quota_limit(None)` coi như hết quota (`E_QUOTA_EXHAUSTED`). Đề xuất giữ `limited`, mức thấp nhất, cho stub; cần chốt khi có tier thật theo tài khoản.
4. **Không có thông báo sau policy-check.** Nest chỉ trả `change_request_status` hoặc `change_request_policy: "pending"`. Chưa có notifier hay worker quét bù CR DRAFT bị "pending" (để S2-2, `run_policy_check` đã idempotent).
5. **Mới phát hiện: CR nháp từ đề xuất ngân sách không mang `currency`.** `draftChangeRequest` (D2) không truyền `currency`, nên policy check fail closed ở CURRENCY: "Thiếu tiền tệ của ad account". Kết quả là mọi đề xuất `increase/decrease_budget` sẽ thành REJECTED_BY_POLICY. Đề xuất tạm dừng không bị ảnh hưởng. Việc này nằm ngoài phạm vi S2-1 nên chưa sửa. E2E (s1b) ghi lại hành vi hiện tại. Cần quyết định: cho Nest tra tiền tệ của ad account khi tạo nháp, hay để server facts bổ sung.

## Rollback nhanh

Tắt `PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED` (đặt về 0) để quay lại ON_HOLD [WRITE_QUOTA] và 503 như main. Policy-check khi chấp nhận đề xuất tắt theo cờ EXECUTOR hoặc CR_CORE. Gỡ hẳn thì dùng `git revert -m 1 <merge commit>`.
