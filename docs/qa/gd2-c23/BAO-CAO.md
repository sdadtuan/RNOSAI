# Báo cáo C23: bỏ header tin cậy ở các màn GĐ1

Nhánh `feat/meta-agent-gd2-c23`, tạo từ `feat/meta-agent-gd2-c22` (`382bc865`). Không merge, không deploy, không đụng server hay DB production (cổng 5432/5433). Test DB là Postgres tạm cổng 55443 (`rnosai_c23_test`). Mọi cờ `PTT_META_AGENT_*` và `NEXT_PUBLIC_PTT_META_AGENT_*` giữ mặc định TẮT. Không gọi Meta, không gọi LLM. Không có migration mới.

## 1. Tóm tắt

Trình duyệt không còn tự khai tenant, khách, người dùng hay quyền. Màn GĐ1 và portal `/client/kb` chỉ gửi `Authorization: Bearer <phiên>`. Nest đọc phiên, tự xác định tenant, khách, người dùng, quyền và loại phiên, rồi gọi Flask bằng header có chữ ký HMAC. Flask từ chối mọi yêu cầu không có chữ ký, sai chữ ký, quá hạn hoặc phát lại. Flask đã bỏ CORS `*` và chỉ nghe trên loopback hoặc mạng nội bộ. Nghiệp vụ GĐ1 (dữ liệu, trạng thái, quyền duyệt, thông báo tiếng Việt) giữ nguyên.

| Commit | Nội dung |
|---|---|
| `bf5ff465` | Module Nest `/api/v1/meta-studio/*` (cờ riêng, mặc định tắt), ký HMAC (TS, JS, Python cùng một vector), Flask xác minh chữ ký, bỏ CORS, giới hạn địa chỉ nghe; pytest và Jest mới; `.env.example`, `docs/meta-agent-flags.md` |
| `030f44b0` | `AgentScreens.tsx` chỉ gửi Bearer và hiện lỗi 401/403 trên mọi màn; `studio-main.js` (server test) áp cùng luật; viết lại e2e GĐ1 ops và portal; `webServer` tự chạy Flask, `studio-main`, ops/portal |
| `507c455d` | UI-QA C23: 10 màn GĐ1, trung tâm `/meta/agent`, portal `/client/kb`; 1440 và 390; bốn trạng thái; kiểm không có header X-* |

## 2. Đường đi trước và sau

**Trước (C22):**

```
Trình duyệt (AgentScreens.useRows)
  └─ X-Tenant-Id, X-Client-Id, X-Actor, X-Caps, X-Kind, X-Empty  (trình duyệt tự khai)
     └─ studio-main.js :3000  (chuyển nguyên header của trình duyệt)
        └─ Flask studio_api.py :5055  (tin header, CORS *, X-Fail/X-Empty luôn có hiệu lực)
```

Ai gọi thẳng Flask hoặc sửa header trong trình duyệt đều đọc và duyệt được dữ liệu tenant khác.

**Sau (C23):**

```
Trình duyệt ── Authorization: Bearer <phiên nhân viên | phiên portal>   (không còn X-*)
  └─ Nest chính /api/v1/meta-studio/*   (cờ PTT_META_AGENT_STUDIO_ROUTES_ENABLED, mặc định tắt)
       ├─ :screen, :screen/:id  → StaffOnlyGuard
       │     tenant, actor, phạm vi khách  ← MetaPrincipalService (bảng users/tenant)
       │     caps                         ← StaffAuthService.me()  (cùng nguồn với /staff/auth/me)
       │     cần crm_facebook_ads:view, nếu không 403; client_id ngoài phạm vi → 403
       └─ portal-kb, portal-kb/:id → PortalJwtGuard
             client ← JWT portal; tenant ← bảng clients; vai trò approver → kb_source:approve, meta_agent:approve
  └─ ký HMAC-SHA256 (khoá PTT_META_STUDIO_SIGNING_KEY, chỉ ở máy chủ)
     X-Studio-Tenant / -Client / -Actor / -Caps / -Kind / -Timestamp / -Nonce / -Signature
     └─ Flask studio_api.py (127.0.0.1 hoặc IP nội bộ)
          xác minh chữ ký, cửa sổ thời gian (mặc định 60 giây), nonce chống phát lại
          không CORS; X-Empty/X-Fail chỉ khi PTT_META_STUDIO_TEST_SWITCHES=1
```

Chuỗi được ký (mỗi dòng cách nhau `\n`): `ptt-meta-studio-v1`, METHOD, path, sha256(body), tenant, client, actor, caps (bỏ trùng, sắp xếp, nối dấu phẩy), kind, timestamp (giây unix), nonce. Một vector cố định được kiểm ở cả Jest (TS và JS) và pytest để ba bản cài đặt không lệch nhau.

