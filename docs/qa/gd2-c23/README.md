# UI-QA C23: màn GĐ1 không còn header tin cậy

Chạy ngày 19/12/2026 trên máy local, Postgres tạm cổng 55443 (`rnosai_c23_test`), Flask studio `127.0.0.1:5055` (chỉ nhận yêu cầu có chữ ký), `studio-main.js` cổng 3000 (giải phiên rồi ký), ops-web 3200, portal-web 3100. Không gọi Meta, không gọi LLM.

Lệnh chạy:

```bash
export PTT_META_TENANT_TEST_DATABASE_URL=postgresql://postgres@localhost:55443/rnosai_c23_test
cd services/ops-web    && GD1_MATCH=meta-agent-gd2-c23-uiqa.spec.ts npx playwright test -c playwright.uiqa.config.ts
cd services/portal-web && GD1_MATCH=meta-agent-gd2-c23-uiqa.spec.ts npx playwright test -c playwright.uiqa.config.ts
```

Bốn trạng thái mỗi màn, mỗi trạng thái chụp 1440 (`-1440.png`, cả trang) và 390 (`-390.png`, màn đầu):

- **Luồng chính** (`-main`): phiên `ops-a`, có dữ liệu seed.
- **Không quyền** (`-forbidden`): phiên `no-access`. Trình duyệt vẫn lưu user có quyền xem và duyệt, nhưng máy chủ trả 403 "Bạn chưa có quyền xem Meta Ads Agent." và không có dòng dữ liệu nào.
- **Chưa đăng nhập** (`-logged-out`): token không có thật hoặc đã hết hạn. Máy chủ trả 401 "Phiên đăng nhập đã hết hạn hoặc chưa đăng nhập. Vui lòng đăng nhập lại.", không có dữ liệu.
- **Lỗi API** (`-api-error`): `page.route` trả 500, màn hiện "Lỗi API.".

Mọi yêu cầu `/api/v1/meta-studio/*` từ trình duyệt đều được kiểm: chỉ có `Authorization: Bearer`, không có `X-Tenant-Id`, `X-Client-Id`, `X-Actor`, `X-Caps`, `X-Kind`, `X-Empty`, `X-Fail` hay `X-Studio-*`.

| Màn | Đường dẫn | Luồng chính | Không quyền | Chưa đăng nhập | Lỗi API | Không có X-* |
|---|---|---|---|---|---|---|
| KPI | `/meta/agent/kpi` | Đạt `kpi-main-*` | Đạt 403 `kpi-forbidden-*` | Đạt 401 `kpi-logged-out-*` | Đạt `kpi-api-error-*` | Đạt |
| Thông báo Zalo | `/meta/agent/notifications` | Đạt `notifications-main-*` | Đạt 403 | Đạt 401 | Đạt | Đạt |
| Báo cáo (digest) | `/meta/agent/digest` | Đạt `digest-main-*` | Đạt 403 | Đạt 401 | Đạt | Đạt |
| Audit | `/meta/agent/audit` | Đạt `audit-main-*` | Đạt 403 | Đạt 401 | Đạt | Đạt |
| Sức khoẻ tài khoản | `/meta/agent/health` | Đạt `health-main-*` | Đạt 403 | Đạt 401 | Đạt | Đạt |
| Mùa vụ và handoff | `/meta/agent/seasonality` | Đạt `seasonality-handoff-main-*` | Đạt 403 (cả hai khối) | Đạt 401 | Đạt | Đạt |
| Chất lượng tín hiệu | `/meta/agent/signal` | Đạt `signal-main-*` | Đạt 403 | Đạt 401 | Đạt | Đạt |
| Độ đầy đủ (baseline) | `/meta/agent/baseline` | Đạt `baseline-main-*` | Đạt 403 | Đạt 401 | Đạt | Đạt |
| Brand Kit và KB | `/meta/agent/brand` | Đạt `brand-kb-main-*` | Đạt 403 (cả hai khối) | Đạt 401 | Đạt | Đạt |
| Quyết định SAC | `/meta/agent/sac` | Đạt `sac-main-*` | Đạt 403 | Đạt 401 | Đạt | Đạt |
| Trung tâm agent | `/meta/agent` | Đạt `hub-main-*` (không gọi API studio) | Đạt `hub-forbidden-*` (chặn ở giao diện theo quyền trong phiên) | Đạt `hub-logged-out-*` (chuyển về `/login`) | Không áp dụng: trang không gọi API | Đạt |
| Portal KB | `/client/kb` | Đạt `portal-kb-main-*` (chỉ nguồn của khách A1) | Đạt `portal-kb-forbidden-*` (vai trò viewer: không có nút Duyệt, máy chủ trả 403 khi ghi) | Đạt `portal-kb-logged-out-*` (chuyển về `/client/login`, API 401) | Đạt `portal-kb-api-error-*` | Đạt |

Kết quả: ops 43/43 đạt, portal 4/4 đạt. Không màn nào tràn ngang ở 390px.

Thư mục `gd1/` chứa ảnh của bộ e2e GĐ1 cũ (`meta-agent-uiqa.spec.ts` ops và portal) chạy lại sau khi bỏ header: dữ liệu, rỗng, cờ tắt, drawer, so sánh với CRM.

Điểm cần chủ dự án xem (ghi trong `BAO-CAO.md`): khi gặp 401 hoặc 403, màn GĐ1 vẫn hiện "không có dữ liệu" và form nhập dưới dòng lỗi, và không tự chuyển về trang đăng nhập. Đây là bố cục GĐ1 có sẵn, C23 không đổi.
