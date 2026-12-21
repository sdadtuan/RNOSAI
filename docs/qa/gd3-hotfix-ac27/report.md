# Báo cáo hotfix AC-27 — khoá thử nghiệm cho CR cấp ad / ad set không ghi campaign cha

Nhánh `feat/meta-agent-gd3-hotfix-ac27`, tách từ `feat/meta-agent-gd3-d12` tại `09276e62` (không sửa nhánh D12).
0 file `.sql`, không migration, không đổi schema, không BYPASSRLS. Mọi cờ GĐ3 và `PTT_META_AGENT_KILL_K0` giữ mặc
định OFF (cờ chỉ bật trong env của test). Không gọi Meta / LLM / Zalo thật.

## 1. Bước 0 — khảo sát (trước khi sửa)

### 1.1 Lỗ hổng, xác nhận bằng số dòng trên `09276e62`

1. `experiments._objects` (dòng 226–227): đối tượng bị khoá = `campaign_id` ∪ `adset_id` của các nhánh. Không có ad id.
2. `experiments.lock_facts` (dòng 377–398 bản cũ): `targets` = `external_object_id`, `external_campaign_id` và
   `object_id` của item. Không tra cha.
3. `change_requests.py` dòng 376–378: `external_campaign_id` = campaign nếu CR cấp campaign, nếu không thì
   `campaign_id` client gửi, thiếu thì **chính id đối tượng**. Nest `change-requests.repository.ts` 237–238 dùng cùng quy
   tắc. Vì vậy CR `pause_ad` trên ad thuộc ad set nhánh, không kèm `campaign_id`, có `targets = {ad_id}` → không giao
   với `_objects` → **không bị khoá**. Tương tự CR cấp ad set cho ad set anh em (không phải nhánh) trong campaign đang
   thử.
4. `meta_entities` không có cột cha (xem 1.2), nên không thể tra cha từ đó.

Điểm gọi khoá (không đổi): tạo CR `cr_server_inputs.run_policy_check_server` → `attach_lock` (dòng 403), duyệt
`cr_approvals._policy_inputs` (dòng 684), pre_execute `executor` (dòng 353; `note_contamination` dòng 362).
`FORBIDDEN_FACT_KEYS` (cr_server_inputs 67–68) vẫn chặn client tự gửi `experiment_lock`.

### 1.2 Schema trên Postgres tạm (127.0.0.1:55460, DB có chữ `test`, dựng như D12: 239/243 file nền + 5/5 migration GĐ3)

- `meta_entities`: `id, tenant_id, external_id, entity_type, learning_status, learning_conversions,
  last_significant_edit_at, cooldown_until, created_at`. **Không có cột cha.**
- `daily_performance`: có `insight_level` (mặc định `'campaign'`), `external_ad_id` (nullable), `external_adset_id`
  (NOT NULL, mặc định `''`), `external_campaign_id` (NOT NULL), `tenant_id`, `client_id`. Index: `tenant_id`,
  `(client_id, external_adset_id, date)` cho cấp adset, hai unique grain. **Không có index trên `external_ad_id`.**
- RLS: cả hai bảng bật + FORCE, một policy `ALL` mẫu C4 (`ptt_meta_tenant_*`): cô lập khi `app.meta_tenant_rls = 'on'`
  và `app.tenant_id` khớp.
- Quyền: trên DB tạm chỉ `postgres` có quyền; repo không có `GRANT` nào trên `daily_performance` / `meta_entities`.
  Role ứng dụng của test (`gd3_d10_rls_app`, NOSUPERUSER NOBYPASSRLS) được test cấp `SELECT daily_performance`
  (đã có từ D10, bandit D12 cũng đọc bảng này). Không đổi GRANT nào.

### 1.3 Nơi tạo CR cấp ad / ad set và `campaign_id`

| Nơi tạo | Cấp | Gửi `campaign_id`? |
|---|---|---|
| `playbook_l3.py:206` | adset / ad | có nếu playbook có (`pause.get("campaign_id")`), có thể thiếu |
| `cr_rollback.py:272` | như CR gốc | lấy `external_campaign_id` đã lưu (có thể chính là id đối tượng) |
| `creative_bandit.py:388–396` | ad (`pause_ad`) | **không** |
| Nest recommendations → `change-requests.repository.ts` | adset / ad | tuỳ chọn |
| `audiences.py:427` | `audience` | không liên quan |
| `draft_campaigns.py:633` | campaign | là chính campaign |

## 2. Thay đổi (commit 1: code + test)