Lỗi trả về tiếng Việt, ví dụ 401 "Phiên đăng nhập đã hết hạn hoặc chưa đăng nhập. Vui lòng đăng nhập lại.", 403 "Bạn chưa có quyền xem Meta Ads Agent.". Khi thiếu khoá ký, Nest trả 503; Flask từ chối, Nest trả 502 `studio_rejected`; Flask không chạy, Nest trả 502 `studio_unavailable`.

**`studio-main.js` (câu 3 của đề bài): chọn cách "áp cùng luật".** Server test này vẫn dùng cho e2e GĐ1 vì nó nhẹ (không cần cả Nest chính, DB `users`/`clients` thật). Nó giải phiên từ một bảng token test phía máy chủ (`studio-staff:ops-a`, `studio-staff:no-access`, phiên portal sau đăng nhập), bỏ qua mọi X-* của trình duyệt, trả 401/403 tiếng Việt, ký bằng `studio-signature.js` và chỉ chuyển `X-Studio-*` sang Flask. CORS chỉ cho `Authorization` và `Content-Type`, nên trình duyệt không gửi được X-Tenant-Id kể cả khi cố. Đường Nest chính được kiểm bằng Jest, gồm một bộ chạy Flask thật (`meta-studio.flask.spec.ts`).

## 3. File thay đổi

- Nest: `services/ptt-crm-api/src/meta-agent/meta-studio.{module,controller,service}.ts`, `meta-studio-signature.ts`, `src/studio-signature.js` (bản CommonJS cho server test), `src/app.module.ts` (nạp module theo cờ), `src/studio-main.js`, `.env.example`.
- Jest mới: `meta-studio-signature.spec.ts`, `meta-studio.http.spec.ts`, `meta-studio.flask.spec.ts`.
- Flask: `ptt_meta/studio_api.py`, mới `ptt_meta/studio_signature.py`; pytest mới `tests/test_meta_studio_signature.py`.
- ops-web: `src/components/meta-agent/AgentScreens.tsx`; e2e `meta-agent-uiqa.spec.ts` (viết lại), mới `e2e/gd1-servers.ts`, `e2e/meta-agent-gd2-c23-uiqa.spec.ts`; `playwright.uiqa.config.ts`.
- portal-web: `src/app/kb/page.tsx` (hiện `message` tiếng Việt thay vì mã lỗi, bắt lỗi mạng); e2e `meta-agent-uiqa.spec.ts`, mới `meta-agent-gd2-c23-uiqa.spec.ts`; `playwright.uiqa.config.ts`.
- Tài liệu: `docs/meta-agent-flags.md`, `docs/qa/gd2-c23/` (báo cáo, README, ảnh).

## 4. Biến môi trường mới (chỉ tên)

| Biến | Nơi đọc | Mặc định | Ghi chú |
|---|---|---|---|
| `PTT_META_AGENT_STUDIO_ROUTES_ENABLED` | Nest chính | tắt | Tắt thì module không nạp, route 404 |
| `PTT_META_STUDIO_SIGNING_KEY` | Nest chính, Flask, `studio-main.js` | trống | Chỉ ở máy chủ, không bao giờ là `NEXT_PUBLIC_*`. Trống: Nest trả 503, Flask không khởi động |
| `PTT_META_STUDIO_INTERNAL_URL` | Nest chính | `http://127.0.0.1:5055` | Địa chỉ Flask nội bộ |
| `PTT_META_STUDIO_MAX_SKEW_SECONDS` | Flask | 60 | Mặc định đề xuất, cần duyệt |
| `PTT_META_STUDIO_HOST` | Flask | `127.0.0.1` | Chỉ nhận IP loopback hoặc mạng nội bộ, không nhận `0.0.0.0` hay IP công khai |
| `PTT_META_STUDIO_TEST_SWITCHES` | Flask | tắt | Chỉ khi bằng `1` thì `X-Empty`/`X-Fail` mới có hiệu lực. Không đặt ở production |

Bỏ: `NEXT_PUBLIC_PTT_STUDIO_URL` (ops-web dùng `META_API_BASE` có sẵn).

## 5. Kiểm thử theo yêu cầu

