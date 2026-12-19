# C24: Flask GĐ1 sẵn sàng production (seed tách riêng, tenant UUID + RLS, phạm vi khách)

Nhánh `feat/meta-agent-gd2-c24`, tạo từ `feat/meta-agent-gd2-c23` (130b6ac5). Không merge, không deploy, không đụng server hay DB production (5432/5433). Mọi cờ `PTT_META_AGENT_*` và `NEXT_PUBLIC_PTT_META_AGENT_*` (kể cả `PTT_META_AGENT_STUDIO_ROUTES_ENABLED`) vẫn mặc định TẮT. Không gọi Meta, không gọi LLM. Mọi test DB chạy trên Postgres tạm cổng 55444 (DB `rnosai_c24_test`), đã dừng và xoá sau khi chạy.

## 1. Thay đổi chính

### 1.1 Tách seed khỏi Flask

- `ptt_meta/studio_api.py`: `main()` không còn gọi `seed()`, không DELETE, không CREATE TABLE hay ALTER TABLE. Hàm `ensure_schema`/`seed` đã bỏ khỏi Flask. Khi khởi động, Flask chỉ kiểm khoá ký và chuỗi kết nối DB rồi chạy.
- Biến DB tách rõ:
  - production: `PTT_META_STUDIO_DATABASE_URL`, nếu trống thì `DATABASE_URL`;
  - test (`PTT_META_STUDIO_TEST_MODE=1`): chỉ `PTT_META_TENANT_TEST_DATABASE_URL`, không lùi về `DATABASE_URL`, và phải qua bộ kiểm URL test.
- `ptt_meta/studio_test_db.py`: bộ kiểm URL test. Từ chối nếu không phải `postgres(ql)://`, tên DB không có "test", hoặc cổng là 5432/5433 (kể cả khi bỏ trống cổng, vì mặc định là 5432).
- `ptt_meta/studio_seed_test.py` (script seed riêng, `python3 -m ptt_meta.studio_seed_test`): kiểm URL, chạy migration, tạo 2 tenant UUID trong `tenants`, nạp lại dữ liệu mẫu, tạo role app test `meta_studio_app_test` (LOGIN, NOSUPERUSER, NOBYPASSRLS, chỉ SELECT/INSERT/UPDATE).
- Đã cập nhật để chạy seed trước:
  - `services/ops-web/e2e/gd1-servers.ts`: lệnh webServer là `studio_seed_test && studio_api`; Flask chạy với `PTT_META_STUDIO_TEST_MODE=1` và URL của role app (không superuser, nên RLS có hiệu lực thật);
  - `meta-studio.flask.spec.ts`: gọi `prepare()` trước, chạy Flask bằng `python3 -m ptt_meta.studio_api` ở chế độ test, chạy migration down ở `afterAll`;
  - pytest `tests/test_meta_studio_db.py`: fixture dựng bằng `prepare()`, gỡ bằng migration down.

### 1.2 Migration `meta_studio_items`

- `docs/specs/2026-12-19-meta-agent-gd2-studio-items.sql` và `.down.sql`.
- `tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE`.
- `client_id text NOT NULL DEFAULT ''`. Đã kiểm kiểu `clients.id`: là **uuid** (Nest so `$1::uuid`). Cột vẫn để TEXT, không khoá ngoại, vì dòng do nhân viên toàn tenant tạo có `client_id = ''` (cả tenant). Xem câu hỏi 2.
- Hai index: `(tenant_id, screen)` và `(tenant_id, client_id, screen)`.
- `ENABLE` + `FORCE ROW LEVEL SECURITY`, policy `ptt_meta_tenant_meta_studio_items` cho cả USING và WITH CHECK: `tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`. Chưa đặt tenant thì không thấy dòng nào.
- Migration chặn trường hợp bảng cũ đã tồn tại với `tenant_id` không phải uuid (báo lỗi, không tự đổi kiểu). Script seed test tự xoá bảng cũ kiểu text trên DB test.
- Flask chạy mỗi truy vấn trong một transaction, mở đầu bằng `SELECT set_config('app.tenant_id', <tenant>, true)` (tương đương `SET LOCAL`), rồi vẫn lọc thêm `WHERE tenant_id = %s` trong SQL.
- Tenant trong chữ ký không phải UUID: Flask trả 403 `tenant_invalid`.