- **A — tra tổ tiên** (`ptt_meta/experiments.py`):
  - `ANCESTRY_SQL` (dòng 381) + `_ancestry_rows` (dòng 392): `SELECT DISTINCT external_ad_id, external_adset_id,
    external_campaign_id FROM daily_performance` theo `tenant_id` (+ `client_id` của CR), dòng `insight_level='ad'` khớp
    ad id, hoặc dòng `adset`/`ad` khớp ad set id. Gọi `legacy_rls` trước khi đọc (RLS thật theo tenant).
    Mỗi id được tra cả như ad lẫn ad set (item CR không mang cấp; tra rộng chỉ làm khoá rộng hơn).
  - `lock_facts` (dòng 409): với CR `object_level` ad / adset, `targets` = id cũ ∪ ad set / campaign tìm được
    (nhiều cha → hợp tất cả). Giữ nguyên `external_campaign_id` đã lưu, không ghi đè; **không sửa
    `change_requests.py` 376–378**. Chỉ tra khi tenant có thử nghiệm RUNNING (dòng 431): tenant không có test không
    tốn truy vấn và không chịu rủi ro lỗi đọc.
  - Bộ nhớ: `InMemoryChangeRequestStore.performance` (change_requests.py dòng 684), mặc định rỗng, chỉ test dùng.
- **B — khi không tra được:**
  - Lỗi đọc tổ tiên (quyền, SQL…) → cùng `try`/`SAVEPOINT gd3_experiment_lock` với sổ cái → `{"read": False}` →
    `EXPERIMENT_LOCK` FAIL `E_EXPERIMENT_ACTIVE` (fail closed). Transaction của CR vẫn sống nhờ savepoint (test DB thu
    `SELECT` của role ứng dụng).
  - Không có dòng `daily_performance` → **không khoá** (giữ hành vi cũ), facts ghi `"ancestry": "unresolved"`,
    `"unresolved": [ids]`. Nếu tenant đang có test RUNNING thì bước 12 thêm một WARN
    `experiment_ancestry_unresolved=[ids]` (gộp vào check GUARD bước 12 khi có WARN khác). WARN không đổi quyết định.
- **C — siết `fold`** (dòng 213–214): kind lạ sau `designed` → `LedgerError("ledger_unreadable")` (trước đây bị bỏ
  qua im lặng). Khoá vì thế fail closed; route đọc thử nghiệm trả lỗi qua `_exception_answer` như lỗi `ledger_unreadable`
  sẵn có của D12 (không đổi route).
- **D — không đổi:** `exempt`, route API, NestJS, cờ. Cờ `PTT_META_AGENT_EXPERIMENTS_ENABLED` tắt → `lock_facts`
  trả `None`, không đọc gì (test chặn `_ancestry_rows`), không có check; snapshot D3 vẫn khớp từng byte.

**Test cũ:** không test cũ nào bị nới, xoá, skip hay đổi kỳ vọng. E2E: `tests/gd3_e2e_growth_seed.py` `prepare` thêm
một dòng `daily_performance` cấp ad cho ad nhánh `arm_a` (trả thêm `arm_ad`); lệnh `lock` nhận thêm đối số tuỳ chọn
`level` (`ad` → CR `pause_ad` không `campaign_id`; mặc định `adset` như cũ).

## 3. Test mới

- `tests/test_meta_agent_gd3_hotfix_ac27.py` (12, bộ nhớ): CR `pause_ad` không cha bị khoá ở cả 3 điểm (tạo →
  `REJECTED_BY_POLICY`, duyệt → `approval_blocked_by_policy`, pre_execute → `ON_HOLD`, `mock.calls == []`), dừng test
  thì mở; `targets` gồm tổ tiên và `campaign_id` sai / thiếu / rỗng không làm mất khoá; ad set anh em trong campaign
  đang thử bị khoá; ad ngoài test không khoá; ad chưa có dòng → `unresolved` + WARN, không khoá; không có test RUNNING
  → không tra; dòng tenant B / client khác không khoá và không mở khoá; lỗi đọc tổ tiên → `read False` → REJECTED; CR
  cấp campaign không tra; cờ tắt không đọc, không check; bandit `pause_ad` trên ad nhánh → REJECTED; `fold` kind lạ →
  `LedgerError` và CR bị REJECTED.
- `tests/test_meta_agent_gd3_hotfix_ac27_db.py` (10, Postgres, role ứng dụng NOBYPASSRLS, `legacy_rls` thật): 3 điểm
  chặn với CR ad không cha; `campaign_id` sai; ad set không phải nhánh; ad ngoài test tự do + ad chưa có dòng chỉ WARN;
  dòng tenant B cô lập (kiểm cả bằng cursor tenant B); thu quyền `SELECT daily_performance` → fail closed, transaction
  sống; cờ tắt không có `EXPERIMENT_LOCK`; kind lạ trong `meta_policies` → REJECTED; bandit `pause_ad` (đọc
  `load_inputs_pg`) trên ad nhánh → REJECTED `E_EXPERIMENT_ACTIVE`. Kèm test không có file `.sql` hotfix.
- E2E `(n)`: Nest tạo + start A/B → CR `pause_ad` trên `arm_ad` (chỉ có dòng `insight_level='ad'`) →
  `REJECTED_BY_POLICY` `E_EXPERIMENT_ACTIVE`; stop → không khoá, không FAIL nào.
- Kiểm ngược: chạy bộ test mới trên `experiments.py` của `09276e62` → bộ nhớ 11/12 lỗi, DB 8/10 lỗi (2 ca qua là cờ tắt
  và không có `.sql`, đúng kỳ vọng).