| Yêu cầu | Ở đâu | Kết quả |
|---|---|---|
| Gọi thẳng Flask không khoá hoặc sai chữ ký bị từ chối | pytest `test_no_signature_is_refused_even_with_browser_headers` (401, không chạy SQL), `test_wrong_key_is_refused`, `test_no_key_configured_refuses_everything`; Jest `meta-studio.flask.spec.ts` "Flask refuses a direct call without a signature…"; Playwright GĐ1 "flask refuses direct calls without a valid signature" | Đạt (401, không chạy SQL) |
| Bearer hợp lệ kèm header giả vẫn theo phiên thật | Jest `meta-studio.http.spec.ts` (tenant, actor, client, caps, kind được ký từ phiên; `x-tenant-id` và `authorization` không đi sang Flask); Playwright "server session wins over forged headers…"; portal "portal kb API follows the portal session…" | Đạt |
| Không Bearer: 401; không quyền: 403 không dữ liệu | Jest http spec; Playwright GĐ1 và UI-QA C23 (40 ca màn và 3 ca trung tâm) | Đạt |
| Chữ ký quá hạn hoặc sửa tenant/caps bị từ chối | pytest: quá hạn ±61 giây, sửa tenant, caps, actor, kind, body, path, phát lại cùng nonce, thiếu nonce | Đạt |
| Portal: khách chỉ thấy `portal-kb` của mình | Jest flask spec "portal isolation"; Playwright portal (A1, A2, B1; header giả bị bỏ qua; token nhân viên và token portal không dùng lẫn) | Đạt |
| Không có `ACAO *` | pytest `test_no_cors_header_and_no_preflight`; Jest http spec; Playwright GĐ1. Nest chính dùng danh sách origin cấu hình sẵn (`main.ts`), không `*` | Đạt |
| Luồng GĐ1 cũ vẫn chạy | Playwright GĐ1 ops 13/13 + cờ tắt 1/1, portal 2/2 + cờ tắt 1/1 | Đạt |
| Playwright C19 đến C22 và portal | Bảng mục 6 | Đạt hết |

## 6. Kết quả so với C22

| Bộ | C22 | C23 | So sánh |
|---|---|---|---|
| pytest `tests/test_meta_agent*.py` | 7 failed, 230 passed, 1 skipped | 7 failed, 230 passed, 1 skipped | Cùng đúng 7 test hỏng sẵn (diff rỗng) |
| pytest `tests/test_meta_studio_signature.py` (mới) | không có | 22 passed | Mới |
| Jest `ptt-crm-api` toàn bộ (Postgres tạm) | 28 suite fail, 32 test fail, 6069 passed | 28 suite fail, 32 test fail, 6087 passed | Cùng tập suite hỏng (diff rỗng), không suite nào trong `src/meta-agent`; +18 test mới đều pass (chữ ký 4, HTTP 10, Flask thật 4) |
| Vitest `ops-web` | 9 failed, 1771 passed (6 file hỏng) | 9 failed, 1771 passed (6 file hỏng) | Cùng tập file hỏng (diff rỗng) |
| `tsc --noEmit` ops-web | 0 lỗi | 0 lỗi | Không đổi |
| `tsc --noEmit` portal-web | 0 lỗi | 0 lỗi | Không đổi |
| `tsc --noEmit` ptt-crm-api | 37 lỗi | 37 lỗi (diff rỗng) | Không lỗi nào ở file mới |

Các test hỏng sẵn đều nằm ngoài Meta Ads Agent (leads-funnel, seo-agent, b2b, account, admin nav…) và đã hỏng từ trước C22.

Playwright (máy local, cùng cách chạy như C22):

| Bộ | C23 |
|---|---|
| GĐ1 ops cờ bật / tắt | 13 passed / 1 passed |
| GĐ1 portal cờ bật / tắt | 2 passed / 1 passed |
| UI-QA C23 ops / portal | 43 passed / 4 passed |
| C19 bật / tắt / một phần | 29 / 2 / 2 passed |
| C20 bật / tắt / một phần | 44 / 3 / 3 passed |
| C21 bật / tắt | 37 / 1 passed |
| C22 bật / tắt | 80 / 1 passed |
| Portal C21 bật / tắt, portal C22 | 6 / 1 / 7 passed |

Ảnh của C19 đến C22 chỉ lệch vài điểm ảnh khi chạy lại nên đã hoàn tác, không commit.

## 7. UI-QA

Bảng đầy đủ ở `docs/qa/gd2-c23/README.md`. Ảnh tiêu biểu:

- Luồng chính: `kpi-main-1440.png`, `sac-main-390.png`, `brand-kb-main-1440.png`, `portal-kb-main-390.png`
- Không quyền (trình duyệt vẫn khai có quyền, máy chủ trả 403): `kpi-forbidden-1440.png`, `portal-kb-forbidden-1440.png`
- Chưa đăng nhập: `brand-kb-logged-out-390.png`, `hub-logged-out-1440.png`, `portal-kb-logged-out-390.png`
- Lỗi API: `signal-api-error-1440.png`, `portal-kb-api-error-390.png`
- Ảnh bộ e2e GĐ1 cũ chạy lại: `gd1/`

## 8. Chưa làm và câu hỏi cho anh