### 1.3 Phạm vi khách của nhân viên

- Chữ ký nội bộ lên `ptt-meta-studio-v2`, thêm trường `client_scope` (header `X-Studio-Client-Scope`):
  - nhân viên `tenantWide`: `'*'`;
  - còn lại: danh sách `clientIds` đã bỏ trùng, bỏ khoảng trắng, sắp xếp, nối bằng dấu phẩy (danh sách rỗng là chuỗi rỗng, khác hẳn `'*'`);
  - `'*'` nằm trong danh sách, hoặc một id có dấu phẩy hay xuống dòng, đều bị từ chối;
  - portal ký `client = client của token`, `client_scope = [client đó]`.
- Cập nhật đồng bộ: `meta-studio-signature.ts` (Nest), `studio-signature.js` (server test), `ptt_meta/studio_signature.py` (Flask). Vector chung mới (khoá `test-only-signing-key`, phạm vi 2 khách cố ý đưa vào sai thứ tự) ra `8d2f0143a72fef8de504359c659ad9279c7d7da314074284db98e0e7939b87cb` ở cả TS, JS và Python.
- `meta-principal.service.ts`: truy vấn `clientIds` thêm `ORDER BY 1`.
- Flask:

| Phiên | Đọc (GET) | Tạo | Sửa / xác nhận / duyệt |
|---|---|---|---|
| Portal | Không đổi: chỉ client của mình | Không đổi | Không đổi; ngoài phạm vi trả 404 |
| Nhân viên toàn tenant (`*`) | Mọi dòng trong tenant | `client_id` tuỳ chọn, phải thuộc tenant; trống là `''` (cả tenant) | Mọi dòng trong tenant |
| Nhân viên có phạm vi | Chỉ dòng của khách trong phạm vi | `client_id` phải trong phạm vi; không gửi thì dùng khách duy nhất nếu chỉ có 1; nhiều khách mà không chọn: 400 `client_required`; ngoài phạm vi: 403 `client_scope_denied` | Dòng ngoài phạm vi: 403 `client_scope_denied`; khác tenant hoặc không tồn tại: 404 |
| Nhân viên phạm vi rỗng | Danh sách rỗng | 403 `no_client_scope` | 403 `no_client_scope` |

- Đã bỏ giá trị cứng `'client-a1'` khi tạo. Lưu (`save`) không cho đổi `client_id` qua `fields`.
- Câu báo lỗi tiếng Việt:
  - `client_scope_denied`: "Bạn không phụ trách khách này."
  - `no_client_scope`: "Bạn chưa được phân công khách nào nên không thay đổi được dữ liệu."
  - `client_required`: "Bạn phụ trách nhiều khách, hãy chọn khách (client_id) trước khi lưu."
  - `tenant_invalid`: "Phiên không gắn với tenant hợp lệ."

### 1.4 Dọn dẹp

- `listen_host` từ chối địa chỉ link-local (`169.254.x.x`, `fe80::/10`), ngoài loopback và mạng riêng như trước.
- Khoá ký được cắt khoảng trắng (trim) giống nhau ở TS, JS và Python; trống sau khi trim thì Nest trả 503, server test từ chối ký, Flask không khởi động và từ chối mọi yêu cầu.
- `studio-main.js`: tài khoản portal Chỉ xem mà ghi thì trả 403 với câu "Tài khoản Chỉ xem không được thay đổi dữ liệu." (Nest chính cũng trả câu này, dùng chung `VIEWER_READ_ONLY_MESSAGE`).
- `ReplayGuard` (chống dùng lại nonce) có khoá luồng, an toàn khi Flask chạy nhiều luồng trong một tiến trình.
- Không đổi: mô hình quyền nhân viên (`StaffAuthService.me()`, tối thiểu `crm_facebook_ads:view`), cửa sổ 60 giây, bố cục màn 401/403.

## 2. Kết quả test, so với C23