## 4. Kết quả (tuần tự, Postgres tạm 55460, DB làm mới mỗi lượt)

| Bộ | Lần 1 | Lần 2 |
|---|---|---|
| D12 + D12 DB + hotfix + hotfix DB | 77 passed (49 + 6 + 12 + 10) | 77 passed |
| E2E Nest → cr_api → PG | 22/22 (21 cũ + `(n)`) | 22/22 |
| NFR-R.5 `test_meta_agent_gd3_safety.py` | 37/37 | 37/37 |
| AC-29 `test_meta_agent_gd3_d0_no_llm.py` (quét cả `experiments`) | 7/7 | 7/7 |
| Snapshot D3 (`-k snapshot`, 5 file) | 6/6 | 6/6 |

### So sánh với D12 (chạy D12 trước, rồi hotfix, từng lệnh một)

| Bộ | D12 `09276e62` | Hotfix | Ghi chú |
|---|---|---|---|
| pytest `test_meta_agent*.py` có DB (venv) | 7 / 1099 / 1 | 7 / 1121 / 1 | +22; cùng tập lỗi |
| pytest có DB (python3) | 7 / 1067 / 33 | 7 / 1089 / 33 | +22; cùng tập lỗi |
| pytest không DB | 2 / 862 / 243 | 2 / 875 / 252 | +13 pass, +9 skip (test DB hotfix); cùng tập lỗi |
| pytest `test_meta_studio*.py` | 49 | 49 | — |
| tokens python3 / venv | 3/24/1 ; 27/1 | 3/24/1 ; 27/1 | — |
| GĐ2 (venv) | 29 / 17 skip | 29 / 17 skip | — |
| Jest (không URL E2E) | 33 / 6324 / 31 (*) | 32 / 6325 / 32 | +1 skip = E2E `(n)` khi không có DB |
| Vitest ops-web | 9 / 1793 | 9 / 1793 | cùng tập lỗi |
| Portal `test:unit` | 103 / 103 | 103 / 103 | — |
| tsc ptt-crm-api / ops-web / portal-web | 37 / 0 / 0 | 37 / 0 / 0 | cùng danh sách lỗi |

(lỗi / qua / skip). Danh sách test lỗi so bằng `diff`: `SAME_FAILURES` ở cả 7 bộ pytest, `SAME_VITEST_FAILURES`,
`SAME_TSC`. Jest: tập lỗi của hotfix là tập con của D12. **Không có lỗi mới.** Các lỗi có sẵn giống hệt D12 (môi
trường máy local, không liên quan hotfix).

(*) Lượt D12 có thêm 1 lỗi `meta-studio.http.spec.ts` (“socket hang up”, mạng local khi chạy 4 worker); chạy riêng
spec đó: D12 12/12, hotfix 12/12. Mốc D12 trong báo cáo D12 là 32 / 6325 / 31, khớp hotfix.

Script (chỉ chứa lệnh, không chứa khoá): `/tmp/gd3_ac27_build_pg.sh`, `/tmp/gd3_ac27_targeted.sh`,
`/tmp/gd3_ac27_pytest_cmp.sh`, `/tmp/gd3_ac27_js_cmp.sh`.

## 5. Xác nhận

- 0 file `.sql`; không migration; không đổi schema, GRANT hay RLS.
- Cờ: không đổi mặc định cờ nào; mọi cờ GĐ3 và `PTT_META_AGENT_KILL_K0` OFF.
- Không khoá / token / `.env` / PII thật trong code, test, log hay báo cáo; không BYPASSRLS (role test NOBYPASSRLS).
- Không merge, không push lên main, không deploy, không đụng server / DB production (5432/5433).
- Postgres tạm `/tmp/pgac27` (cổng 55460) đã dừng (`pg_ctl stop`), thư mục và log đã xoá; sau đó không còn tiến trình
  nghe cổng 55460, không còn tiến trình postgres / jest / vitest / cr_api. Log test giữ ngoài repo (store của agent).
- Commit 1 (code + test): `8df75a96`.

## 6. Câu hỏi cho anh

1. **Không có dòng `daily_performance`** cho ad / ad set (đối tượng mới, chưa sync insight): giữ **không khoá + WARN**
   như hiện tại, hay **fail closed** (khoá mọi CR ad / ad set chưa tra được) khi tenant đang có test RUNNING? Fail closed
   an toàn hơn cho thử nghiệm nhưng sẽ chặn cả ad mới ngoài test cho tới khi có dòng insight.
2. Đợt schema sau có thêm **cột cha vào `meta_entities`** (`parent_adset_id`, `parent_campaign_id`, ghi lúc sync) không?
   Khi đó tra tổ tiên không phụ thuộc insight và có index; `daily_performance` hiện không có index trên
   `external_ad_id` (truy vấn quét theo `tenant_id` + `client_id`, chỉ chạy khi có test RUNNING).
3. **`fold` đã siết** (kind lạ sau `designed` → `ledger_unreadable`, khoá fail closed). Anh muốn giữ, hay đổi sang chỉ
   cảnh báo?