1. **Nguồn quyền của nhân viên.** Caps lấy từ `StaffAuthService.me()` (giống `/staff/auth/me` mà trình duyệt từng gửi), không lấy từ caps của `MetaPrincipalService`, vì `TENANT_ROLE_TEMPLATES` chưa có `meta_agent:approve` mà nút Duyệt GĐ1 và Flask `decide` cần. Tenant, actor và phạm vi khách vẫn lấy từ `MetaPrincipal`. Anh muốn giữ như vậy, hay thêm `meta_agent:approve` vào mẫu vai trò tenant để dùng một nguồn?
2. **Quyền tối thiểu để xem màn GĐ1** đang là `crm_facebook_ads:view` (đúng với điều kiện hiển thị hiện có của ops-web). Anh xác nhận?
3. **Cửa sổ thời gian chữ ký 60 giây** là mặc định đề xuất. Anh duyệt hay muốn số khác?
4. **Nhân viên có phạm vi một vài khách:** chữ ký mang `clientIds[0]` (khách đầu tiên), nhân viên toàn tenant mang client rỗng. Flask chỉ lọc theo client với phiên `client` (portal), nên với nhân viên, client chỉ ảnh hưởng dòng mới tạo. Có cần lọc danh sách theo phạm vi khách của nhân viên không? Đây là đổi nghiệp vụ nên em chưa làm.
5. **Màn khi gặp 401/403:** dòng lỗi tiếng Việt hiện rõ, nhưng vẫn hiện "không có dữ liệu" và form nhập bên dưới, và không tự chuyển về trang đăng nhập. Đó là bố cục GĐ1 có sẵn; em không đổi. Anh có muốn ẩn form và chuyển về `/login` khi 401 không?
6. **Câu chữ 403 khi người xem portal bấm duyệt:** server test trả "Bạn chưa có quyền xem Meta Ads Agent." (chữ "xem" chưa sát với thao tác ghi). Trên Nest chính, người xem portal được chuyển sang Flask với caps rỗng và Flask trả mã lỗi duyệt của mình. Anh muốn một câu riêng cho thao tác ghi không?
7. **Flask vẫn là dịch vụ test:** `main()` gọi `seed()` (xoá rồi nạp lại `meta_studio_items`), và `_conn()` dùng `PTT_META_TENANT_TEST_DATABASE_URL`, nếu không có thì dùng `DATABASE_URL`. C23 không đổi phần này vì là nghiệp vụ, nhưng **không được chạy Flask này trỏ vào DB production**. Cần một đợt riêng để tách `seed()` khỏi `main()` và dùng bảng thật trước khi lên production.
8. **Tenant dạng chữ và dạng UUID:** seed của Flask dùng `tenant-a`/`tenant-b`, còn Nest chính ký tenant UUID từ `users`/`clients`. Dữ liệu thật phải lưu `tenant_id` theo UUID dạng chữ thì mới khớp.
9. **Worktree:** worktree C22 được chuyển (`git worktree move`) thành worktree C23 để dùng lại `node_modules` vì ổ đĩa gần đầy. Nhánh C22 không bị sửa.
10. **Chưa làm:** chưa xoay khoá (một khoá, không có key id). Nếu cần xoay không gián đoạn, đợt sau có thể thêm khoá phụ. Chống phát lại giữ nonce trong bộ nhớ một tiến trình Flask (tối đa 100.000 nonce, giữ hai lần cửa sổ); chạy nhiều tiến trình Flask thì cần kho chung (ví dụ Redis).

## 9. Cấu hình production cần có (chưa deploy)

1. Tạo một khoá ngẫu nhiên (ít nhất 32 byte) làm `PTT_META_STUDIO_SIGNING_KEY`, đặt cùng giá trị cho Nest chính và Flask qua kho secret. Không đặt ở ops-web hay portal-web, không có tiền tố `NEXT_PUBLIC_`.
2. Flask: `PTT_META_STUDIO_HOST=127.0.0.1` (hoặc IP mạng nội bộ nếu khác máy), không mở cổng 5055 ra ngoài ở firewall hay reverse proxy. Không đặt `PTT_META_STUDIO_TEST_SWITCHES`.
3. Nest chính: `PTT_META_STUDIO_INTERNAL_URL` trỏ tới Flask nội bộ; bật `PTT_META_AGENT_STUDIO_ROUTES_ENABLED` khi đã sẵn sàng.
4. ops-web và portal-web: `NEXT_PUBLIC_PTT_API_URL` trỏ tới Nest chính (đã có). Không còn biến URL riêng cho studio.
5. Đồng hồ máy chủ Nest và Flask phải đồng bộ (NTP), vì chữ ký lệch quá cửa sổ sẽ bị từ chối.
6. Trước khi bật: giải quyết mục 7 và 8 ở trên (Flask không được seed trên DB thật).
7. Không chạy `studio-main.js` ở production: đó là server test, token nhân viên của nó là bảng cố định.