| Bộ test | C23 | C24 | Ghi chú |
|---|---|---|---|
| pytest `tests/test_meta_agent*.py` | 7 hỏng / 230 qua / 1 bỏ qua | 7 / 230 / 1 | Cùng 7 test hỏng có sẵn, đúng tên |
| pytest studio (chữ ký + Flask) | 22 qua | 45 qua | `tests/test_meta_studio_signature.py` |
| pytest studio trên PG tạm | chưa có | 4 qua | `tests/test_meta_studio_db.py` |
| Jest `ptt-crm-api` | 28 suite hỏng, 32 test hỏng, 6087 qua | 28 suite hỏng, 32 test hỏng, 6093 qua | Cùng danh sách suite hỏng (không suite nào trong `meta-agent`); +6 test mới |
| Jest `meta-agent/meta-studio*` + `meta-principal` | | 35 qua | Gồm spec tích hợp Nest + Flask thật + PG tạm |
| Vitest ops-web | 9 hỏng / 1771 qua (6 file) | 9 / 1771 (6 file) | Cùng danh sách |
| tsc ops-web / portal-web / API | 0 / 0 / 37 | 0 / 0 / 37 | 37 lỗi có sẵn ở `seo-agent`, `automation-engine`, `ai-intelligence`; không có lỗi trong `meta-agent` |
| Playwright GĐ1 ops (cờ bật / tắt) | 13 / 1 | 14 / 1 | +1 ca phạm vi khách |
| Playwright GĐ1 portal (bật / tắt) | 2 / 1 | 2 / 1 | |
| UI-QA C23 ops / portal | 43 / 4 | 43 / 4 | Portal: câu 403 của người xem đổi sang câu mới |
| C19 (bật / tắt / một phần) | 29 / 2 / 2 | 29 / 2 / 2 | |
| C20 (bật / tắt / một phần) | 44 / 3 / 3 | 44 / 3 / 3 | |
| C21 (bật / tắt) | 37 / 1 | 37 / 1 | |
| C22 (bật / tắt) | 80 / 1 | 80 / 1 | |
| Portal C21 (bật / tắt) / C22 | 6 / 1 / 7 | 6 / 1 / 7 | |

Các ca bắt buộc của C24 và nơi kiểm:

- Migration up → down → up trên PG tạm: `test_migration_up_down_up_is_clean`.
- Flask khởi động không seed, không xoá: `test_starting_the_studio_keeps_existing_rows` (chạy Flask thật bằng tiến trình con, đếm dòng trước và sau), `test_main_serves_without_seed_ddl_or_delete` (pytest không DB).
- RLS: `test_rls_keeps_each_tenant_in_its_own_rows` dùng role app (đã kiểm không superuser, không BYPASSRLS): chưa đặt tenant thì không thấy dòng nào; tenant A không thấy dòng B; UPDATE dòng B được 0 dòng; chèn dòng B khi đang là A, đổi `tenant_id` sang B, hay DELETE đều bị chặn.
- Phạm vi khách: `test_staff_client_scope_against_the_database` (pytest + DB), 2 ca trong `meta-studio.flask.spec.ts` (Nest + Flask + PG) và 1 ca e2e ops. `admin_tenant` thấy A1 và A2; nhân viên chỉ có A1 thấy A1, không tạo/sửa/duyệt được A2 (403, dòng A2 vẫn "nháp"); nhân viên không có khách thấy danh sách rỗng và không ghi được.
- Vector chữ ký TS / JS / Python khớp nhau: `meta-studio-signature.spec.ts` và `test_shared_vector_matches_nest_and_test_server`.
- `listen_host` từ chối `169.254.169.254` và `fe80::1`: pytest `test_listen_host_is_loopback_or_private_never_link_local`.

Ảnh chụp e2e GĐ1 của C24 ở `docs/qa/gd2-c24/gd1/` và `docs/qa/gd2-c24/c23-uiqa/`.

## 3. Hướng dẫn chạy Flask nội bộ trên production

Chỉ ghi tên biến, không ghi giá trị.

1. Chạy migration (một lần, bằng user quản trị DB): `docs/specs/2026-12-19-meta-agent-gd2-studio-items.sql`. Gỡ bằng `.down.sql` (xoá bảng và dữ liệu). Bảng `tenants` phải có sẵn. Nếu đã có bảng `meta_studio_items` cũ với `tenant_id` dạng text (từ các lần chạy thử C23), migration sẽ dừng và báo lỗi; cần quyết định xoá hay chuyển dữ liệu trước (xem câu hỏi 5).
2. Tạo role DB riêng cho Flask: LOGIN, **không** SUPERUSER, **không** BYPASSRLS, không phải chủ bảng; chỉ cấp `USAGE` trên schema và `SELECT, INSERT, UPDATE` trên `meta_studio_items`. Superuser hoặc chủ bảng có BYPASSRLS sẽ bỏ qua RLS.
3. Biến môi trường của Flask:
   - `PTT_META_STUDIO_DATABASE_URL`: chuỗi kết nối bằng role ở bước 2 (nếu trống, Flask dùng `DATABASE_URL`, không khuyến nghị);
   - `PTT_META_STUDIO_SIGNING_KEY`: cùng giá trị với Nest chính, chỉ ở máy chủ;
   - `PTT_META_STUDIO_HOST`: loopback hoặc IP mạng riêng (mặc định `127.0.0.1`; link-local bị từ chối);
   - `STUDIO_PORT`: mặc định 5055;
   - `PTT_META_STUDIO_MAX_SKEW_SECONDS`: mặc định 60.
4. **Không** đặt `PTT_META_STUDIO_TEST_MODE` và `PTT_META_STUDIO_TEST_SWITCHES` trên production. Không chạy `ptt_meta.studio_seed_test` trên production (script cũng tự từ chối DB không có "test" hoặc cổng 5432/5433).
5. Chạy **một tiến trình** (một worker): `python3 -m ptt_meta.studio_api`, hoặc gunicorn `-w 1` (có thể thêm `--threads`). Lý do: danh sách nonce đã dùng (chống phát lại) nằm trong bộ nhớ tiến trình; nhiều worker thì mỗi worker có danh sách riêng, một yêu cầu bị bắt lại có thể chạy lần hai ở worker khác.
6. Phía Nest chính: `PTT_META_STUDIO_SIGNING_KEY`, `PTT_META_STUDIO_INTERNAL_URL` (địa chỉ Flask nội bộ). Cờ `PTT_META_AGENT_STUDIO_ROUTES_ENABLED` vẫn TẮT cho tới khi chủ dự án quyết định bật.
7. Kiểm sau khi chạy: `GET /health` trả 200; gọi thẳng Flask không có chữ ký phải trả 401.

## 4. Chưa làm và câu hỏi cho chủ dự án

Chưa làm:

- Chưa có bước chuyển dữ liệu từ bảng `meta_studio_items` kiểu text cũ (nếu có trên môi trường nào đó). Migration chỉ dừng và báo lỗi.
- Chống phát lại vẫn trong bộ nhớ một tiến trình; chưa chuyển sang lưu dùng chung (Redis hoặc bảng DB) để chạy nhiều worker.
- Ngoài phạm vi C24: chưa bật cờ nào, chưa deploy, chưa merge.

Câu hỏi:

1. **RLS chặt, không có công tắc.** Các bảng GĐ2/B3 dùng công tắc `app.meta_tenant_rls` để tạm tắt RLS. Với `meta_studio_items` em chọn policy chặt không công tắc: chưa đặt `app.tenant_id` thì không thấy dòng nào. Anh có muốn đồng bộ theo mẫu công tắc của GĐ2 không?
2. **`client_id` TEXT, không khoá ngoại.** `clients.id` là uuid, nhưng dòng do nhân viên toàn tenant tạo không gắn khách (`''`). Nhân viên có phạm vi **không** thấy các dòng `''` này. Anh muốn giữ như vậy, hay bắt buộc mọi dòng gắn một khách (khi đó có thể đổi cột sang `uuid REFERENCES clients(id)`, cho phép NULL)?
3. **Mã lỗi ngoài phạm vi.** Nhân viên ngoài phạm vi khách nhận 403 (dòng có thật trong tenant của họ); portal ngoài phạm vi và khác tenant nhận 404. Anh có muốn nhân viên cũng nhận 404 để không lộ sự tồn tại của dòng không?
4. **Role app không có DELETE.** Flask không xoá dòng nào; role test chỉ có SELECT/INSERT/UPDATE. Production có cần chức năng xoá không?
5. **Bảng cũ.** Nếu môi trường nào đã chạy Flask C23 (tự tạo bảng với tenant text), anh muốn xoá bảng cũ hay cần script chuyển `tenant-a` → UUID?
6. **Chạy nhiều worker.** Có cần chống phát lại dùng chung để chạy nhiều worker không, hay một worker là đủ cho GĐ1?
7. **Cửa sổ 60 giây** vẫn là mặc định đề xuất, chờ anh duyệt (không đổi trong C24).
