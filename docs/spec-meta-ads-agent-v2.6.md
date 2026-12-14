# SRS/PRD – Meta Ads AI Agent (tên cũ: AdPilot)

| Mục | Nội dung |
|---|---|
| Phiên bản | 2.6 (bản nháp để duyệt; ghi quyết định anh chốt ngày 14/12/2026 cho câu 57 (khai SAC theo quy tắc cứng, mặc định NONE khi chỉ nhắm Việt Nam) và câu 47/58 (CA3 duyệt lần lượt Approver rồi khách, SLA theo giờ làm việc) trên nền v2.5) |
| Ngày | 14/12/2026, 23:45 (giờ Việt Nam, UTC+7) |
| Chủ sở hữu | Anh Trương Quốc Tuấn, CÔNG TY TNHH GIẢI PHÁP QUẢNG CÁO PTT |
| Nền tảng triển khai | CRM RNOSAI (rs.pttads.vn, portal.pttads.vn), repo `sdadtuan/RNOSAI` |
| Thay thế | SRS/PRD v2.5 (14/12/2026); trước đó v2.4, v2.3, v2.2, v2.1, v2.0, v1.0 |
| Mô hình | **SaaS đa khách hàng (multi-tenant)**. PTT là nhà vận hành nền tảng và là tenant đầu tiên |
| Trạng thái | Chờ anh duyệt. Các ngưỡng và tham số trong tài liệu là *mặc định đề xuất, cần duyệt*, trừ các quyết định đã chốt ghi ở mục 0.4. Mục 0.5 ghi phần bổ sung của v2.2; mục 0.6 ghi phần bổ sung của v2.3; mục 0.7 ghi phần bổ sung của v2.4; mục 0.8 ghi phần bổ sung của v2.5; mục 0.9 ghi phần bổ sung của v2.6 |

> **Ghi chú bảo mật (bắt buộc xử lý trước khi triển khai):** khi kiểm ngày 14/12/2026, GitHub trả về trạng thái **public** cho các repo `RNOSAI`, `PTTADS`, `PTTCRM`, `PTTSHOP`. Cây file còn có `database.db` ở gốc và thư mục PDF báo cáo khách. **Cần chuyển các repo sang private, rà lại lịch sử commit và xoay vòng mọi khoá/token có thể đã lộ trước khi làm bất kỳ phần nào của spec này.**

## 0. Cách đọc tài liệu

### 0.1 Nhãn trạng thái tính năng

| Nhãn | Ý nghĩa |
|---|---|
| **[ĐÃ CÓ]** | Đã có trong RNOSAI, dùng lại, chỉ cấu hình hoặc chỉnh nhỏ |
| **[NÂNG CẤP]** | Đã có một phần trong RNOSAI, cần mở rộng hoặc sửa |
| **[MỚI]** | Chưa thấy trong code RNOSAI, phải xây mới |

Nguồn hiện trạng là bản kiểm code ngày 14/12/2026 (khoảng 300 file liên quan đã tải về, chưa đọc hết repo). "Chưa thấy" nghĩa là chưa thấy trong các file đã đọc. Cờ `PTT_META_*` đang bật hay tắt trên production **không xem được từ repo**, cần kiểm `.env` trên VPS.

### 0.2 Quy ước tham số

- Mọi ngưỡng (phần trăm, số tiền, số giờ, số lần) là **tham số cấu hình** theo cấp: toàn nền tảng, tenant, khách hàng (client), ad account, playbook. Giá trị trong tài liệu ghi *"MĐ đề xuất, cần duyệt"* (MĐ = mặc định).
- Tài liệu không đưa số liệu kinh doanh, giá dịch vụ hay chọn nhà cung cấp thay anh. Chỗ nào cần quyết định thì nằm ở mục 10 (Câu hỏi mở).
- Giới hạn của Meta chỉ ghi khi đã có nguồn kiểm (Phụ lục E). Chỗ chưa kiểm ghi **"cần kiểm"**.
- Mã yêu cầu: `FR-<module>.<số>` (chức năng), `NFR-<nhóm>.<số>` (phi chức năng), `AC-<số>` (nghiệm thu), `PB-<số>` (playbook), `AUD-<số>` (luật audit).

### 0.3 Những điểm v2.0 thay đổi so với v1.0

1. Đặt lõi agent **trong RNOSAI**, tận dụng DB Postgres, RBAC theo caps, phân quyền theo khách, Temporal, hàng đợi `ptt_jobs`, kênh thông báo đã có. n8n không nằm trong lõi.
2. Thêm **mức tự chủ L0–L3** cấu hình theo khách hoặc ad account, vòng lặp agent đầy đủ (quan sát → chẩn đoán → đề xuất → kiểm policy → thực thi → xác minh → theo dõi → tự rollback) và **thư viện playbook**.
3. Thêm module **Audit chiến dịch thông minh** với bộ luật kiểm tra, điểm sức khoẻ theo khách và báo cáo có ưu tiên.
4. Thêm module **Quản lý rủi ro**: ma trận R0–R4 thống nhất (ngưỡng là tham số), trần ngân sách, giới hạn tốc độ, giờ cấm theo múi giờ ad account, circuit breaker, kill switch nhiều cấp, quota Meta, bảo mật token, chống prompt injection, PII, chi phí LLM, audit bất biến có băm chuỗi.
5. Sửa các mâu thuẫn của v1: đồng bộ 15–60 phút so với KPI 30 phút (tách đường nóng/lạnh), ngưỡng 10%/20% (đưa về tham số), rollback 1 phút vướng giới hạn Meta và policy 48 giờ (rollback có ngoại lệ kiểm soát), thêm múi giờ và tiền tệ, kill switch với hàng đợi, SLA cho R4 và xử lý EXPIRED.
6. Tích hợp CRM sâu: doanh thu thật vào `conversion_value`, chỉ số CPQL, ghép lead tới mức ad set/ad.
7. Lộ trình 4 giai đoạn theo đúng mong muốn của anh, có **điều kiện để bật pha sau** và danh sách việc kỹ thuật cụ thể trên code hiện có.

### 0.4 Lịch sử thay đổi v2.1

Ngày 14/12/2026 (UTC+7). Các quyết định anh Tuấn đã chốt và nơi sửa trong tài liệu:

| # | Quyết định | Nội dung thay đổi | Mục bị sửa |
|---|---|---|---|
| D1 | **Bán dưới dạng SaaS cho nhiều khách** | Multi-tenant thật từ đầu (cách ly tenant ở DB và ứng dụng, `tenant_id` trên mọi bảng của agent); khách tự kết nối Business/ad account qua Facebook Login for Business; App Review và Full access là điều kiện bắt buộc trước khi mở bán; billing/gói (M14); client portal là tính năng chính; n8n không nằm trong đường khách nhìn thấy | 1.1, 1.3, 1.4, 1.5, 2.3, 3.1, 3.2, **3.13 (mới)**, M1, M12, M14, 4.9.8, 5, 7.5, 8, 9, 10 |
| D2 | **Ngưỡng tự áp dụng: tăng và giảm ngân sách đều tối đa 10%** | `auto_max_increase_pct = 10`, `auto_max_decrease_pct = 10` (chốt). Vượt 10% thì phải duyệt theo ma trận R. Các ngưỡng khác vẫn là tham số | 4.9.2, 4.6.3, PB-04, Phụ lục A, 10.2 |
| D3 | **Kênh cảnh báo chính: thông báo trong CRM (in-app trên ops-web và portal) + Zalo** | Slack và email thành kênh tuỳ chọn. Viết lại luồng `meta_alerts` → outbox → in-app + Zalo, ghi `notified_at`; làm rõ `ptt_zalo` là module Zalo Ads, không phải kênh gửi tin | 1.3, 2.2, 3.2, 3.3, 3.10, M3, M4, 9.2, Phụ lục B |
| D4 | **Lead đạt chất lượng = lead có điểm ≥ 80 trên CRM** | Dùng chấm điểm lead đã có (`crm_lead_scoring.py`, cột `crm_leads.lead_score`, thang 0–100). CPQL = chi tiêu / số lead có điểm ≥ 80. **Cần anh xác nhận là "≥ 80" hay "đúng bằng 80"** | 1.5, M11, AUD-24, PB-11, Phụ lục A |
| D5 | **Doanh thu lấy từ deal trong CRM** | Chỉ tính deal ở trạng thái chốt/won (MĐ, **cần anh xác nhận**); chuỗi ghép deal → lead → campaign/ad set/ad; doanh thu thật ghi vào `daily_performance.conversion_value`, giá trị Meta báo chuyển sang cột riêng; ROAS thật = `conversion_value` / chi tiêu | M11 (4.11.2 mới), 5.1, 9.2 |
| D6 | **Admin/Approver chưa chốt người** | Là vai trò cấu hình được trong RBAC; mỗi tenant tự gán người. Tenant phải có ít nhất 1 Admin và 1 Approver trước khi bật ghi | 1.4, M8, 4.9.8, 9.3, 10.2 |

Các mục khác cũng sửa theo: mục 5 (`tenant_id` trên mọi bảng, bảng mới `tenants`, `tenant_role_assignments`, gói/billing, `client_notifications`, `zalo_recipients`, `meta_lead_quality_snapshots`), 7.4–7.5 (RLS, App Review/Full access bắt buộc trước khi bán), 8 (AC-6, AC-14 sửa; AC-15–AC-17 mới), 9 (T0.9–T0.10, T1.x in-app + Zalo, nhóm việc TS.x và cổng "Mở bán SaaS"), 10.1 (RK-14–RK-17).

Câu hỏi mở đã chốt được đánh dấu ở mục 10.2.1; câu còn mở và câu mới ở 10.2.2.

### 0.5 Lịch sử thay đổi v2.2

Ngày 14/12/2026 (UTC+7). Bổ sung theo checklist "kỹ năng cho agent" anh gửi. Bảng đối chiếu từng ý với v2.1 ở file riêng `doi-chieu-checklist-v2.2.md`. Không đổi quyết định D1–D6: trần tự áp dụng vẫn là **10%**; các con số 15%, 15–25% trong nguồn tham khảo **không áp dụng**.

| Nhóm | Bổ sung | Mã mới hoặc sửa | Mục |
|---|---|---|---|
| Learning phase | Đọc `learning_stage_info` qua API; luật "không sửa" khi ad set đang học; cooldown sau thay đổi lớn; gom thay đổi theo đợt; scale theo bậc ≤ 10% | FR-7.24–FR-7.31, PB-14, AUD-08 (sửa), AC-18, T1.12, T2.16, T3.14 | 4.7.7 (mới) |
| Cấu trúc và creative | Phát hiện tài khoản chia vụn và đề xuất gom; creative theo lô; gợi ý Advantage+ (chỉ đề xuất) | AUD-25, AUD-26, PB-12, FR-6.10 | 4.5.2, 4.6.5 (mới), 4.7.3 |
| Phân tích thật | Điều chỉnh mùa vụ/ngày lễ; mức tin cậy, tương quan và nhân quả, holdout/trước–sau; nghi ngờ đề xuất tăng chi liên tục, đối chiếu mô hình độc lập dựa trên CRM | FR-4.13, FR-6.11, FR-6.12, CB-09, AC-23 | 4.4, 4.6.6 (mới), 4.9.7 |
| Tuân thủ chính sách | Pre-flight nội dung (từ cấm, hứa hẹn, ngành hạn chế, Special Ad Categories, landing page khớp, URL sống, địa lý); giới hạn gửi lại ad bị từ chối; breaker khi từ chối tăng vọt; mỗi khách một ad account | FR-10.10–FR-10.17, PB-05 (sửa), CB-07, FR-1.11, AC-19, AC-20 | 4.10.1 (mới) |
| Sức khoẻ tài khoản | Module M15: trạng thái ad account, lý do vô hiệu hoá, thanh toán, spend cap, Account Quality và điểm phản hồi Page (cần kiểm); checklist onboarding; warm-up tài khoản mới | M15, FR-15.1–FR-15.10, AUD-28, CB-08, AC-21 | 4.15 (mới) |
| Spend guardrails | Từ chối khi dữ liệu cũ quá X phút theo loại hành động; ngân sách campaign mới vượt ngưỡng phải duyệt cao hơn; đề xuất tạm dừng khi CPL/CPQL vượt ngưỡng N lần liên tiếp; ghi rõ 15% của nguồn không áp dụng | FR-9.27–FR-9.30, PB-13, AC-22 | 4.9.4a (mới) |
| Phân cấp quyền | Bảng đối chiếu chỉ đọc/copilot/tự động với L0–L3; mặc định L0 hoặc L1 khi onboarding | 4.7.1 (bổ sung) | 4.7.1 |
| An toàn vận hành | Dừng và chuyển cho người (handoff); chống nhắm sai địa lý; nguồn prompt injection mới (comment, lead form, landing page); allowlist hành động; báo cáo tuần dễ hiểu | FR-7.32, AUD-27, FR-9.31–FR-9.34, FR-3.10, AC-24, AC-25 | 4.7.4, 4.9.10, 4.3 |
| Circuit breaker | Đặt mã CB-01–CB-06 cho các breaker có sẵn, thêm CB-07–CB-09 | CB-01–CB-09 | 4.9.7 |
| Nguồn | Phụ lục F (nguồn bên thứ ba, chưa kiểm chứng); Phụ lục E thêm số liệu đã kiểm từ tài liệu chính thức của Meta | Phụ lục E, F | 11 |

### 0.6 Lịch sử thay đổi v2.3

Ngày 14/12/2026 (UTC+7). Bổ sung theo danh sách "Các module nâng cao" A1–A12 anh gửi. Bảng đối chiếu từng ý với v2.2 ở file riêng `doi-chieu-module-nang-cao-v2.3.md`. Không đổi quyết định D1–D6: trần tự áp dụng vẫn là **10%** cho cả tăng và giảm (D2). **GĐ0–GĐ1 vẫn không có lệnh gọi LLM mới**; mọi phần dùng LLM ở v2.3 bắt đầu từ GĐ2. Số liệu của Meta chỉ ghi khi đã đọc trên tài liệu chính thức (Phụ lục E); số của nguồn bên thứ ba chỉ là tham khảo (Phụ lục F).

| Module anh nêu | Bổ sung chính | Mã mới hoặc sửa | Mục |
|---|---|---|---|
| A1 Chất lượng tín hiệu | Module mới M16: đọc EMQ và độ phủ CAPI qua Dataset Quality API (chỉ cho sự kiện web), chỉ số phủ khoá khớp nội bộ cho sự kiện lead từ CRM, kiểm tham số em/ph/fbc/fbp/external_id, quy tắc băm, `event_id` chống trùng, so khoảng trống với CAPI hiện có của RNOSAI; breaker mới chặn scale khi tín hiệu kém | FR-16.1–16.12, AUD-30–AUD-32, CB-10, AC-26, T1.18, `signal_quality` | 4.16 |
| A2 Tuân thủ và an toàn tài khoản | Đã có ở v2.2 (pre-flight, M15, PB-05); chỉ thêm liên kết với vai trò Compliance (3.14) | Không mã mới | 4.10.1, 4.15, 3.14 |
| A3 Đo hiệu quả gia tăng | Holdout là chuẩn; so trước/sau chỉ là chỉ báo yếu; thiết kế Conversion Lift; cỡ holdout bằng công thức lực thống kê; so nhóm agent quản với nhóm làm tay; Incremental Attribution và profit ROAS ghi đúng trạng thái | **Sửa FR-6.11**, FR-6.13–6.20, AC-27, T4.8–T4.10, RK-22, `incrementality` | 4.6.6, 4.6.7 |
| A4 Creative bandit | Phân bổ thử creative kiểu Thompson sampling có trần thăm dò, chỉ chạy theo đợt và tôn trọng learning; ngưỡng thay creative (tần suất > 3,0 ở audience lạnh, CTR giảm > 25% so đỉnh, tham số); mỗi test một biến | FR-6.21–6.26, **sửa PB-03**, AC-28, T3.19, RK-23, `creative_bandit` | 4.6.2, 4.6.8 |
| A5 Phân bổ ngân sách | Phân bổ theo CPA/ROAS đã hiệu chỉnh gia tăng và CPQL; dự báo pacing tháng; giữ bậc ≤ 10%, trần cứng, campaign được bảo vệ | FR-6.27–6.29, T2.25, T4.9, `allocation` | 4.6.3 |
| A6 Learning phase | Đã có ở v2.2 (FR-7.24–7.31, AUD-08, PB-12); làm rõ FR-7.29 gọi PB-12 | Sửa nhỏ FR-7.29 | 4.7.7 |
| A7 Lead quality và dự án | CPL thật, CPQL ≥ 80, doanh thu theo ad, lead rác đã có; thêm chiều **dự án** cho bất động sản | FR-11.13–11.15, FR-3.11, T2.24 | 4.11 |
| A8 Đa vai trò (multi-agent) | Bảy vai trò; Executor là code tất định không LLM; Verifier tính lại mọi số bằng code và chặn khi lệch; chính sách định tuyến model (chỉ liệt kê lựa chọn); trần chi phí LLM theo tenant | FR-A.1–A.10, AC-29, T1.20, T2.18, RK-24, `agents`, sửa `llm` | 3.14 |
| A9 Mức tự chủ và Trust Score | Ánh xạ 4 bậc vào L0–L3; Trust Score là điều kiện nâng mức; hai thay đổi liên tiếp làm xấu đi thì tự khoá ghi | FR-7.33–7.38, CB-11, AC-30, T2.19, T3.18, `trust_score`, `write_lock`; **sửa cổng 9.3** | 4.7.1, 4.7.8, 4.9.7, 9.3 |
| A10 Shadow và backtest | So hành động shadow với quyết định của người; backtest luật trên dữ liệu lịch sử, có ngưỡng đạt trước khi bật | FR-7.39–7.42, AC-31, T1.19, T2.20–T2.21, `shadow`, `backtest` | 4.7.9 |
| A11 Bộ nhớ theo khách | Bộ nhớ mục tiêu, từ cấm, mùa vụ, thử nghiệm đã chạy; học từ chấp nhận/từ chối chỉ để xếp hạng, không tự đổi policy hay ngưỡng; cách ly tenant | FR-7.43–7.47, AC-32, T2.22, `memory`; **sửa FR-6.8** | 4.7.10, 4.6.1 |
| A12 Báo cáo | Báo cáo dạng kể (đã đổi gì, vì sao, kết quả, bước tiếp); portal white-label; báo cáo hiệu quả của chính agent (gắn A3) | FR-3.12–3.14, AC-33, T2.23, `reporting` | 4.3 |
| Lộ trình | Gán module vào giai đoạn; GĐ1 chỉ thêm việc chỉ đọc không LLM (đo tín hiệu, ghi dữ liệu nền cho shadow/backtest) | T1.18–T1.20, T2.18–T2.25, T3.18–T3.19, T4.8–T4.10 | 9.1, 9.2 |
| Nguồn | Phụ lục E thêm số liệu đã kiểm (Dataset Quality API, băm, chống trùng, Conversion Lift, Incremental Attribution, profit); Phụ lục F thêm 4 nguồn | Phụ lục E, F | 12–15 |

**Các chỗ của v2.2 bị sửa ở v2.3:**

1. **FR-6.11** (4.6.6): so trước/sau không còn được coi là bằng chứng nhân quả; luôn gắn nhãn "chỉ báo yếu"; holdout/thử nghiệm ngẫu nhiên là phương pháp chuẩn.
2. **4.6.2 và PB-03** (fatigue): ngưỡng CTR giảm so đỉnh đổi MĐ từ 30% xuống **25%** (theo danh sách A4 của anh, vẫn là tham số cần duyệt); điều kiện tần suất > 3,0 gắn với **audience lạnh** (tham số `audience_temperature`).
3. **FR-6.8** (4.6.1): học từ phản hồi chỉ để xếp hạng/ưu tiên đề xuất; không tự đổi ngưỡng hay policy (v2.2 cho phép đề xuất đổi ngưỡng có người duyệt; v2.3 giữ việc đề xuất cho Admin nhưng không tự áp dụng).
4. **FR-7.29**: ghi rõ gọi PB-12 khi learning limited.
5. **3.11 LLMGateway và Phụ lục A `llm`**: thêm trần chi phí LLM theo tenant và chính sách định tuyến theo vai trò (3.14).
6. **9.3 Cổng chuyển mức**: L1 → L2 và L2 → L3 thêm điều kiện Trust Score và backtest đạt.
7. **9.1 Lộ trình**: thêm bảng gán module v2.3 vào từng giai đoạn.
8. **8.1 KPI**: thêm KPI hiệu quả gia tăng của agent và EMQ/độ phủ CAPI.

### 0.7 Lịch sử thay đổi v2.4

Ngày 14/12/2026 (UTC+7). Bổ sung phần **Content Agent** (C1–C8) và quy tắc đăng bài lên Facebook Page và Instagram theo tài liệu anh gửi. Bảng đối chiếu từng ý với v2.3 ở file riêng `doi-chieu-content-agent-v2.4.md`. Anh có nhắc "v1.2": trong bộ tài liệu này, phụ lục content đó chính là **phần bổ sung của bản v2.4** (M17, M18). Không đổi D1–D6. **GĐ0–GĐ1 không có LLM và không sinh nội dung**; trong GĐ1 chỉ thêm nền dữ liệu Brand Kit/Knowledge Base (T1.21). Phạm vi chỉ **Facebook Page và Instagram (Business/Creator)**; Threads, TikTok, YouTube và Facebook Group nằm ngoài phạm vi.

| Mục anh nêu | Bổ sung chính | Mã mới hoặc sửa | Mục |
|---|---|---|---|
| C1–C2 Lập kế hoạch, sinh content | Lịch theo mục tiêu, content pillar, chiến dịch ads; sinh caption, kịch bản Reels, biến thể A/B theo giọng thương hiệu | FR-17.1–17.8 | 4.17.1 |
| C3 Ảnh/video | Xuất 1:1, 4:5, 9:16 kèm kiểm theo vị trí đăng; pipeline gắn ComfyUI hoặc model khác qua định tuyến (chỉ liệt kê lựa chọn); lưu nguồn gốc asset; kiểm lỗi chữ, hình méo; trần chi phí sinh theo tenant | FR-17.9–17.17, `asset_generation` | 4.17.2 |
| C4 Brand Kit và KB | Claim chỉ lấy từ nguồn đã duyệt có ngày hiệu lực; thiếu nguồn thì không sinh claim; Verifier kiểm claim với KB | FR-17.18–17.24, T1.21 | 4.17.3 |
| C5 Kiểm duyệt, khai báo AI | Compliance Checker PASS/NEEDS_EDIT/BLOCK; mức duyệt nội dung CA1–CA3 (anh gọi L1–L3); tự gắn cờ khai báo AI, đặt `is_ai_generated` qua API khi có; giữ metadata C2PA/IPTC; ảnh AI bất động sản ≥ CA2 và ghi "ảnh minh họa" | FR-17.25–17.36, AUD-33, AUD-34 | 4.17.4, 4.17.5 |
| C6 Đăng bài | FB Page (lịch Meta 10 phút–30 ngày, xa hơn giữ nội bộ), FB Reels, IG hai bước với lịch nội bộ, đọc quota thật; dùng chung MetaGateway; gỡ bài R3; kill switch K6 dừng đăng trong 1 phút và huỷ bài đã hẹn trên Meta | FR-18.1–18.16, CB-12, K6 | 4.18.1, 4.18.2 |
| C7 Hiệu quả, boost | Đo organic; đề xuất boost đi qua ChangeRequest của phần ads (ma trận R, trần 10%, trần cứng) | FR-18.17–18.21, PB-15 | 4.18.3 |
| C8 Comment/inbox (tuỳ chọn) | Gợi ý trả lời từ KB; nội dung nhạy cảm chuyển người; comment là dữ liệu không tin cậy; không tự gửi trừ khi tenant bật và có allowlist; tôn trọng cửa sổ 24 giờ | FR-18.22–18.28 | 4.18.4 |
| Vai trò | Thêm vai trò mẫu Editor; mở rộng quyền AM, Approver, khách người duyệt cho content | Bảng vai trò | 1.4 |
| Dữ liệu, tool | 18 bảng content; tool READ/WRITE content | Mục 5, 6 | 5, 6 |
| Lộ trình | Luồng content riêng GĐC1–GĐC3 sau GĐ2/GĐ3; App Review quyền đăng bài gộp vào cổng "Mở bán SaaS" | T1.21, TC.1–TC.12; sửa 9.3 | 9.1–9.3 |
| KPI, nghiệm thu, rủi ro | KPI đúng giờ (tham số), AC-34–AC-42, RK-25–RK-30, câu hỏi 45–56 | | 8, 10 |
| Nguồn | Phụ lục E thêm số liệu đã kiểm (Pages API, Reels, IG Content Publishing, khai báo AI, Messenger/IG messaging); Phụ lục F thêm 3 nguồn | Phụ lục E, F | 16–18 |

**Các chỗ của v2.3 bị sửa ở v2.4:** 1.3 phạm vi (đưa tạo ảnh/video AI cho organic và gợi ý trả lời comment/inbox vào phạm vi; thêm Group, Threads, TikTok, YouTube vào ngoài phạm vi); bảng vai trò (thêm Editor, mở rộng AM); ma trận R (thêm hành động content: gỡ bài R3, sửa bài đã đăng R3, bỏ khai báo AI R3 và không bao giờ tự động); kill switch thêm K6 và hành vi với bài đã hẹn trên Meta; Verifier FR-A.6 mở rộng sang claim nội dung; 3.14 vai trò Creative và Compliance phục vụ cả content; cổng "Mở bán SaaS" thêm App Review quyền Page/IG; `policy.never_auto` thêm `content_publish_unreviewed`, `post_delete`, `ai_disclosure_remove`.

### 0.8 Lịch sử thay đổi v2.5

Ngày 14/12/2026 anh chốt 4 câu của phần content (ghi ở 10.2.1, nhóm "Đã chốt (v2.5)"). Mọi chi tiết API dưới đây đã đối chiếu với tài liệu chính thức của Meta đọc ngày 14/12/2026 (Phụ lục E, mục "Đã kiểm thêm ở v2.5"); chỗ tài liệu khác với văn bản anh gửi được ghi ngay tại chỗ và tổng hợp ở cuối mục này. Ngưỡng mới đều là tham số MĐ đề xuất, cần duyệt, không phải quy định của Meta.

| Quyết định | Nội dung đưa vào spec | Mã | Mục |
|---|---|---|---|
| 1. Đăng nhập Instagram | **Instagram API with Unified Login** là đường chính cho IG (đăng bài, comment, nhắn tin, insights) và ad account; **cấu hình Facebook Login for Business riêng** cho FB Page (cùng app); bảng quyền theo 3 thiết lập; token Business Integration System User; App Review: Advanced Access từng quyền + Live mode, gộp cổng "Mở bán SaaS" | FR-1.12–FR-1.16, FR-18.2 (sửa), FR-18.29–FR-18.32, AUD-33 (sửa), TS.9 (sửa), TS.10 | 4.1, 4.18 |
| 2. Tự duyệt CA1 | Cho phép, **tắt mặc định, bật theo tenant**; chỉ tự duyệt khi đạt cả 5 điều kiện (PASS + template đã duyệt; không claim giá/lãi suất/khuyến mãi; không ảnh người thật/AI chân thực; không ngành nhạy cảm/SAC; Trust Score loại bài đạt ngưỡng sau shadow; không trùng ý bài gần đây); log mọi bài tự duyệt; nút gỡ nhanh | FR-17.37–FR-17.43, AC-43, cổng "Bật tự duyệt CA1" (sửa) | 4.17.5 |
| 3. Trả lời comment | 3 nhóm: (a) tự gửi bằng mẫu/câu đã duyệt, có giới hạn tần suất; (b) agent soạn nháp, người bấm gửi; (c) chỉ người xử lý, không soạn; **private reply luôn do người bấm**; nói rõ khi khách nói chuyện với bot; sửa lại số liệu cửa sổ nhắn tin cho nhất quán (private reply 7 ngày khác với 7 ngày của quảng cáo Click-to) | FR-18.25 (sửa), FR-18.26 (sửa), FR-18.33–FR-18.40, AC-44, AC-45 | 4.18.4 |
| 4. CA3 = Special Ad Categories | Housing, employment, financial products and services, issues/elections/politics → CA3 cho nội dung, creative, bài organic, campaign mới, đổi targeting/creative của campaign SAC; ngân sách ±10% theo ma trận R (`sac_budget_changes_require_ca3` = false); nối FR-10.12; luật phát hiện campaign SAC chưa khai hoặc khai sai | FR-10.12 (sửa), FR-10.18–FR-10.21, FR-17.44–FR-17.46, AUD-21 (sửa), AUD-35, AC-46, AC-47, T1.22 | 4.10.1, 4.17.5, 4.5.2 |

**Các chỗ của v2.4 bị sửa ở v2.5:** FR-1.1 (thêm Unified Login cho IG, Facebook Login for Business cho Page); FR-18.2 và AUD-33 (kiểu kết nối); bảng CA1–CA3 và JSON `content_approval` (CA1 có 5 điều kiện, CA3 thêm SAC); FR-17.30 (ảnh AI BĐS: nếu khách thuộc HOUSING thì là CA3, không chỉ ≥ CA2); FR-18.25–18.26 (cửa sổ 24 giờ chỉ áp cho tin nhắn, không áp cho trả lời comment công khai; tự gửi theo nhóm a); FR-10.12 (giá trị `FINANCIAL_PRODUCTS_SERVICES` thay `CREDIT`, `special_ad_category_country`, hạn chế targeting theo vùng); AUD-21; TS.9 (tên quyền theo Unified Login); cổng "Mở bán SaaS", "Bật tự duyệt CA1", "Bật tự gửi trả lời"; câu hỏi 29, 46, 47, 53, 54 (46 và 54 đã chốt); `policy.never_auto` thêm `private_reply_auto`, `sac_targeting_or_creative_change`.

**Chỗ tài liệu Meta khác hoặc chưa xác nhận so với văn bản anh gửi:**

1. Unified Login **không dùng quyền `instagram_business_*`**: dùng quyền Facebook Login for Business `instagram_*` (cùng họ quyền với Instagram API with Facebook Login). Bảng cặp quyền anh ghi là bảng so sánh Instagram Login và Facebook Login, không phải quyền của Unified Login.
2. Unified Login **cần business portfolio** (khách phải chọn business portfolio khi đăng nhập; app phải thuộc một business portfolio). Văn bản anh chỉ nói "không cần Page".
3. "Một luồng hỗ trợ cả ads": đúng cho **ad account** (cấu hình mặc định có ad account, khách bỏ qua được). **Không đúng cho FB Page trong cùng cấu hình tương thích Instagram Login**: tài liệu ghi cấu hình có nhãn "Instagram Login Compatible" chỉ xin tài khoản IG, hoặc IG + ad account. Đăng lên FB Page vẫn cần cấu hình Facebook Login for Business có Page (như anh ghi "vẫn cần luồng Facebook Login").
4. Quy tắc "một app chỉ dùng Facebook Login hoặc Instagram Login": Unified Login xây trên **Facebook Login for Business**, nên app của PTT thuộc nhánh Facebook Login và **không dùng được Instagram API with Instagram Login (Business Login for Instagram)** song song trên cùng app. Không mâu thuẫn với lựa chọn Unified Login.
5. Tên quyền đăng bài IG lệch giữa các trang chính thức: trang App Review ghi `instagram_content_publishing` / `instagram_business_content_publishing`; trang Permissions của Unified Login, trang Facebook Login for Business và trang Content Publishing ghi `instagram_content_publish` / `instagram_business_content_publish`. Phải đối chiếu tên trong App Dashboard trước khi khai báo.
6. Screencast **có trong tài liệu chính thức** (trang App Review yêu cầu screencast cho từng quyền), không chỉ là nguồn bên thứ ba. Business Verification: trang Instagram chính thức đã đọc không nhắc → **cần kiểm**.
7. "Chuyển từ Facebook Login sang Instagram Login có thể tự được Advanced Access" là quy tắc cho Instagram Login. Với Unified Login, tài liệu ghi: nếu app **đã có** Advanced Access cho các quyền này (ví dụ từ Instagram API with Facebook Login) thì không phải xin lại.
8. Token Business Integration System User thuộc business portfolio của khách, vẫn chạy khi người đăng nhập rời doanh nghiệp; **hạn token tuỳ cấu hình** (chọn khi tạo cấu hình), không mặc định "không hết hạn".
9. Special Ad Categories: tài liệu Marketing API ghi hạn chế targeting (tuổi 18–65+, mọi giới tính, bán kính tối thiểu, không loại trừ vị trí, không lookalike...) áp cho doanh nghiệp **ở Mỹ hoặc nhắm tới Mỹ, Canada, châu Âu**. Doanh nghiệp ngoài Mỹ nhắm ngoài các vùng đó **vẫn phải gửi trường** `special_ad_categories` nhưng **được chọn** khai SAC (opt-in) hoặc `NONE` (opt-out). Vì vậy câu "bắt buộc khai, tuổi phải 18–65+" chỉ đúng khi nhắm Mỹ/Canada/châu Âu; với campaign BĐS chỉ nhắm Việt Nam, Meta không bắt buộc theo trang này. Quyết định CA3 của anh là chính sách nội bộ nên vẫn áp dụng; cách khai khi chỉ nhắm Việt Nam là câu hỏi 57.
10. Định nghĩa chi tiết Housing (mua bán, cho thuê, vay thế chấp, bảo hiểm nhà) và Employment (tuyển dụng, thực tập, chứng chỉ nghề) không có trên trang Marketing API đã đọc (theo nguồn bên thứ ba và Help Center) → **cần kiểm**. "Financial bị chặn khi chọn sai": trang Meta ghi ad **có thể bị từ chối** nếu không chọn đúng danh mục (áp cho doanh nghiệp ở Mỹ hoặc nhắm Mỹ), và khai sai có thể bị **tạm dừng** ad.
11. Private reply: khớp văn bản anh (1 tin/comment trong 7 ngày; tin tiếp chỉ khi người dùng phản hồi, trong 24 giờ). Thêm: với IG Live chỉ gửi được trong lúc phát; trả lời công khai qua `/{ig-comment-id}/replies` chỉ cho comment cấp 1, không trả lời comment đã ẩn, không trả lời comment trên video live.
12. Yêu cầu nói rõ đang nói chuyện với bot: lấy từ nguồn bên thứ ba; quy định Việt Nam và nơi khác **cần kiểm** (luật sư).

### 0.9 Lịch sử thay đổi v2.6

Ngày 14/12/2026 anh chốt câu 57 và câu 47/58 (ghi ở 10.2.1, nhóm "Đã chốt (v2.6)"). Danh sách nước châu Âu lấy từ trang Meta Business Help Center "About ads for housing" (business.facebook.com/business/help/1198401317374558/), **tải được** ngày 14/12/2026. Các giá trị SLA và quy tắc duyệt là **đề xuất của anh, không phải quy định của Meta**, đều là tham số.

| Quyết định | Nội dung đưa vào spec | Mã | Mục |
|---|---|---|---|
| Câu 57 – khai SAC | Policy Engine quyết định theo quy tắc cứng: **bắt buộc HOUSING** khi campaign có bất kỳ quốc gia nào trong `sac.restricted_countries` (Mỹ, Canada, 49 mục châu Âu theo trang Meta) hoặc nhà quảng cáo ở Mỹ; **mặc định NONE** khi nhà quảng cáo ở Việt Nam và đối tượng chỉ ở Việt Nam, từng campaign được bật HOUSING (opt-in); khi có SAC luôn đặt `special_ad_category_country` tường minh; vẫn kiểm targeting cơ bản khi NONE; lưu lý do chọn category vào audit log; quy định đổi chỉ cập nhật danh sách | FR-10.12 (sửa), FR-10.18–FR-10.21 (sửa), FR-10.22, FR-10.23, AUD-21 (sửa), AUD-35 (sửa), AC-47 (sửa), AC-48, khối `sac` | 4.10.1, 4.5.2 |
| Câu 47/58 – duyệt CA3 | **Cần cả hai, lần lượt**: Approver nội bộ (chính sách Meta, category, claim có trong KB, targeting) rồi khách (giá, pháp lý dự án, tiến độ, ưu đãi); ngoại lệ uỷ quyền bằng văn bản cho template cố định chỉ dùng claim khách đã duyệt; SLA giờ làm việc Approver 4 giờ, khách 24 giờ, tổng ≤ 48 giờ; nhắc 50% và 80%; quá hạn Approver chuyển Approver dự phòng; quá hạn tổng → EXPIRED, không bao giờ tự duyệt, phải dời lịch và gửi lại; lịch bài CA3 phải cách lúc gửi duyệt ≥ 48 giờ làm việc | FR-17.44–FR-17.46 (sửa), FR-17.47–FR-17.51, bảng trạng thái duyệt CA3, AC-49–AC-51, `client_delegations`, `business_calendars`, khối `content_approval` | 4.17.5, 5 |

**Các chỗ của v2.5 bị sửa ở v2.6:** bảng CA1–CA3 (CA3: Approver **rồi** khách); FR-10.12, FR-10.18–10.21; AUD-21, AUD-35; FR-17.44–17.46; AC-47; JSON `sac` (bỏ `declare_policy`, thêm `restricted_countries`) và `content_approval` (bỏ `ca3_sla_hours`, `ca3_approver_mode = first_decision_wins`, thêm khối `ca3`); T1.22; câu 47, 57, 58 đã chốt.

**Đối chiếu với văn bản anh gửi:**

1. Danh sách châu Âu trên trang Meta có **49 mục**, gồm cả vùng lãnh thổ: Azores, Canary Islands, Madeira (thuộc Bồ Đào Nha/Tây Ban Nha), Guernsey, Jersey, Isle of Man, các vùng hải ngoại của Pháp (French Guiana, Guadeloupe, Martinique, Mayotte, Réunion, Saint-Martin), căn cứ chủ quyền của Anh ở Síp. Spec ghi đúng danh sách này, không thêm nước. Mã ISO trong cấu hình do spec gán để máy đọc, **cần kiểm khớp mã vị trí của Meta** (đặc biệt căn cứ Akrotiri và Dhekelia không có mã ISO riêng).
2. Hạn chế khi khai HOUSING (không chọn tuổi ngoài 18–65+, không chọn giới tính, không lookalike, không saved audience, không loại trừ vị trí): **đã kiểm** trên trang Special Ad Categories của Marketing API (v2.5), không chỉ theo nguồn bên thứ ba. Trang này cũng ghi doanh nghiệp opt-in thì chịu các hạn chế đó.
3. Trang Help Center ghi nếu thuộc diện mà không chọn danh mục thì ad **có thể bị từ chối**.
4. Định nghĩa "ad for housing" nay đã kiểm (bán, cho thuê, nhà tạm; bảo hiểm nhà/thuê nhà/thế chấp; vay thế chấp; định giá; dịch vụ môi giới và tìm nhà; dịch vụ tổng hợp; không gồm khách sạn, resort, mẹo mua nhà, giáo dục về luật nhà ở công bằng).
5. `special_ad_category_country`: tài liệu chỉ yêu cầu khi có SAC (với HEC mặc định theo quốc gia thuế nếu không đặt). Spec: khi có SAC **luôn** đặt tường minh bằng danh sách quốc gia nhắm của campaign; khi NONE không gửi trường này nhưng vẫn lưu quốc gia nhắm và quốc gia nhà quảng cáo vào audit log.
6. Luật chống phân biệt đối xử áp dụng cả khi NONE: trang Help Center nêu chính sách quảng cáo **Discriminatory Practices**; chi tiết targeting bị cấm khi NONE **cần kiểm** (nguồn bên thứ ba).
7. Cách xác định "nhà quảng cáo ở Mỹ" qua API (trường quốc gia doanh nghiệp/thuế của ad account): **cần kiểm**; chưa đọc được thì Admin tenant khai và hệ thống coi là chưa biết (không tự chọn NONE).

**Danh sách châu Âu theo trang Meta (14/12/2026):**

| # | Tên trên trang Meta | Mã trong cấu hình |
|---|---|---|
| 1 | Andorra | AD |
| 2 | Austria | AT |
| 3 | Azores | PT (vùng) |
| 4 | Belgium | BE |
| 5 | Bulgaria | BG |
| 6 | Canary Islands | ES (vùng) |
| 7 | All Channel Islands (Guernsey) | GG |
| 8 | All Channel Islands (Jersey) | JE |
| 9 | Croatia | HR |
| 10 | Cyprus | CY |
| 11 | Czechia | CZ |
| 12 | Denmark | DK |
| 13 | Estonia | EE |
| 14 | Finland | FI |
| 15 | France | FR |
| 16 | French Guiana | GF |
| 17 | Germany | DE |
| 18 | Greece | GR |
| 19 | Guadeloupe | GP |
| 20 | Hungary | HU |
| 21 | Iceland | IS |
| 22 | Ireland | IE |
| 23 | Isle of Man | IM |
| 24 | Italy | IT |
| 25 | Latvia | LV |
| 26 | Liechtenstein | LI |
| 27 | Lithuania | LT |
| 28 | Luxembourg | LU |
| 29 | Madeira | PT (vùng) |
| 30 | Malta | MT |
| 31 | Martinique | MQ |
| 32 | Mayotte | YT |
| 33 | Monaco | MC |
| 34 | Netherlands | NL |
| 35 | Norway | NO |
| 36 | Poland | PL |
| 37 | Portugal | PT |
| 38 | Réunion | RE |
| 39 | Romania | RO |
| 40 | Saint-Martin | MF |
| 41 | San Marino | SM |
| 42 | Slovakia | SK |
| 43 | Slovenia | SI |
| 44 | Spain | ES |
| 45 | Sweden | SE |
| 46 | Switzerland | CH |
| 47 | United Kingdom | GB |
| 48 | UK sovereign bases in Cyprus (Akrotiri and Dhekeli) | không có mã ISO riêng, cần kiểm khoá vị trí Meta |
| 49 | Vatican City | VA |

---

## 1. Tổng quan

### 1.1 Mục tiêu

Xây một AI Agent chạy trong RNOSAI, **bán dưới dạng SaaS** cho agency và doanh nghiệp (mỗi bên là một tenant), giúp họ quản lý quảng cáo Meta (Facebook, Instagram) cho nhiều khách hàng. PTT vừa vận hành nền tảng vừa là tenant đầu tiên:

- **Tự động làm việc** liên tục: theo dõi, phát hiện vấn đề, đề xuất và (khi được phép) tự áp dụng thay đổi trong ngưỡng an toàn.
- **Audit chiến dịch thông minh**: soát cấu trúc tài khoản, đo lường, creative, tần suất, chính sách; chấm điểm sức khoẻ và chỉ ra việc cần làm theo thứ tự ưu tiên.
- **Quản lý rủi ro chặt**: không có lệnh ghi nào lên Meta mà không qua ChangeRequest, Policy và audit; có kill switch, circuit breaker và cơ chế hoàn tác.
- **Tối ưu theo kết quả thật** từ CRM (lead đạt chất lượng, doanh thu), không chỉ theo CPL trên nền tảng.
- **SaaS multi-tenant**: khách tự đăng ký, tự kết nối Business/ad account, dữ liệu cách ly giữa các tenant, có gói dịch vụ và billing; client portal là nơi khách dùng hằng ngày.

### 1.2 Vấn đề cần giải

| # | Vấn đề | Hướng giải trong v2 |
|---|---|---|
| P1 | Media buyer mất nhiều giờ mỗi ngày để kéo báo cáo, soi chỉ số, chỉnh ngân sách thủ công | Báo cáo tự động (M3), cảnh báo (M4), đề xuất (M6), tự áp dụng thay đổi nhỏ (M7) |
| P2 | Phát hiện chậm chi tiêu bất thường, creative mệt, ad bị từ chối | Đường đồng bộ nóng (M2), playbook phản ứng (M7) |
| P3 | Tài khoản quảng cáo của khách thiếu chuẩn (đo lường, cấu trúc, đặt tên), khó soát đều | Audit định kỳ và khi onboarding (M5) |
| P4 | Dữ liệu ads tách rời lead và doanh thu trong CRM; ROAS gần như chưa có dữ liệu thật (`conversion_value` đang ghi 0) | Tích hợp CRM (M11) |
| P5 | Tự động hoá ghi lên Meta có rủi ro chi tiêu sai | Quản lý rủi ro (M9), ChangeRequest/Policy (M8) |

### 1.3 Phạm vi

**Trong phạm vi:**

- Meta Marketing API (Direct API) qua `MetaGateway`; Meta Ads MCP là nguồn thứ hai, đánh giá ở pha sau.
- Đồng bộ cấu trúc và insights, báo cáo, cảnh báo, audit tài khoản, đề xuất tối ưu, agent tự chủ theo cấp, thực thi có duyệt, rollback, quản lý rủi ro.
- Tạo campaign/ad set/ad nháp (luôn `PAUSED`), A/B test, custom/lookalike audience.
- Tích hợp dữ liệu lead, chất lượng lead và doanh thu từ CRM RNOSAI; gửi sự kiện chuyển đổi về Meta qua Conversions API (đã có một phần).
- Thông báo **trong CRM (in-app trên ops-web và portal) và Zalo** là kênh chính; Slack và email là kênh tuỳ chọn.
- **Multi-tenant**: cách ly tenant, khách tự onboarding qua Facebook Login for Business, phân quyền theo tenant, App Review và Full access trước khi mở bán, gói dịch vụ và billing (M14).
- **(v2.4) Content Agent** cho Facebook Page và Instagram Business/Creator (M17, M18): lịch, sinh nội dung và ảnh/video, Brand Kit/KB, kiểm tuân thủ, duyệt CA1–CA3, đăng bài, đo organic, boost qua CR; gợi ý trả lời comment/inbox là tuỳ chọn.
- **Client portal là tính năng chính** (portal-web): dashboard, báo cáo, cảnh báo in-app, điểm sức khoẻ, nhật ký việc agent đã làm, duyệt ngân sách phía khách (tuỳ chọn theo gói).

**Ngoài phạm vi v2:**

- Google Ads, TikTok Ads (kiến trúc gateway vẫn mở để thêm sau). Zalo Ads đã có module riêng trong RNOSAI (`ptt_zalo`), không thuộc spec này.
- Nạp tiền và thanh toán với Meta. (v2.4: tạo ảnh/video bằng AI không còn nằm ngoài phạm vi; nay thuộc M17 cho nội dung organic, asset có thể dùng cho boost qua CR.)
- Agent **tự** trả lời Messenger, Instagram DM, comment mà không có người duyệt (v2.4 chỉ có gợi ý trả lời và tự gửi có allowlist, FR-18.22–18.28; v2.5: chỉ nhóm câu đơn giản (a) được tự gửi bằng mẫu đã duyệt, private reply luôn do người bấm, FR-18.33–18.40); WhatsApp; đăng vào Facebook Group (API đã ngừng); Threads, TikTok, YouTube.
- Dùng n8n làm lõi. n8n **không được nằm trong đường mà khách nhìn thấy** (giao diện, onboarding, cảnh báo tới khách, báo cáo tới khách). Nếu dùng thì chỉ cho việc nội bộ của PTT, không giữ token Meta và không gọi endpoint ghi của Meta.

### 1.4 Người dùng và vai trò

Vai trò dưới đây ánh xạ vào hệ RBAC theo caps đã có (`meta-intelligence/meta-rbac.util.ts`, `staff-permissions`, `staff-permission-sets`) và phân quyền theo khách (`staff-client-scope`), mở rộng thêm **phạm vi tenant**.

**Quyết định D6:** Admin và Approver **không gán cứng người**. Đây là các vai trò mẫu (role template) cấu hình được trong RBAC; mỗi tenant tự gán người dùng của mình vào vai trò, tự thêm vai trò riêng nếu gói cho phép. Ràng buộc bắt buộc: một tenant phải có ít nhất 1 Admin tenant và 1 Approver trước khi bật ghi (GĐ3, L2); R4 cần 2 người khác nhau; người tạo CR không tự duyệt CR của mình.

| Vai trò | Phạm vi | Nhu cầu chính | Quyền chính (caps, đề xuất) |
|---|---|---|---|
| Quản trị nền tảng (PTT) | Toàn nền tảng | Vận hành SaaS, gói, kill switch nền tảng, hỗ trợ tenant (truy cập dữ liệu tenant chỉ qua break-glass có audit) | `platform:admin`, `meta_killswitch:platform` |
| Admin tenant (vai trò mẫu) | Một tenant | Kết nối Business/ad account, mời người dùng, gán vai trò, cấu hình policy, mức tự chủ, kill switch của tenant, gói dịch vụ | `meta_agent:configure`, `meta_policy:edit`, `meta_killswitch:tenant`, `tenant_users:manage` |
| Approver (vai trò mẫu) | Một tenant | Duyệt thay đổi rủi ro cao (R3, R4), trần ngân sách; (v2.4) duyệt nội dung CA3, gỡ bài (R3), duyệt nguồn KB | `meta_campaign_write:approve_high`, `content:approve_ca3`, `content:takedown`, `kb_source:approve` |
| Media buyer (vai trò mẫu) | Một tenant | Xem báo cáo, nhận đề xuất, duyệt R2, thao tác tay, khoá đối tượng khỏi agent | `meta_campaign_write:approve`, `meta_object:pin` |
| Account manager (AM) (vai trò mẫu) | Một tenant | Báo cáo cho khách, theo dõi KPI, hỏi đáp; (v2.4) duyệt nội dung CA2 cùng Editor | `meta_intelligence:view`, `meta_report:send`, `content:approve_ca2_am` |
| Editor (vai trò mẫu, v2.4) | Một tenant (có thể giới hạn theo khách) | Soạn/sửa nội dung, duyệt CA1, duyệt CA2 cùng AM, quản lý lịch, Brand Kit, KB (đề xuất nguồn) | `content:edit`, `content:approve_ca1`, `content:approve_ca2_editor`, `content_calendar:manage`, `brand_kit:edit` |
| Khách hàng (client) – người xem | Một client của tenant | Portal: dashboard, báo cáo, cảnh báo in-app | Phạm vi theo `tenant_id` + `client_id`, chỉ đọc |
| Khách hàng (client) – người duyệt | Một client của tenant | Portal: duyệt ngân sách/trần (nếu gói và hợp đồng bật); (v2.4) duyệt nội dung CA3 và nguồn KB của chính khách | Như trên + `client_budget:approve`, `content:approve_ca3`, `kb_source:approve` |
| Agent (tài khoản hệ thống) | Một tenant | Chạy vòng lặp tự chủ, tạo ChangeRequest | Tài khoản dịch vụ riêng, không có quyền duyệt R3/R4, không giữ token |
| Kỹ thuật/vận hành (PTT) | Toàn nền tảng | Giám sát hệ thống, xử lý sự cố | Quyền vận hành, break-glass (`staff-break-glass`) |

Tên caps mới ở cột cuối là đề xuất. Với tenant PTT, anh tự gán người vào Admin và Approver khi triển khai.

### 1.5 Thuật ngữ

| Thuật ngữ | Giải thích |
|---|---|
| Ad account | Tài khoản quảng cáo Meta, có múi giờ và tiền tệ riêng |
| Client / khách | Khách hàng của một tenant (`clients`, `client_id`). Một tenant có nhiều client, một client có nhiều ad account |
| Tenant | Một khách mua gói SaaS (agency hoặc doanh nghiệp), có dữ liệu, người dùng, policy, gói riêng và cách ly với tenant khác (`tenant_id`). PTT là tenant đầu tiên |
| ChangeRequest (CR) | Bản ghi yêu cầu thay đổi trên Meta. Mọi lệnh ghi phải có CR. Hiện là bảng `campaign_write_requests` |
| Policy | Bộ luật cấu hình (JSON có phiên bản) quyết định CR được phép hay không, rủi ro mức nào, ai duyệt |
| R0–R4 | Mức rủi ro của thao tác (mục 4.9) |
| L0–L3 | Mức tự chủ của agent (mục 4.7) |
| Playbook | Kịch bản tự động có điều kiện kích hoạt, chẩn đoán, hành động và luật an toàn riêng |
| Đường nóng / đường lạnh | Đồng bộ dày cho chỉ số cần phản ứng nhanh / đồng bộ thưa cho báo cáo, breakdown |
| Cửa sổ hoàn tác | Khoảng thời gian sau khi agent tự áp dụng mà người có thể hoàn tác 1 chạm |
| Cửa sổ trì hoãn | Khoảng thời gian trước khi thực thi mà người có thể huỷ thay đổi agent định làm |
| Circuit breaker | Cơ chế tự ngắt lệnh ghi khi lỗi hoặc dữ liệu bất thường vượt ngưỡng |
| Kill switch | Công tắc dừng lệnh ghi do người bật, theo nhiều cấp (K0 nền tảng … K5 đối tượng) |
| In-app | Thông báo hiển thị trong CRM (ops-web cho nhân viên tenant, portal cho khách) |
| Facebook Login for Business | Luồng đăng nhập của Meta để doanh nghiệp cấp quyền Business/ad account cho app |
| CPL | Chi phí trên mỗi lead |
| CPA | Chi phí trên mỗi chuyển đổi (sự kiện cấu hình theo khách) |
| CPQL | Chi phí trên mỗi lead đạt chất lượng = chi tiêu / số lead có điểm CRM ≥ 80 (quyết định D4; cần anh xác nhận "≥ 80" hay "đúng bằng 80") |
| ROAS | Doanh thu / chi tiêu. Phân biệt ROAS nền tảng (Meta báo) và ROAS thật (doanh thu deal CRM ghi ở `conversion_value`, quyết định D5) |
| Creative fatigue | Creative "mệt": tần suất cao, CTR giảm, chi phí tăng theo thời gian |
| Learning phase | Giai đoạn học của ad set trên Meta; thay đổi lớn có thể làm ad set học lại (cách Meta xác định cần kiểm) |
| CAPI | Meta Conversions API |
| PII | Dữ liệu cá nhân (tên, số điện thoại, email...) |

---

## 2. Hiện trạng RNOSAI

### 2.1 Stack

- **Python:** Flask legacy (`crm_*.py`), các package `ptt_meta`, `ptt_zalo`, `ptt_jobs` (hàng đợi trong Postgres), `ptt_worker`, `ptt_temporal`, `ptt_agency`, `ptt_channel`, `ptt_email`.
- **NestJS:** `services/ptt-crm-api` (khoảng 130 module).
- **Next.js:** `services/ops-web` (nhân viên), `services/portal-web` (khách).
- **Dữ liệu:** PostgreSQL, SQL thô (psycopg / `pg`), không thấy ORM. Có ClickHouse export tuỳ chọn.
- **Lịch chạy:** systemd timer (`ptt-meta-insights.timer` 02:00 hằng ngày, `ptt-meta-token-refresh.timer` 06:00, `ptt-fb-sync.timer` 5 phút, `ptt-lead-created-capi.timer` 5 phút, `ptt-owner-weekly-alert.timer` Thứ Hai 08:00), worker `ptt_worker`, Temporal.
- **Kiểm thử:** nhiều `*.spec.ts`, `tests/*.py` (có `test_meta_anomaly.py`, `test_meta_budget_recommend.py`, `test_meta_campaign_write_pilot.py`, `test_meta_alerts.py`), e2e Playwright `ops-web/e2e/meta-*.spec.ts`, GitHub workflows. Chưa chạy thử.

### 2.2 Bảng tính năng đã có

| Nhóm | Tính năng | Mức | Module / file chính | Dùng trong v2 |
|---|---|---|---|---|
| Nền tảng | Hàng đợi job, worker, lịch | Có | `ptt_jobs/store.py`, `ptt_worker/__main__.py` (`meta_insights_sync`, `meta_alerts_eval`, `meta_report_schedules`), systemd timer | [ĐÃ CÓ] dùng lại |
| Nền tảng | Temporal | Có | `ptt_temporal/worker.py`, `workflows/campaign_write_approval.py` | [NÂNG CẤP] thành workflow ChangeRequest tổng quát |
| Nền tảng | RBAC theo caps | Có | `meta-intelligence/meta-rbac.util.ts` (`meta_campaign_write` view/approve), guard từng module Meta, `staff-permissions`, `staff-break-glass` | [NÂNG CẤP] thêm caps cho agent/policy/kill switch |
| Nền tảng | Phân quyền theo khách | Có | `staff-client-scope/staff-client-scope.service.ts`, `client_id` ở các bảng, `portal-web` | [ĐÃ CÓ] |
| Nền tảng | Audit log | Một phần | `admin-audit/` (`admin_audit_log`), `ai-intelligence/ai-audit.service.ts`; CR lưu `submitted_by/approved_by/old_value/new_value` | [NÂNG CẤP] thêm audit append-only có băm chuỗi |
| Kết nối Meta | Token mã hoá, refresh, cảnh báo hết hạn | Có | `ptt_meta/token_vault.py`, `token_crypto.py` (AES-GCM), `graph_tokens.py`, `token_refresh.py`, bảng `client_channel_accounts` | [NÂNG CẤP] xoay vòng khoá, log truy cập token |
| Kết nối Meta | Phiên bản Graph API | Cứng `v19.0` | `ptt_meta/graph_insights.py:13`, `campaign_write.py:15` | [NÂNG CẤP] đưa về cấu hình, nâng phiên bản |
| Đồng bộ | Insights campaign/adset (breakdown) | Có | `ptt_meta/graph_insights.py`, `insights_sync.py`, `insights_breakdown.py`, bảng `daily_performance` (có `insight_level`, `external_adset_id`) | [NÂNG CẤP] thêm cấp ad, đường nóng |
| Đồng bộ | Sync theo giờ | Một phần | Cờ `PTT_META_INSIGHTS_HOURLY` + allowlist khách, mặc định tắt | [NÂNG CẤP] đường nóng 10–15 phút |
| Đồng bộ | Tiền tệ | Cứng `"VND"` | `insights_sync.py` ghi `currency: "VND"` | [NÂNG CẤP] lấy theo ad account |
| Đồng bộ | Lưu bản sao / archive | Có | `insights_archive.py`, `warehouse_export.py` (ClickHouse) | [ĐÃ CÓ] |
| Báo cáo | Báo cáo định kỳ ngày/tuần/tháng PDF/CSV qua email | Có | `ptt_meta/report_schedule.py`, bảng `meta_report_schedules`, `meta_report_schedule_runs`; `owner-weekly/`; `intelligence_snapshot.py` | [NÂNG CẤP] thêm kênh in-app + Zalo (email, Slack tuỳ chọn), chỉ số CPA/CPQL/ROAS thật |
| Cảnh báo | Chi tiêu tăng đột biến (median 7 ngày) | Có | `ptt_meta/anomaly.py` (`PTT_META_ANOMALY_SPIKE_PCT`), `anomaly_stat.py` (z-score) | [ĐÃ CÓ] tham số hoá theo khách |
| Cảnh báo | CPL tăng, ROAS thấp, chi tiêu chưa map campaign | Có | `anomaly.py` (`cpl_spike`, `roas_low`), `alerts.py` (`cpl_high`, unmapped spend) | [NÂNG CẤP] thêm CPA, CPQL |
| Cảnh báo | Lưu cảnh báo, hộp thư, xác nhận | Có | Bảng `meta_alerts` (có `dedupe_key`, `notified_at`), `meta-alerts.service.ts` | [NÂNG CẤP] |
| Cảnh báo | Đẩy cảnh báo Meta ra in-app/Zalo | **Chưa có** | `alerts.py::_insert_alert` chỉ INSERT; `notified_at` chưa được dùng | [MỚI] nối vào outbox → in-app + Zalo |
| Cảnh báo | Webhook vận hành (tài khoản bị khoá, ad bị từ chối) | Có, chưa đẩy ra ngoài | `ptt_meta/ops_webhooks.py`, cờ `PTT_META_OPS_WEBHOOKS` | [NÂNG CẤP] |
| Thông báo | Hộp thư in-app (PG) cho nhân viên | Có | `notify_agency_ops` ghi bảng `notification_inbox` (`ptt_agency/notifications.py`); NestJS có bảng `staff_notifications` (`staff-notifications/`) | [NÂNG CẤP] kênh chính cho ops-web; chọn một bảng chuẩn |
| Thông báo | In-app trên portal khách | Chưa thấy | — | [MỚI] kênh chính cho khách |
| Thông báo | Slack, email | Có | `_send_slack`, `ptt_email/` | [ĐÃ CÓ] chuyển thành kênh tuỳ chọn |
| Thông báo | Zalo (gửi tin) | Một phần | Chỉ có POST JSON `{"text": ...}` tới `PTT_SLA_ZALO_WEBHOOK_URL` cho SLA lead (`notifications.py`); bên nhận webhook là gì: cần kiểm. **`ptt_zalo/` là module Zalo Ads** (ads API, insights, alerts Zalo Ads); `ptt_zalo/slack_notify.py` gửi Slack, không gửi Zalo | [NÂNG CẤP] xây `ZaloNotifier` (mục 3.10) |
| Nền tảng | Multi-tenant (`tenant_id`) | Chưa thấy | Không có `tenant_id`/`org_id` trong các file đã đọc; phân quyền hiện theo `client_id` của một agency | [MỚI] |
| AI | Khung LLM, orchestrator, tool registry | Có (orchestrator, tools API mặc định tắt) | `ai-intelligence/ai-llm.client.ts`, `ai-intelligence.config.ts` (mặc định `openai` / `gpt-4o-mini`, đổi được), `orchestrator/`, `ai-tools/tool.registry.ts`, `ai_tool_call_log`, `ai_orchestrations` | [NÂNG CẤP] thêm agent Meta |
| AI | Trần chi phí LLM theo global/khách/dự án | Có | `automation-engine/budget-guard.util.ts` | [ĐÃ CÓ] dùng cho agent Meta |
| AI | Digest bất thường chỉ đọc, dự báo | Có | `anomaly-digest.service.ts`, `cpl-anomaly.service.ts`, `ptt_meta/forecast.py` | [ĐÃ CÓ] |
| Đề xuất | Tăng/giảm ngân sách mức campaign | Có | `ptt_meta/budget_recommend.py` (sinh sẵn `write_request`), `budget-recommend.service.ts`; target CPL ở `hub_campaign_map.target_cpl_vnd` | [NÂNG CẤP] mở rộng ad set, phân bổ tổng |
| Đề xuất | Tạm dừng ad set kém, creative fatigue | Chưa có | `frequency` đã lưu trong `daily_performance` | [MỚI] |
| Đề xuất | Lưu phản hồi chấp nhận/từ chối | Một phần | `ai-recommendations.repository.ts`, `ai_score_feedback` | [NÂNG CẤP] KPI tỷ lệ chấp nhận cho Meta |
| Thực thi | Luồng duyệt Temporal | Có | `campaign_write_approval.py` (chờ duyệt tối đa 3 ngày, signal `approve_write/reject_write`), `campaign-writes.service.ts` | [NÂNG CẤP] |
| Thực thi | Ghi thật lên Meta | Chỉ `daily_budget` | `ptt_temporal/activities/campaign_write.py`, `ptt_meta/campaign_write.py`; các `change_type` khác (`status`, `name`, `create_*`, `update_ad_*`) trả `unsupported_change_type` | [NÂNG CẤP] |
| Thực thi | Cổng an toàn stub/pilot | Có | `PTT_META_CAMPAIGN_WRITE_STUB`, `PTT_META_CAMPAIGN_WRITE_PILOT` + danh sách client/campaign pilot | [ĐÃ CÓ] giữ làm lớp chặn |
| Thực thi | Khung tạo campaign, sửa ad, registry creative | Khung, chưa gọi Graph | `ptt_meta/ads_ops.py`, `ads_edit.py`, `creative_upload.py` (stub), `creative_registry.py`, bảng `meta_ad_creative_links` | [NÂNG CẤP] |
| Thực thi | Rollback, idempotency, khoá 30 giây, kill switch cho lệnh đã duyệt, policy R0–R4 | Chưa có | `policy/policy.engine.ts` là policy presales/RBAC, không phải rủi ro quảng cáo | [MỚI] |
| Thực thi | A/B test, custom/lookalike audience | Chưa có | — | [MỚI] |
| Đo lường | Pixel, CAPI, sức khoẻ tracking | Có | `meta_pixels.py`, bảng `meta_pixels`, `capi_dispatch.py`, `conversion_rules.py` (bảng `meta_conversion_rules`), `tracking_health.py`, timer `ptt-lead-created-capi` | [ĐÃ CÓ] dùng cho audit |
| Tuân thủ | Xuất hồ sơ tuân thủ (đã che token/PII) | Có | `meta-compliance/`, cờ `PTT_META_COMPLIANCE_EXPORT_ENABLED` | [ĐÃ CÓ] |
| CRM | Lead Ads webhook (HMAC), chống trùng | Có | `webhooks/webhooks.controller.ts`, `meta-webhook.parser.ts`, `crm_facebook_leads.py` (lấy `ad_id, adset_id, campaign_id, form_id`), `webhook-lead.mapper.ts` | [ĐÃ CÓ] |
| CRM | Đếm lead CRM theo campaign/ngày, map campaign ↔ khách | Có | `insights_sync.py` (`leads_crm`), `hub_campaign_map` | [ĐÃ CÓ] |
| CRM | Ghép lead tới ad set/ad, UTM đủ trường | Một phần | Chỉ `utm_campaign`; mô hình `last_touch_crm` (`meta-attribution.util.ts`) | [NÂNG CẤP] |
| CRM | Chấm điểm lead | Có | `crm_lead_scoring.py`, `lead-score.engine.ts` | [NÂNG CẤP] nối vào tối ưu |
| CRM | Doanh thu theo campaign / ROAS thật | Rất yếu | `roas.py` có công thức nhưng `insights_sync.py` ghi `conversion_value = 0`, `conversions = 0` | [NÂNG CẤP] |
| CRM | CPQL | Chưa có | — | [MỚI] |
| CRM | Deal, hợp đồng, hoá đơn | Có | `sales/`, `revops/`, `finance/`, `invoices/`, `am/am-contracts.service.ts` | [ĐÃ CÓ] nguồn doanh thu |
| Khác | n8n | Không thấy | Tự động hoá nội bộ dùng `automation-engine` | Không dùng cho lõi |

### 2.3 Những điểm hiện trạng ảnh hưởng thiết kế

1. Bảng CR hiện có (`campaign_write_requests`) đã có `old_value/new_value`, `temporal_workflow_id`, trạng thái `pending_approval/approved/rejected/executed/execution_failed/withdrawn`. v2 **mở rộng bảng này** thay vì tạo song song (mục 5).
2. `daily_performance` có khoá duy nhất theo `(client_id, channel, external_campaign_id, external_adset_id, insight_level, performance_date)`, **chưa có cột ad id**. Muốn lưu cấp ad cần thêm cột và sửa khoá.
3. `meta_alerts.notified_at` đã có nhưng chưa ai ghi: điểm nối tự nhiên cho việc đẩy cảnh báo.
4. Tiền tệ cứng VND và Graph `v19.0`: phải sửa trước khi tự động hoá ghi.
5. Orchestrator và tools API của AI đang mặc định tắt; khung trần chi phí LLM đã có.
6. **Chưa có khái niệm tenant.** Hệ thống hiện là CRM của một agency, phân quyền theo `client_id`. Bán SaaS (D1) cần thêm tầng tenant phía trên `clients` cho mọi bảng và API của agent (mục 3.13).
7. **Chấm điểm lead đã có** (`crm_lead_scoring.py`, điểm 0–100, luật phẳng hoặc rubric; cột `crm_leads.lead_score`, `lead_level`), còn có engine AI `lead-score.engine.ts` (cờ `PTT_AI_SCORE_V2`). Cần chốt một điểm "chuẩn" để tính CPQL (mục 4.11.1).
8. **Deal hiện thấy ở `crm_cases`** (SQLite legacy: `pipeline_stage` với `chot` = Chốt, `mat` = Mất; `deal_value_vnd`; `stage_entered_at`), lead nối sang qua `crm_leads.converted_case_id`. Module NestJS `sales/`, `revops/`, `deal-room/` có tồn tại nhưng chưa đọc: cần kiểm bảng deal chuẩn trên Postgres trước khi làm D5 (mục 4.11.2).

---

## 3. Kiến trúc trên RNOSAI

### 3.1 Nguyên tắc

1. **Một lõi, một DB:** agent là một nhóm module trong RNOSAI, dùng chung Postgres, xác thực, RBAC, phân quyền theo khách, Temporal và hàng đợi `ptt_jobs`. Ranh giới module rõ ràng (gateway, policy, CR, agent) để tách thành service khi quy mô SaaS cần.
2. **LLM không bao giờ ghi trực tiếp.** LLM chỉ đọc qua tool READ và trả về đề xuất có cấu trúc. Code tất định chuyển đề xuất thành ChangeRequest; Policy quyết định; Temporal thực thi.
3. **Mọi lệnh ghi đi một đường duy nhất:** ChangeRequest → Policy & Risk Engine → (duyệt hoặc tự duyệt theo mức tự chủ) → Temporal → MetaGateway → xác minh → audit.
4. **Số liệu do code tính.** LLM chỉ diễn giải và viết lời; mọi con số trong đề xuất, báo cáo đều lấy từ truy vấn có dẫn chứng.
5. **An toàn mặc định:** đối tượng tạo mới luôn `PAUSED`; mặc định mức tự chủ L0/L1; hệ thống vẫn chạy (bằng luật và mẫu câu) khi LLM lỗi hoặc hết ngân sách.
6. **Multi-tenant từ đầu:** mọi bảng, truy vấn, job, cache, khoá, log, file của agent đều mang `tenant_id`; không có đường truy cập dữ liệu nào bỏ qua phạm vi tenant (mục 3.13).
7. **Đường khách nhìn thấy không đi qua n8n:** onboarding, portal, cảnh báo và báo cáo tới khách đều do RNOSAI xử lý.
8. **Thời gian và tiền theo ad account:** mọi tính toán theo ngày, giờ cấm, trần ngân sách đều dùng múi giờ và tiền tệ của ad account; hiển thị cho người dùng theo giờ Việt Nam (UTC+7) kèm nhãn.

### 3.2 Các lớp

| Lớp | Thành phần | Hiện trạng |
|---|---|---|
| Giao diện | ops-web đa tenant (dashboard, hộp duyệt, cấu hình agent, audit, kill switch, chat, in-app), portal-web (khách, tính năng chính, in-app), Zalo; Slack/email tuỳ chọn | [NÂNG CẤP] |
| Tenant & Billing | Đăng ký tenant, onboarding Facebook Login for Business, người dùng/vai trò theo tenant, gói, đo lượng dùng, hoá đơn | [MỚI] |
| API | NestJS `ptt-crm-api`: `meta-intelligence`, `meta-alerts`, `campaign-writes`, `meta-ads-ops`, module mới `meta-agent`, `meta-policy`, `meta-audit` | [NÂNG CẤP] |
| Agent Orchestrator | Bộ lập lịch vòng lặp, chẩn đoán, playbook engine, recommendation engine, bộ nhớ ngữ cảnh theo khách | [MỚI] dựa trên `ai-intelligence/orchestrator` |
| Policy & Risk Engine | Chấm rủi ro R0–R4, kiểm trần, tốc độ, giờ cấm, quota, xung đột, kill switch, circuit breaker | [MỚI] |
| ChangeRequest / Temporal | State machine CR, duyệt nhiều cấp, trì hoãn, thực thi, xác minh, theo dõi, rollback | [NÂNG CẤP] từ `campaign_write_approval` |
| MetaGateway | Một giao diện cho Direct API (nay) và Ads MCP (sau): đọc, ghi, quota, retry, chuẩn hoá lỗi | [NÂNG CẤP] từ `graph_insights.py`, `campaign_write.py` |
| Sync | Đường nóng, đường lạnh, cấu trúc, snapshot | [NÂNG CẤP] |
| LLMGateway | Gọi LLM qua `ai-llm.client.ts`, che PII, kiểm schema đầu ra, trần chi phí, log | [NÂNG CẤP] |
| Notification | Outbox → in-app (ops-web, portal) + Zalo; Slack/email tuỳ chọn; gom nhóm, leo thang | [NÂNG CẤP] từ `notify_agency_ops` |
| Audit | Audit nghiệp vụ append-only băm chuỗi + log kỹ thuật có `request_id` | [MỚI] + [ĐÃ CÓ] `admin_audit_log` |
| Dữ liệu | Postgres (nghiệp vụ + insights), ClickHouse tuỳ chọn (lịch sử dài) | [ĐÃ CÓ] |

### 3.3 Sơ đồ tổng thể

```mermaid
flowchart TB
  subgraph PRES[Giao diện và kênh]
    UI[ops-web: dashboard, duyệt,<br/>cấu hình agent, chat]
    PORTAL[portal-web: khách chỉ đọc]
    CH[In-app ops-web/portal + Zalo<br/>Slack/Email tuỳ chọn]
  end
  subgraph CORE[RNOSAI - lõi agent]
    ORC[Agent Orchestrator<br/>lịch, chẩn đoán, playbook, đề xuất]
    LLM[LLMGateway<br/>che PII, schema, trần chi phí]
    CR[ChangeRequest + Temporal<br/>duyệt, trì hoãn, thực thi,<br/>xác minh, rollback]
    POL[Policy & Risk Engine<br/>R0-R4, trần, giờ cấm, quota]
    KS{{Kill switch /<br/>Circuit breaker}}
    NOTI[Notification outbox]
    AUD[(Audit append-only<br/>băm chuỗi)]
    DB[(Postgres<br/>daily_performance, meta_*, crm_leads)]
    SYNC[Sync nóng / lạnh / cấu trúc<br/>ptt_jobs + timer]
    GW[MetaGateway<br/>quota, retry, chuẩn hoá lỗi]
  end
  subgraph META[Meta]
    MAPI[Marketing API]
    MCP[Ads MCP - pha sau]
    MWH[Webhook Lead Ads / vận hành]
  end

  UI -->|thao tác tay| CR
  UI <--> DB
  PORTAL <--> DB
  ORC <--> LLM
  DB --> ORC
  ORC -->|đề xuất có cấu trúc| CR
  CR <-->|kiểm policy| POL
  KS --> POL
  CR -->|lệnh đã duyệt| GW
  CR --> AUD
  ORC --> NOTI
  CR --> NOTI
  NOTI --> CH
  GW --> SYNC --> DB
  GW <--> MAPI
  GW -.-> MCP
  MWH --> SYNC
```

### 3.4 MetaGateway [NÂNG CẤP]

- **Giao diện thống nhất** `MetaGateway` với 2 adapter: `DirectApiAdapter` (dùng ngay, gom code từ `graph_insights.py`, `campaign_write.py`, `graph_tokens.py`, `graph_capi.py`) và `AdsMcpAdapter` (pha sau, cần App Review `ads_mcp_management` nếu dùng cho khách).
- **Phiên bản Graph API là cấu hình** (`PTT_META_GRAPH_VERSION`), bỏ hằng `v19.0`. Lịch ngừng hỗ trợ phiên bản: cần kiểm.
- **Quota & rate limit:** mỗi lệnh gọi trừ điểm theo ad account (đọc ≈1, ghi ≈3 theo nguồn Meta), bộ đếm cửa sổ trượt, hàng ưu tiên (mục 4.9.6).
- **Chuẩn hoá lỗi** về mã nội bộ (Phụ lục D), trong đó nhận diện: `80004` (rate limit ad account), `613`/subcode `4841018` (sửa cùng đối tượng quá 1 lần/30 giây), mã `4` subcode `1504022/1504039` (giới hạn insights cấp app).
- **Đọc lại sau ghi:** mọi lệnh ghi xong phải đọc lại giá trị thực tế để xác minh.
- **Token:** gateway là nơi duy nhất giải mã token (qua `token_vault.py`); token không đi vào log, prompt hay hàng đợi.
- **Log kỹ thuật:** mỗi lệnh gọi lưu `request_id`, ad account, endpoint, điểm quota ước tính, mã lỗi, thời gian (bảng `meta_api_calls`).

### 3.5 Sync nóng / lạnh [NÂNG CẤP]

| Đường | Dữ liệu | Chu kỳ (MĐ đề xuất, cần duyệt) | Ghi chú |
|---|---|---|---|
| Nóng | Chi tiêu hôm nay, delivery, trạng thái hiệu lực của campaign/ad set/ad đang chạy, số lead nền tảng | 10–15 phút, chỉ cho ad account có đối tượng đang `ACTIVE` | Phục vụ KPI phát hiện ≤ 30 phút. Ở tier Limited (60 điểm) phải tính kỹ số ad account mỗi vòng |
| Lạnh | Insights ngày đủ trường, breakdown (tuổi, giới, placement, thiết bị), cấp ad | 1 lần/ngày (hiện 02:00) và chạy bù | Phục vụ báo cáo, audit, đề xuất |
| Cấu trúc | Campaign/ad set/ad/creative/audience, targeting, ngân sách, `updated_time` | Mỗi vòng nóng cho đối tượng đang chạy (chỉ trường cần thiết), đầy đủ hằng ngày | Lưu snapshot khi có thay đổi để phát hiện chỉnh tay |
| Sự kiện | Lead Ads webhook (đã có), webhook vận hành (đã có `ops_webhooks.py`) | Thời gian thực | Webhook cho thay đổi ngân sách/ad review của ad account: cần kiểm Meta có hỗ trợ hay chỉ polling |

- **Độ tươi dữ liệu là điều kiện để tự động hoá:** mỗi ad account có `last_hot_sync_at`; nếu dữ liệu cũ hơn ngưỡng (MĐ 2 lần chu kỳ nóng, cần duyệt) thì agent **không** ra quyết định ghi, chỉ cảnh báo.
- **Độ trễ dữ liệu phía Meta:** cần kiểm. KPI phát hiện ≤ 30 phút được đo từ lúc dữ liệu có trên API tới lúc người nhận được tin (mục 8).
- **Chống chạy trùng:** mỗi job sync giữ khoá advisory Postgres theo `(ad_account_id, loại sync)`; job sau thấy khoá thì bỏ qua và ghi log.

### 3.6 Agent Orchestrator [MỚI]

- **Bộ lập lịch:** chạy vòng lặp theo ad account (mục 4.7.2), playbook theo lịch hoặc theo sự kiện (cảnh báo mới, webhook, sync xong).
- **Chẩn đoán:** module luật tất định + thống kê (dùng lại `anomaly.py`, `anomaly_stat.py`, `forecast.py`), cho ra "phát hiện" có dẫn chứng.
- **Playbook engine:** mỗi playbook là code có phiên bản + cấu hình trong DB (bật/tắt, tham số, mức tự chủ tối đa).
- **Recommendation engine:** sinh đề xuất có cấu trúc (mục 4.6).
- **LLM chỉ dùng để:** diễn giải nguyên nhân, viết lời đề xuất/báo cáo, trả lời chat, gợi ý brief campaign. Đầu ra LLM qua validator trước khi dùng.
- **Bộ nhớ theo khách** (bảng `meta_client_context`): mục tiêu kinh doanh, KPI mục tiêu, sự kiện chuyển đổi chính, ghi chú của AM, lịch sử quyết định. Không chứa PII; có thời hạn lưu và xoá theo yêu cầu. Mở rộng ở v2.3 (từ cấm, mùa vụ, thử nghiệm đã chạy; học chỉ để xếp hạng): 4.7.10.
- **Đa vai trò (v2.3):** Orchestrator điều phối các vai trò ở 3.14; Executor luôn là code tất định.
- Dựa trên khung `ai-intelligence/orchestrator/` hiện có (plan, registry, cron), thêm plan cho Meta.

### 3.7 Policy & Risk Engine [MỚI]

- Đầu vào: một CR (hành động, đối tượng, giá trị cũ/mới, nguồn, mức tự chủ hiệu lực), policy có hiệu lực (gộp theo cấp: hệ thống → khách → ad account → playbook; cấp hẹp hơn chỉ được chặt hơn, trừ khi Admin cho phép nới), trạng thái hệ thống (kill switch, breaker, quota, độ tươi dữ liệu).
- Đầu ra: `ALLOW_AUTO` / `REQUIRE_APPROVAL(R2|R3|R4)` / `DENY(rule_id, giải thích)`, kèm danh sách luật đã kiểm và kết quả từng luật. Lưu vào `meta_policy_evaluations`.
- Là **hàm thuần**, test được đầy đủ, chạy lại lúc tạo CR, lúc duyệt và ngay trước khi thực thi (vì trạng thái có thể đã đổi).
- Chi tiết luật ở mục 4.9.

### 3.8 ChangeRequest và Temporal [NÂNG CẤP]

Mở rộng workflow `campaign_write_approval.py` thành `ChangeRequestWorkflow` tổng quát.

```mermaid
stateDiagram-v2
  [*] --> DRAFT
  DRAFT --> POLICY_CHECK
  POLICY_CHECK --> REJECTED_BY_POLICY: DENY
  POLICY_CHECK --> PENDING_APPROVAL: cần duyệt
  POLICY_CHECK --> SCHEDULED: tự duyệt (L2/L3)
  PENDING_APPROVAL --> APPROVED
  PENDING_APPROVAL --> REJECTED
  PENDING_APPROVAL --> EXPIRED: quá SLA
  PENDING_APPROVAL --> CANCELLED
  APPROVED --> SCHEDULED
  SCHEDULED --> ON_HOLD: kill switch / breaker / giờ cấm
  ON_HOLD --> SCHEDULED: gỡ chặn + kiểm lại policy
  ON_HOLD --> CANCELLED
  SCHEDULED --> CANCELLED: người huỷ trong cửa sổ trì hoãn
  SCHEDULED --> QUEUED
  QUEUED --> EXECUTING
  EXECUTING --> SUCCESS
  EXECUTING --> PARTIAL
  EXECUTING --> FAILED
  SUCCESS --> MONITORING
  PARTIAL --> MONITORING
  MONITORING --> VERIFIED: chỉ số ổn sau cửa sổ theo dõi
  MONITORING --> ROLLED_BACK: tự rollback / người hoàn tác
  VERIFIED --> [*]
  ROLLED_BACK --> [*]
  FAILED --> [*]
```

Ánh xạ với trạng thái hiện có: `pending_approval` → PENDING_APPROVAL; `approved` → APPROVED; `rejected` → REJECTED; `executed` → SUCCESS; `execution_failed` → FAILED; `withdrawn` → CANCELLED. Migration giữ dữ liệu cũ.

- **Idempotency:** `idempotency_key` duy nhất. Agent tạo khoá từ `(ad_account, object_id, action, giá trị đích, cửa sổ thời gian)`.
- **Tiền điều kiện (optimistic concurrency):** CR lưu giá trị kỳ vọng hiện tại. Ngay trước khi gọi Meta, gateway đọc lại; nếu khác thì `E_CONFLICT`, CR quay về DRAFT để tạo diff mới, không ghi đè chỉnh tay.
- **Một CR đang chạy mỗi đối tượng:** khoá theo `object_id`; tôn trọng giới hạn Meta 1 lần sửa/30 giây/đối tượng (chờ đủ thời gian rồi mới gửi).
- **SLA duyệt (MĐ đề xuất, cần duyệt):** R2 4 giờ, R3 24 giờ, R4 24 giờ và cần 2 người. Quá hạn → EXPIRED, thông báo người tạo; agent **không tự tạo lại** CR giống hệt trong thời gian chờ (MĐ 24 giờ), trừ khi điều kiện kích hoạt xấu hơn rõ rệt.
- **Đa bước (playbook, tạo campaign):** dùng Temporal saga, mỗi bước là một activity có bù trừ (compensation); thất bại giữa chừng → PARTIAL và bù trừ các bước đã làm nếu cấu hình yêu cầu.

### 3.9 Audit [MỚI + ĐÃ CÓ]

- **Audit nghiệp vụ** (`meta_agent_audit_log`): append-only, băm chuỗi (mục 4.9.12). Ghi mọi sự kiện: tạo/duyệt/từ chối/thực thi/rollback CR, đổi policy, đổi mức tự chủ, bật/tắt kill switch, breaker mở/đóng, truy cập token, xuất dữ liệu.
- **Log kỹ thuật:** `request_id` xuyên suốt người dùng → agent → tool → Meta; lưu prompt và tool call đã che PII (`PTT_AI_LOG_PII` mặc định tắt, giữ nguyên).
- `admin_audit_log` hiện có tiếp tục dùng cho thao tác quản trị chung.

### 3.10 Notification [NÂNG CẤP]

- **Outbox** (`notification_outbox`): mọi tin đi qua outbox, worker gửi, retry có giới hạn, chống trùng theo `dedupe_key`.
- **Kênh chính (quyết định D3):**
  - **In-app trên ops-web** cho người dùng của tenant: dùng hộp thư PG mà `notify_agency_ops` đang ghi (`notification_inbox`) hoặc `staff_notifications` của NestJS. Chọn **một** bảng chuẩn khi làm (cần kiểm cái nào ops-web đang hiển thị), thêm `tenant_id`.
  - **In-app trên portal** cho khách: [MỚI], bảng `client_notifications` (hoặc mở rộng bảng chuẩn ở trên với `audience = client`), phạm vi `tenant_id` + `client_id`.
  - **Zalo**: adapter `ZaloNotifier` [MỚI] với 2 chế độ cấu hình theo tenant: (a) webhook (giống cơ chế `PTT_SLA_ZALO_WEBHOOK_URL` hiện có, POST JSON có ký), (b) Zalo OA API / ZNS (điều kiện, mẫu tin phải duyệt, chi phí, OA của ai: cần kiểm và cần anh chốt). Người nhận Zalo phải được tenant đăng ký và đồng ý nhận.
- **Kênh tuỳ chọn:** Slack (`_send_slack` đã có), email (`ptt_email`), tenant tự bật trong cấu hình.
- **Luồng gửi:** `meta_alerts_eval` / `alerts.py::_insert_alert` ghi `meta_alerts` → ghi `notification_outbox` (một dòng cho mỗi người nhận × kênh, `dedupe_key`) → worker `notification_dispatch` gửi in-app trước rồi Zalo → thành công ít nhất một kênh chính thì ghi `meta_alerts.notified_at`; lỗi Zalo thì retry có giới hạn, quá số lần thì đánh dấu lỗi và hiện cảnh báo vận hành. `notify_agency_ops` được tách thành hàm ghi in-app dùng chung (giữ tương thích chỗ gọi cũ). Không còn dùng `ptt_zalo/slack_notify.py` cho cảnh báo Meta.
- **n8n:** không nằm trên đường gửi tới khách (D1). Nếu dùng, chỉ cho tin nội bộ của PTT.
- **Định tuyến:** theo mức cảnh báo, tenant, khách, vai trò, giờ làm việc; Critical gửi ngay in-app + Zalo; High gửi in-app + Zalo (trong giờ làm việc) hoặc chỉ in-app (ngoài giờ, tuỳ cấu hình); Medium/Low chỉ in-app và gom vào digest.
- **Gom nhóm và leo thang:** khoá gom `(client, ad_account, loại, đối tượng, khung giờ)`; chưa xác nhận sau thời gian cấu hình (MĐ Critical 15 phút, High 60 phút, cần duyệt) thì leo thang lên người kế tiếp.
- **Hành động từ tin nhắn:** in-app có nút Duyệt/Hoàn tác trực tiếp (đã xác thực phiên). Zalo chỉ gửi liên kết sâu về ops-web/portal, bắt buộc đăng nhập trước khi thao tác. Nút bấm trên Slack (nếu bật) là tuỳ chọn, cần ký và xác thực người bấm.

### 3.11 LLMGateway [NÂNG CẤP]

- Bọc `ai-llm.client.ts`. Nhà cung cấp/model **là cấu hình** (`PTT_AI_LLM_PROVIDER`, `PTT_AI_LLM_MODEL`); hiện trạng mặc định `openai` / `gpt-4o-mini`, anh có thể đổi. Spec không chọn model thay anh.
- Định tuyến theo tác vụ (tác vụ nhẹ: phân loại, viết tóm tắt; tác vụ nặng: chẩn đoán nhiều bước, brief campaign) bằng cấu hình, mỗi tác vụ một model.
- **Bảo vệ:** che PII trước khi gửi; nội dung lấy từ Meta (tên campaign, nội dung ad, tên audience) bọc là dữ liệu không tin cậy; đầu ra bắt buộc JSON theo schema; trần chi phí qua `budget-guard.util.ts` (scope `customer` theo khách).
- **Suy giảm an toàn:** LLM lỗi, quá thời gian (`PTT_AI_LLM_TIMEOUT_MS`) hay hết ngân sách → dùng mẫu câu cố định; luật và playbook vẫn chạy.
- **Ghi nhận:** token vào/ra, chi phí ước tính, model, tác vụ, khách cho mỗi lần gọi.
- **(v2.3) Trần chi phí theo tenant:** `llm.tenant_daily_cap_usd`, `llm.tenant_monthly_cap_usd` (null = chưa đặt, tenant chưa đặt trần thì không bật tác vụ LLM cho tenant đó); chạm trần → CB-06 cho tenant đó. Định tuyến theo vai trò: 3.14.

### 3.12 Múi giờ và tiền tệ [MỚI]

- Đồng bộ múi giờ và tiền tệ của từng ad account từ Meta (tên trường theo phiên bản API, cần kiểm) vào `meta_ad_account_settings`.
- "Ngày" trong insights, trần ngân sách ngày, giờ cấm, lịch báo cáo: tính theo **múi giờ ad account**. Giao diện hiển thị thêm giờ Việt Nam (UTC+7).
- Trần ngân sách khai báo kèm tiền tệ. Nếu tiền tệ trần khác tiền tệ ad account thì **từ chối** (không tự quy đổi) cho đến khi anh chốt nguồn tỷ giá (mục 10).
- Bỏ giá trị cứng `"VND"` trong `insights_sync.py`. Đơn vị của trường ngân sách trên Meta (đơn vị nhỏ nhất của tiền tệ) với VND và USD: cần kiểm và có test.
- Doanh thu deal CRM hiện lưu theo VND (`deal_value_vnd`). Nếu ad account dùng tiền tệ khác thì ROAS thật của ad account đó hiển thị "khác tiền tệ, chưa quy đổi" cho đến khi anh chốt nguồn tỷ giá.

### 3.13 Multi-tenant và cách ly tenant [MỚI]

Quyết định D1: bán SaaS, multi-tenant thật từ đầu.

**Mô hình phân cấp:** Nền tảng (PTT vận hành) → **Tenant** (khách mua gói: agency hoặc doanh nghiệp) → Client (khách hàng của tenant; doanh nghiệp tự chạy ads có thể chỉ có 1 client) → Ad account → Campaign/ad set/ad.

| Mã | Yêu cầu |
|---|---|
| FR-T.1 | Bảng `tenants`; `tenant_id` NOT NULL trên `clients`, `client_channel_accounts` và **mọi bảng mới của agent** (mục 5). Bảng cũ dùng chung (`daily_performance`, `meta_alerts`, `campaign_write_requests`, `crm_leads`...) thêm `tenant_id` qua migration, điền giá trị tenant PTT cho dữ liệu hiện có |
| FR-T.2 | **Cách ly 2 lớp:** (1) ứng dụng: mọi repository/SQL nhận `tenant_id` từ phiên đăng nhập, không nhận từ tham số người dùng; (2) Postgres Row-Level Security trên các bảng có `tenant_id`, đặt `app.tenant_id` theo phiên kết nối. Job nền chạy theo từng tenant, đặt phạm vi tenant trước khi truy vấn |
| FR-T.3 | Phân quyền theo khách hiện có (`staff-client-scope`) nằm **bên trong** phạm vi tenant: một người dùng chỉ thuộc tenant của mình (trừ quản trị nền tảng dùng break-glass có audit) |
| FR-T.4 | Khoá, cache, tên workflow Temporal, khoá advisory, `idempotency_key`, `dedupe_key`, đường dẫn file báo cáo đều có tiền tố tenant |
| FR-T.5 | Mã hoá token theo tenant: mỗi tenant một khoá dữ liệu (DEK) được bọc bởi khoá chủ (nơi giữ khoá chủ do anh chốt) |
| FR-T.6 | Policy, mức tự chủ tối đa, trần chi phí LLM, kênh thông báo, vai trò cấu hình theo tenant; mức tự chủ tối đa còn bị giới hạn bởi gói (M14) |
| FR-T.7 | **Công bằng quota:** các tenant dùng chung một app Meta nên giới hạn insights cấp app (mã 4) là tài nguyên chung; bộ lập lịch chia lượt theo tenant (round-robin có trọng số theo gói) để một tenant lớn không làm chậm tenant khác |
| FR-T.8 | Xoá tenant: thu hồi token, dừng job, xuất dữ liệu cho tenant nếu yêu cầu, xoá dữ liệu theo chính sách lưu trữ; audit log của tenant giữ theo thời hạn pháp lý |
| FR-T.9 | Onboarding tự phục vụ: đăng ký tenant → chọn gói/dùng thử → mời người dùng → kết nối Business/ad account qua Facebook Login for Business (M1) → audit onboarding → mặc định L0 |
| FR-T.10 | Kiểm thử cách ly: bộ test tự động đăng nhập tenant A và thử đọc/ghi mọi API, mọi bảng của tenant B (phải bị từ chối); kiểm thử xâm nhập độc lập trước khi mở bán |

**Nghiệm thu:** AC-15 (mục 8). Không truy vấn nào trên bảng có `tenant_id` chạy được khi chưa đặt phạm vi tenant (RLS chặn).

---

### 3.14 Kiến trúc đa vai trò (multi-agent) [MỚI v2.3]

**Nguyên tắc:** "agent" là các vai trò trong Orchestrator (3.6), không phải các tiến trình tự do gọi nhau. Mọi số liệu do code tính; LLM chỉ diễn giải và viết. **GĐ0–GĐ1 không có vai trò nào gọi LLM**; vai trò dùng LLM bật từ GĐ2 và có cờ tắt riêng.

| Vai trò | Việc | Cách chạy | LLM? | Quyền tool | Giai đoạn |
|---|---|---|---|---|---|
| Monitor | Theo dõi dữ liệu, cảnh báo, audit, chất lượng tín hiệu (M16) | Luật + thống kê (`anomaly.py`, `anomaly_stat.py`) | Không | READ | GĐ1 |
| Analyst | Chẩn đoán nguyên nhân, tạo đề xuất có dẫn chứng | Luật/thống kê tạo phát hiện; LLM (tuỳ chọn) diễn giải | Tuỳ chọn, từ GĐ2 | READ, compute | GĐ2 |
| Creative | Gợi ý brief, biến thể nội dung theo một biến (FR-6.25); (v2.4) caption, kịch bản Reels, gọi `AssetGenerator` sinh ảnh/video (M17) | LLM tạo nháp; người duyệt | Có, từ GĐ2 | READ, tạo nháp | GĐ2 |
| Compliance | Pre-flight nội dung, chính sách, landing page (4.10.1), sức khoẻ tài khoản (M15); (v2.4) Compliance Checker nội dung PASS/NEEDS_EDIT/BLOCK (FR-17.25) | Luật tất định; LLM chỉ gợi ý phụ, không thay quyết định BLOCK | Tuỳ chọn, phụ trợ | READ, `run_preflight` | GĐ1 (luật) → GĐ2 |
| Executor | Thực thi CR đã duyệt qua MetaGateway/Temporal, xác minh sau ghi, rollback | **Code tất định, không LLM** | **Không bao giờ** | WRITE qua CR | GĐ3 |
| Reporter | Báo cáo ngày/tuần, báo cáo dạng kể (FR-3.12) | Mẫu câu; LLM (tuỳ chọn) viết lời | Tuỳ chọn, từ GĐ2 | READ | GĐ1 (mẫu câu) → GĐ2 |
| Verifier | Tính lại mọi con số trong đầu ra (đề xuất, báo cáo, chat) bằng code từ DB; chặn khi lệch | **Code tất định** | Không | READ | GĐ1 (kiểm báo cáo mẫu câu) → GĐ2 |

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-A.1 | Mỗi vai trò có danh sách tool riêng (allowlist) trong tool registry; vai trò dùng LLM chỉ có tool READ/compute; chỉ Executor gọi được tool WRITE và chỉ với CR đã qua Policy (FR-9.31, FR-9.32) | [MỚI] |
| FR-A.2 | Executor là code tất định: input là CR đã duyệt, output là lệnh gọi MetaGateway; không nhận văn bản tự do, không gọi LLM | [MỚI] |
| FR-A.3 | Chuyển giao giữa vai trò bằng đối tượng có cấu trúc (JSON theo schema: phát hiện, đề xuất, nháp, báo cáo), không chuyển prompt tự do | [MỚI] |
| FR-A.4 | Nội dung không tin cậy (tên campaign, nội dung ad, câu trả lời lead form, landing page) xử lý theo luật chống prompt injection v2.2 (4.9.10, FR-9.31–9.34): bọc là dữ liệu, phiên đó chỉ có tool READ | [MỚI] |
| FR-A.5 | Monitor, Compliance (phần luật), Verifier, Executor chạy được khi tắt toàn bộ LLM | [MỚI] |
| FR-A.6 | **Verifier:** trích mọi con số, tỷ lệ, tiền tệ, ngày trong đầu ra; so với giá trị code tính lại từ DB (sai số cho phép `agents.verifier_tolerance`, MĐ 0 cho số đếm và tiền, làm tròn hiển thị cho tỷ lệ); lệch hoặc có số không truy được nguồn → **chặn** đầu ra, dùng mẫu câu, ghi `meta_verifier_results` và cảnh báo | [MỚI] |
| FR-A.6b | (v2.4) Verifier kiểm thêm **claim nội dung** (giá, %, ngày, diện tích, thông số dự án) trong caption, chữ trên hình (OCR) và kịch bản so với `kb_claims` còn hiệu lực (FR-17.22); không có nguồn hoặc lệch → BLOCK | [MỚI] |
| FR-A.7 | **Chính sách định tuyến model:** mỗi vai trò/tác vụ thuộc hạng "nhẹ" (phân loại, viết tóm tắt) hoặc "mạnh" (chẩn đoán nhiều bước, brief); ánh xạ hạng → nhà cung cấp/model là **cấu hình**, spec không chọn. Lựa chọn để anh quyết: (1) giữ một model như cấu hình hiện tại (code đang mặc định `gpt-4o-mini`) cho mọi tác vụ; (2) hai hạng model của cùng một nhà cung cấp; (3) nhiều nhà cung cấp qua LLMGateway, có model dự phòng; (4) model tự host cho tác vụ nhẹ hoặc dữ liệu nhạy cảm. Chi phí và chất lượng từng lựa chọn: cần anh/đội đánh giá | [MỚI] |
| FR-A.8 | Trần chi phí LLM theo tenant (3.11, `llm.tenant_*_cap_usd`) và theo vai trò (`agents.role_monthly_cap_usd`, null = dùng trần tenant) | [MỚI] |
| FR-A.9 | Ghi `meta_agent_role_runs`: vai trò, input/output đã che PII, model, token, chi phí, kết quả Verifier | [MỚI] |
| FR-A.10 | Tắt từng vai trò theo tenant; tắt vai trò LLM không làm dừng vai trò code | [MỚI] |

**Nghiệm thu:** AC-29 (mục 8).

## 4. Module chức năng

Tổng quan module:

| Mã | Module | Nhãn | Giai đoạn chính |
|---|---|---|---|
| M1 | Kết nối Meta, ad account và cấu hình | [NÂNG CẤP] | GĐ1 |
| M2 | Đồng bộ dữ liệu | [NÂNG CẤP] | GĐ1 |
| M3 | Báo cáo và dashboard | [NÂNG CẤP] | GĐ1 |
| M4 | Phát hiện bất thường và cảnh báo | [NÂNG CẤP] | GĐ1 |
| M5 | Audit chiến dịch thông minh | [MỚI] | GĐ1–GĐ2 |
| M6 | Đề xuất tối ưu (creative fatigue, phân bổ ngân sách...) | [NÂNG CẤP] | GĐ2 |
| M7 | Agent tự chủ và automation (playbook) | [MỚI] | GĐ2–GĐ3 |
| M8 | ChangeRequest, duyệt, thực thi, rollback | [NÂNG CẤP] | GĐ3 |
| M9 | Quản lý rủi ro | [MỚI] | GĐ1 (một phần) – GĐ3 |
| M10 | Tạo campaign nháp, A/B test, audience | [NÂNG CẤP]/[MỚI] | GĐ3 |
| M11 | Tích hợp CRM và tối ưu theo chất lượng lead | [NÂNG CẤP] | GĐ4 |
| M12 | Client portal (tính năng chính) | [NÂNG CẤP] | GĐ1, mở rộng mọi pha |
| M13 | Chat hỏi đáp trên dữ liệu | [NÂNG CẤP] | GĐ2 |
| M14 | Quản trị nền tảng, gói dịch vụ, billing | [MỚI] | GĐ0 (nền) → trước khi mở bán |
| M15 | Sức khoẻ tài khoản quảng cáo (v2.2) | [MỚI] | GĐ1 (chỉ đọc) → GĐ3 (chặn ghi) |
| M16 | Chất lượng tín hiệu: EMQ, độ phủ CAPI, tham số (v2.3) | [MỚI] | GĐ1 (chỉ đọc) → GĐ3 (CB-10 chặn scale) |
| M17 | Content Planning & Generation: lịch, caption, kịch bản, ảnh/video, Brand Kit/KB, Compliance Checker, duyệt CA1–CA3 (v2.4) | [MỚI] | GĐ1 (chỉ nền Brand Kit/KB) → GĐC1 |
| M18 | Publishing & Engagement: đăng FB Page/IG, kill switch đăng, đo organic, boost qua CR, gợi ý trả lời comment/inbox (v2.4) | [MỚI] | GĐC2 → GĐC3 |

### 4.1 M1 – Kết nối Meta, ad account và cấu hình [NÂNG CẤP]

**Mục tiêu:** tenant **tự** kết nối an toàn Business và ad account của mình (D1), biết rõ múi giờ, tiền tệ, quyền, tier truy cập, và cấu hình agent theo từng ad account.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-1.1 | **Tự kết nối qua Facebook Login for Business** (v2.5: IG và ad account qua cấu hình Unified Login, FB Page qua cấu hình Facebook Login for Business riêng, xem FR-1.12–FR-1.16): Admin tenant đăng nhập, cấp quyền Business, chọn ad account, gán vào client; lưu vào `client_channel_accounts` có `tenant_id`. System user token vẫn dùng cho tác vụ tự động khi tenant cấp (cách tạo trong luồng Login for Business: cần kiểm) | [NÂNG CẤP] (hiện kết nối do nhân viên PTT cấu hình) |
| FR-1.2 | Lưu token mã hoá AES-GCM (`token_crypto.py`), refresh và cảnh báo hết hạn (`token_refresh.py`, timer 06:00) | [ĐÃ CÓ] |
| FR-1.3 | Đồng bộ thuộc tính ad account: múi giờ, tiền tệ, trạng thái tài khoản, giới hạn chi tiêu nếu có (tên trường cần kiểm) | [MỚI] |
| FR-1.4 | Theo dõi access tier (Limited/Full) của app và số lệnh gọi Marketing API trong 15 ngày để biết khi nào đủ điều kiện nộp Full access (ngưỡng 500 lệnh gọi/15 ngày theo nguồn Meta) | [MỚI] |
| FR-1.5 | Kiểm tra quyền token khi kết nối: tối thiểu `ads_read` cho GĐ1–2; thêm `ads_management` khi bật ghi (GĐ3); `ads_mcp_management` nếu dùng Ads MCP | [NÂNG CẤP] |
| FR-1.6 | Trang cấu hình ad account: mức tự chủ (L0–L3), policy áp dụng, playbook bật/tắt, người nhận cảnh báo, KPI mục tiêu (CPL/CPA/CPQL/ROAS), giờ làm việc | [MỚI] |
| FR-1.7 | Onboarding khách mới: kết nối → sync cấu trúc → audit onboarding (M5) → **checklist sức khoẻ tài khoản (FR-15.6)** → đặt KPI mục tiêu → mặc định L0 (tenant có thể chọn L1 khi KPI và audit đã xong); nới dần theo điều kiện 9.3 | [MỚI] |
| FR-1.8 | Gỡ kết nối: thu hồi token, dừng sync, giữ dữ liệu theo chính sách lưu trữ, ghi audit | [NÂNG CẤP] |
| FR-1.9 | Chặn kết nối trùng: một ad account chỉ thuộc một tenant tại một thời điểm; chuyển ad account giữa tenant cần xác nhận của cả hai Admin tenant | [MỚI] |
| FR-1.11 | **Mỗi khách một ad account riêng** (v2.2): khi kết nối, một ad account chỉ gán cho đúng một client; phát hiện ad account chứa campaign của nhiều client (qua `hub_campaign_map`) thì cảnh báo và chặn bật ghi cho ad account đó tới khi tách. Ngoại lệ do Admin tenant ghi lý do | [MỚI] |
| FR-1.10 | Trước khi có App Review/Full access (giai đoạn chưa mở bán) chỉ cho kết nối ad account của tenant PTT và tenant thử nghiệm được mời | [MỚI] |
| FR-1.12 | (v2.5) **Đường chính: Instagram API with Unified Login** cho tài khoản IG chuyên nghiệp và ad account. App Meta của PTT dùng **Facebook Login for Business**, thuộc một business portfolio, có use case "Manage messaging & content on Instagram"; nút kết nối dùng login URL của cấu hình (`config_id`, không phải bí mật) với `prompt=login` để khách luôn thấy lựa chọn đăng nhập bằng Instagram hoặc Facebook. Khách chọn business portfolio, tài khoản IG, ad account (được bỏ qua; không chặn đăng bài/nhắn tin khi khách bỏ qua ad account) | [MỚI] |
| FR-1.13 | (v2.5) **Token Unified Login:** đổi `code` lấy token ở máy chủ (không lộ app secret phía trình duyệt); token là **Business Integration System User access token** thuộc business portfolio của khách. Lưu mã hoá (FR-1.2) cùng `client_business_id`, các IG account id (`/me/assigned_instagram_accounts`), ad account id (`/me/adaccounts`), `config_id`; kiểu dữ liệu không giới hạn độ dài; hạn token theo cấu hình (câu 59); làm mới qua Business Integration System User Access Token Management API (cần `business_management`); token hỏng (khách gỡ app hoặc chuyển IG sang portfolio khác) thì dừng thử lại, báo khách kết nối lại | [MỚI] |
| FR-1.14 | (v2.5) **FB Page:** cấu hình Facebook Login for Business **thứ hai** trên cùng app, có tài sản Page và quyền Page (`pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `pages_manage_engagement`, `publish_video`, `pages_messaging` nếu bật C8); cấu hình này không có nhãn "Instagram Login Compatible" (tài liệu: chỉ cấu hình xin IG, hoặc IG + ad account, mới có nhãn). Khách chỉ có IG thì bỏ qua bước Page | [MỚI] |
| FR-1.15 | (v2.5) **Không dùng Instagram API with Instagram Login** (Business Login for Instagram, quyền `instagram_business_*`) trên app này, vì một app chỉ dùng Facebook Login hoặc Instagram Login và Unified Login thuộc nhánh Facebook Login for Business. Ghi `login_type` trong `meta_connections`/`publish_targets` là `unified` hoặc `fb_login_business` | [MỚI] |
| FR-1.16 | (v2.5) Màn hình onboarding giải thích trước cho khách: sẽ phải chọn business portfolio; IG phải là tài khoản chuyên nghiệp; quyền nào dùng cho việc gì; với nhắn tin, khách phải bật "Allow access to messages" trong IG. Sau khi kết nối hiển thị tài khoản đã nối và tính năng đã bật; có nút kết nối lại và gỡ kết nối. Log hỗ trợ ghi app id, `config_id`, thời điểm, bước dừng; **không ghi token, secret** | [MỚI] |

**Dữ liệu:** `tenants` (mới), `client_channel_accounts` (có, thêm `tenant_id`), `meta_ad_account_settings` (mới), `meta_client_context` (mới; v2.5 thêm `sac_categories`; v2.6 thêm `advertiser_country` thay `sac_country`), `meta_connections` (mới v2.5: kiểu đăng nhập, `config_id`, `client_business_id`, tài sản đã chia sẻ, hạn token).

**Nghiệm thu:**

- Tenant mới tự kết nối được ad account qua Facebook Login for Business mà không cần nhân viên PTT can thiệp.
- Ad account mới kết nối hiển thị đúng múi giờ, tiền tệ, quyền token, tier; mặc định mức tự chủ L0.
- Token không bao giờ xuất hiện trong log, API trả về, prompt, file xuất (kiểm bằng test quét chuỗi).
- Token sắp hết hạn được cảnh báo theo `PTT_META_TOKEN_ALERT_DAYS` qua kênh đã cấu hình.
- (v2.5) Khách đăng nhập bằng Instagram hoặc Facebook đều kết nối được IG qua Unified Login; khách bỏ qua ad account vẫn dùng được đăng bài; khách chỉ có IG không bị buộc kết nối Page; `/me` không được dùng làm IG id (test).

### 4.2 M2 – Đồng bộ dữ liệu [NÂNG CẤP]

**Mục tiêu:** dữ liệu đủ tươi để phát hiện vấn đề trong ≤ 30 phút, đủ chi tiết (tới cấp ad) cho audit và đề xuất, không vượt quota Meta.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-2.1 | Sync insights ngày mức campaign/adset, breakdown | [ĐÃ CÓ] (`insights_sync.py`, `insights_breakdown.py`) |
| FR-2.2 | Thêm insights **cấp ad**: thêm cột `external_ad_id`, `external_ad_name` vào `daily_performance`, sửa khoá duy nhất | [NÂNG CẤP] |
| FR-2.3 | **Đường nóng** 10–15 phút (tham số) cho ad account đang chạy; chỉ lấy trường cần cho cảnh báo; lưu `meta_insights_intraday` | [MỚI] (thay `PTT_META_INSIGHTS_HOURLY`) |
| FR-2.4 | Sync cấu trúc campaign/ad set/ad/creative/audience vào `meta_entities` và snapshot khi có thay đổi (`meta_entity_snapshots`) | [MỚI] |
| FR-2.5 | Phát hiện chỉnh tay ngoài RNOSAI: so snapshot mới với giá trị kỳ vọng sau CR cuối; đánh dấu `manual_change_detected_at` | [MỚI] |
| FR-2.6 | Lấy tiền tệ theo ad account (bỏ cứng `VND`), quy ngày theo múi giờ ad account | [NÂNG CẤP] |
| FR-2.7 | Lưu `conversions` và `conversion_value` từ Meta (sự kiện cấu hình theo khách) và tách riêng cột doanh thu CRM (M11) | [NÂNG CẤP] (hiện ghi 0) |
| FR-2.8 | Lập lịch theo quota: ưu tiên đường nóng của ad account đang chạy, giãn đường lạnh, backoff khi lỗi `80004`, mã `4` (insights), tôn trọng điểm tier | [MỚI] |
| FR-2.9 | Chống chạy trùng bằng khoá advisory; chạy bù khi thiếu ngày | [MỚI] |
| FR-2.10 | Chỉ số độ tươi dữ liệu theo ad account, hiển thị trên dashboard, là điều kiện của agent | [MỚI] |

**Dữ liệu:** `daily_performance` (thay đổi), `meta_insights_intraday`, `meta_entities`, `meta_entity_snapshots`, `meta_insights_sync_state` (có), `meta_api_calls`.

**Nghiệm thu:**

- Với ad account thử, chi tiêu trong `meta_insights_intraday` khớp Ads Manager trong sai số cho phép (MĐ ≤ 2%, cần duyệt) tại cùng thời điểm, có tính độ trễ của Meta.
- Không có lỗi quota kéo dài: tỷ lệ lệnh gọi bị chặn do rate limit < ngưỡng (MĐ 1%/ngày, cần duyệt).
- Chỉnh tay ngân sách trên Ads Manager được phát hiện ở vòng đồng bộ cấu trúc kế tiếp.

### 4.3 M3 – Báo cáo và dashboard [NÂNG CẤP]

**Mục tiêu:** giảm ≥ 50% thời gian làm báo cáo; báo cáo đúng số, đúng kênh, đúng giờ.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-3.1 | Dashboard tổng quan: chi tiêu, impressions, reach, CTR, CPC, CPM, frequency, lead nền tảng, lead CRM, CPL, CPA, CPQL, ROAS nền tảng, ROAS thật, pacing ngân sách | [NÂNG CẤP] |
| FR-3.2 | Báo cáo định kỳ ngày/tuần/tháng PDF/CSV (`meta_report_schedules`); gửi email giữ lại như kênh tuỳ chọn | [ĐÃ CÓ] |
| FR-3.3 | Gửi báo cáo tóm tắt qua **in-app (ops-web, portal) và Zalo** (kèm liên kết bản đầy đủ); Slack/email tuỳ chọn | [MỚI] |
| FR-3.4 | Báo cáo ngày (sáng, theo giờ ad account): hôm qua so với trung bình 7 ngày, top/bottom ad set, cảnh báo mở, việc agent đã làm | [MỚI] |
| FR-3.5 | Báo cáo tuần: xu hướng, KPI so mục tiêu, kết quả đề xuất đã áp dụng, điểm sức khoẻ audit, việc tuần tới | [NÂNG CẤP] (`owner-weekly`, `intelligence_snapshot.py`) |
| FR-3.6 | So sánh kỳ, theo KPI mục tiêu, pacing ngân sách tháng | [NÂNG CẤP] (cờ `PTT_META_BUDGET_PACING_ENABLED`) |
| FR-3.7 | Lời bình do LLM viết dựa trên số đã tính; mọi số có liên kết dẫn chứng; nếu LLM không có thì dùng mẫu câu | [NÂNG CẤP] |
| FR-3.8 | White-label cho báo cáo gửi khách (logo, màu của tenant; tuỳ gói) | [NÂNG CẤP] |
| FR-3.9 | Đo thời gian làm báo cáo trước/sau (nhật ký thời gian AM hoặc khảo sát) để chứng minh KPI | [MỚI] |
| FR-3.10 | **Báo cáo tuần bằng ngôn ngữ dễ hiểu** (v2.2): mục cố định "Tuần này agent/đội đã đổi gì" (mỗi thay đổi: đối tượng, cũ → mới, lý do một câu, người duyệt) và "Kết quả sau thay đổi" (chỉ số bảo vệ trước/sau, kèm mức tin cậy theo FR-6.11, ghi rõ "chưa đủ dữ liệu" khi chưa đủ); không dùng thuật ngữ chưa giải thích; câu do mẫu câu sinh, LLM chỉ diễn giải số đã tính (FR-3.7) | [MỚI] |
| FR-3.11 | (v2.3) Báo cáo theo **dự án** bất động sản: chi tiêu, lead, CPL, CPQL, doanh thu deal theo dự án (FR-11.13) | [MỚI] |
| FR-3.12 | (v2.3) **Báo cáo dạng kể** cho mỗi thay đổi quan trọng: đã đổi gì → vì sao (dẫn chứng) → kết quả (kèm phương pháp đo và nhãn "chỉ báo yếu" nếu là so trước/sau, FR-6.11) → bước tiếp theo. GĐ1–GĐ2 dùng mẫu câu; từ GĐ2 có thể dùng LLM (vai trò Reporter, 3.14) và mọi số phải qua Verifier (FR-A.6) | [MỚI] |
| FR-3.13 | (v2.3) Portal khách white-label (logo, màu, tên miền riêng tuỳ gói; mở rộng FR-3.8 và M12) | [NÂNG CẤP] |
| FR-3.14 | (v2.3) **Báo cáo hiệu quả của chính agent:** số đề xuất, tỷ lệ chấp nhận, Trust Score, việc đã làm, kết quả; phần "hiệu quả gia tăng" chỉ ghi khi có holdout/so nhóm agent với làm tay (FR-6.13, FR-6.16); nếu chỉ có so trước/sau thì ghi rõ "chỉ báo yếu, không chứng minh nhân quả" | [MỚI] |

**Nghiệm thu:** số trong báo cáo khớp truy vấn gốc 100% (test đối chiếu); báo cáo gửi đúng lịch theo múi giờ cấu hình; lỗi gửi được retry và ghi `meta_report_schedule_runs`.

### 4.4 M4 – Phát hiện bất thường và cảnh báo [NÂNG CẤP]

**Mục tiêu:** phát hiện và báo đúng người trong ≤ 30 phút; ít báo nhầm, không spam.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-4.1 | Luật hiện có: chi tiêu tăng đột biến (median 7 ngày, `PTT_META_ANOMALY_SPIKE_PCT`), `cpl_spike`, `cpl_high`, `roas_low`, chi tiêu chưa map campaign | [ĐÃ CÓ] |
| FR-4.2 | Thống kê z-score cửa sổ 14 ngày (`anomaly_stat.py`) | [ĐÃ CÓ] |
| FR-4.3 | Luật mới: CPA tăng, CPQL tăng, ngân sách cạn sớm (pacing trong ngày), chi tiêu không ra lead sau ngưỡng chi, delivery giảm mạnh/không phân phối, tần suất cao, ad bị từ chối/hạn chế, tài khoản bị khoá/vấn đề thanh toán, token lỗi, pixel/CAPI ngừng gửi sự kiện | [MỚI] |
| FR-4.4 | Phát hiện theo trong ngày (đường nóng): so chi tiêu luỹ kế đến giờ hiện tại với đường cong chi tiêu thông thường của chính ad account | [MỚI] |
| FR-4.5 | **Đẩy cảnh báo** từ `meta_alerts` qua `notification_outbox` tới **in-app (ops-web; portal nếu cảnh báo được chia sẻ cho khách) và Zalo**; Slack/email nếu tenant bật; ghi `meta_alerts.notified_at` khi gửi thành công ít nhất một kênh chính (luồng chi tiết ở 3.10) | [MỚI] |
| FR-4.6 | 4 mức Critical/High/Medium/Low; ma trận định tuyến theo mức, vai trò và kênh: Critical → in-app + Zalo ngay; High → in-app + Zalo (trong giờ làm việc); Medium/Low → in-app, gom digest | [NÂNG CẤP] |
| FR-4.11 | Cảnh báo chia sẻ cho khách trên portal: tenant chọn loại cảnh báo nào khách thấy (MĐ: chỉ Critical về chi tiêu và ad bị từ chối, cần duyệt) | [MỚI] |
| FR-4.13 | **Điều chỉnh mùa vụ và ngày lễ** (v2.2): bảng lịch `meta_seasonality_calendar` theo tenant/khách (Tết âm lịch, lễ, ngày đôi khuyến mãi, mùa cao điểm ngành; ngày do tenant nhập, không cài sẵn); phát hiện bất thường so với baseline cùng kỳ hoặc nhân hệ số mùa vụ, nới/siết ngưỡng trong các ngày đánh dấu; cảnh báo ghi "ngày lễ/mùa vụ" để người đọc hiểu. Khi chưa đủ lịch sử cùng kỳ thì chỉ đánh dấu, không tự đổi ngưỡng | [MỚI] |
| FR-4.12 | Người nhận Zalo đăng ký số/ID Zalo và xác nhận đồng ý nhận tin; có thể tắt Zalo theo người | [MỚI] |
| FR-4.7 | Gom nhóm theo `dedupe_key` (đã có) + khoá gom theo khung giờ; im lặng khi đã xác nhận; mở lại nếu xấu hơn | [NÂNG CẤP] |
| FR-4.8 | Leo thang khi chưa xác nhận; cảnh báo Critical kèm đề xuất hành động (hoặc báo agent đã làm gì nếu L2/L3) | [MỚI] |
| FR-4.9 | Ngưỡng theo khách/ad account (ghi đè env), có giao diện chỉnh | [MỚI] |
| FR-4.10 | Phản hồi "báo nhầm/đúng" để đo độ chính xác và tinh chỉnh ngưỡng | [MỚI] |

Ngưỡng mặc định (MĐ đề xuất, cần duyệt) lấy theo code hiện có: chi tiêu tăng 50% so median 7 ngày, z = 2.0 cửa sổ 14 ngày, CPL cao 15%. Các luật mới dùng tham số trong Phụ lục A.

**Nghiệm thu:**

- AC-3 (sửa): cảnh báo chi tiêu bất thường Critical tới người nhận (in-app và Zalo) ≤ 30 phút kể từ khi dữ liệu có trên Meta API (đo bằng thời điểm sync nóng nhận được và `notified_at`).
- AC-16: cảnh báo Critical hiển thị in-app và gửi Zalo; Zalo lỗi thì in-app vẫn có và lỗi được ghi lại.
- Không gửi trùng cùng một sự cố quá 1 lần trong khung gom (MĐ 60 phút).

### 4.5 M5 – Audit chiến dịch thông minh [MỚI]

**Mục tiêu:** soát toàn diện mỗi ad account theo bộ luật chuẩn, chấm điểm sức khoẻ, đưa danh sách việc cần sửa có ưu tiên và hướng khắc phục; chạy định kỳ và khi onboarding.

#### 4.5.1 Yêu cầu chức năng

| Mã | Yêu cầu |
|---|---|
| FR-5.1 | Bộ luật audit (mục 4.5.2) chạy trên dữ liệu đã đồng bộ (không gọi thêm Meta nếu không cần) |
| FR-5.2 | Mỗi phát hiện có: mã luật, mức nghiêm trọng (Critical/High/Medium/Low), đối tượng, dẫn chứng (số liệu, ảnh chụp cấu hình), tác động ước tính (định tính hoặc theo chi tiêu bị ảnh hưởng), hướng khắc phục, người phụ trách gợi ý, có sửa tự động được không |
| FR-5.3 | Chấm điểm sức khoẻ 0–100 theo khách và theo ad account, chia 6 nhóm: Đo lường, Cấu trúc, Audience, Creative, Ngân sách & phân phối, Chính sách & tuân thủ |
| FR-5.4 | Audit onboarding (bắt buộc khi kết nối khách mới), audit định kỳ (MĐ tuần 1 lần, cần duyệt), audit theo yêu cầu, audit nhanh hằng ngày cho nhóm luật Critical |
| FR-5.5 | Báo cáo audit (Phụ lục C): tóm tắt điều hành, điểm theo nhóm, top việc ưu tiên, danh sách chi tiết; xuất PDF và gửi kênh cấu hình |
| FR-5.6 | Theo dõi phát hiện qua các lần audit: mới / còn / đã sửa / bỏ qua (có lý do, có hạn) |
| FR-5.7 | Phát hiện có thể sửa tự động sinh đề xuất (M6) hoặc playbook (M7), vẫn qua CR |
| FR-5.8 | Luật audit cấu hình được: bật/tắt, ngưỡng, trọng số điểm theo khách; luật có phiên bản |
| FR-5.9 | Chuẩn đặt tên (naming convention) cấu hình theo agency/khách bằng mẫu (regex hoặc template token) |

#### 4.5.2 Bộ luật audit

Ngưỡng là tham số, MĐ đề xuất, cần duyệt.

| Mã | Nhóm | Luật kiểm tra | Dữ liệu | Mức MĐ | Hướng khắc phục | Tự sửa? |
|---|---|---|---|---|---|---|
| AUD-01 | Đo lường | Ad account/campaign chuyển đổi không gắn pixel hoặc pixel không nhận sự kiện trong N ngày | `meta_pixels`, `tracking_health.py` | Critical | Gắn/kiểm pixel, kiểm sự kiện | Không |
| AUD-02 | Đo lường | CAPI chưa bật hoặc tỷ lệ gửi lỗi cao (`capi_stats`) | `capi_dispatch.py`, `meta_conversion_rules` | High | Bật/sửa CAPI, quy tắc chuyển đổi | Không |
| AUD-03 | Đo lường | Sự kiện tối ưu của ad set không khớp sự kiện chính của khách | `meta_entities`, `meta_client_context` | High | Đổi sự kiện tối ưu | Đề xuất |
| AUD-04 | Đo lường | Link đích thiếu UTM hoặc UTM sai chuẩn (thiếu `utm_source/medium/campaign/content`, không chứa ID ad/ad set) | creative, URL tags | High | Thêm URL parameters chuẩn | Đề xuất (R1) |
| AUD-05 | Đo lường | Chi tiêu chưa map campaign ↔ khách (`hub_campaign_map`) | `alerts.py` unmapped | Medium | Map campaign | Không |
| AUD-06 | Cấu trúc | Trùng lặp audience: nhiều ad set đang chạy cùng/ gần cùng targeting (cùng custom audience, giao lớn về địa lý/tuổi/sở thích) | `meta_entities.targeting` | High | Gộp ad set hoặc loại trừ audience | Đề xuất |
| AUD-07 | Cấu trúc | Chồng chéo giữa campaign cùng mục tiêu cạnh tranh nhau (ước tính nội bộ từ targeting; công cụ overlap của Meta qua API: cần kiểm) | `meta_entities` | Medium | Thêm loại trừ, gộp | Đề xuất |
| AUD-08 | Cấu trúc | Ad set kẹt ở learning (`learning_stage_info.status = LEARNING`) quá N ngày hoặc "learning limited" (`status = FAIL`); kèm số chuyển đổi từ lần sửa lớn cuối và thời điểm sửa lớn cuối (`conversions`, `last_sig_edit_ts`, đã kiểm trên tài liệu Graph API; trường chỉ có cho ad set đang chạy, không có cho Dynamic Creative, không phải ad account nào cũng có) | `meta_entities` | High | Gộp ad set, mở rộng audience, tăng ngân sách theo bậc, đổi sự kiện tối ưu phổ biến hơn | Đề xuất |
| AUD-09 | Cấu trúc | Quá nhiều ad set nhỏ: ngân sách/ad set dưới ngưỡng hoặc số ad set/campaign vượt ngưỡng | `meta_entities`, `daily_performance` | Medium | Gộp ad set | Đề xuất |
| AUD-10 | Cấu trúc | Sửa quá dày: đối tượng có số lần sửa trong 7 ngày vượt ngưỡng (nguy cơ reset learning) | `meta_entity_snapshots`, CR | Medium | Giãn tần suất sửa | Không |
| AUD-11 | Cấu trúc | Naming convention sai chuẩn | `meta_entities.name` | Low | Đổi tên | Đề xuất (R1) |
| AUD-12 | Cấu trúc | Campaign/ad set `ACTIVE` nhưng không phân phối N ngày, hoặc đối tượng rác (PAUSED lâu, không dùng) | `daily_performance` | Low | Dọn dẹp | Không |
| AUD-13 | Creative | Creative cũ: ad chạy quá N ngày không có creative mới trong ad set | `meta_ad_creative_links`, `meta_entities` | Medium | Thêm creative mới | Không |
| AUD-14 | Creative | Dấu hiệu fatigue (xem 4.6.2) | `daily_performance` cấp ad | High | Xoay creative | Playbook PB-03 |
| AUD-15 | Creative | Ad set chỉ có 1 ad, hoặc thiếu đa dạng định dạng | `meta_entities` | Low | Thêm biến thể | Không |
| AUD-16 | Phân phối | Tần suất cao vượt ngưỡng theo mục tiêu (nhận diện vs chuyển đổi) | `daily_performance.frequency` | High | Mở rộng audience, xoay creative | Đề xuất |
| AUD-17 | Phân phối | Placement: chi phí/kết quả ở một placement kém hơn rõ rệt so với trung bình (breakdown) | `insights_breakdown` | Medium | Điều chỉnh placement hoặc để Advantage placement (cần kiểm tên gọi hiện tại) | Đề xuất |
| AUD-18 | Ngân sách | Pacing lệch: tiêu quá nhanh/chậm so kế hoạch tháng; ngân sách campaign vượt trần policy | pacing, policy | High | Điều chỉnh ngân sách | Đề xuất |
| AUD-19 | Ngân sách | Ad set tốn tiền không ra kết quả (chi > k × CPA mục tiêu, 0 chuyển đổi) | `daily_performance` | Critical | Tạm dừng | Playbook PB-02 |
| AUD-20 | Chính sách | Ad bị từ chối/hạn chế, tài khoản có cảnh báo chính sách | ad review status, `ops_webhooks.py` | Critical | Sửa nội dung, kháng nghị | Playbook PB-05 (chỉ thông báo + nháp) |
| AUD-21 | Chính sách | **Thiếu lý do khai SAC** (sửa ở v2.6): campaign của khách có `sac_categories` khai `NONE` (hợp lệ khi nhà quảng cáo ở Việt Nam và chỉ nhắm Việt Nam, FR-10.22) nhưng không có bản ghi quyết định `sac_decisions` (luật khớp, quốc gia, phiên bản danh sách), ví dụ campaign tạo tay trên Ads Manager | `meta_entities`, `sac_decisions`, `meta_client_context` | Medium | Ghi lý do hoặc bật HOUSING (opt-in) | Không |
| AUD-22 | Bảo mật | Token sắp hết hạn, quyền thừa, người dùng lạ trong Business (nếu đọc được, cần kiểm) | token vault | High | Xoay token, gỡ quyền | Không |
| AUD-23 | CRM | Tỷ lệ lead CRM khớp lead nền tảng thấp; lead không gắn ad/ad set | `crm_leads`, `daily_performance` | High | Sửa webhook/UTM | Không |
| AUD-25 | Cấu trúc | **Tài khoản bị chia vụn** (v2.2): nhiều ad set cùng mục tiêu, mỗi ad set ít creative (MĐ ≤ 1–2 ad), ngân sách mỗi ad set không đủ cho khoảng 50 kết quả/tuần theo CPA hiện tại, hoặc audience chồng lấn (kết hợp AUD-06, AUD-09, AUD-15) | `meta_entities`, `daily_performance` | High | Gom thành ít ad set hơn, mỗi ad set nhiều creative hơn, audience rộng hơn | Đề xuất (PB-12) |
| AUD-26 | Cấu trúc | **Cơ hội Advantage+** (v2.2): campaign đủ điều kiện có thể thử Advantage+ (audience, placement hoặc ngân sách campaign) theo luật cấu hình; điều kiện đủ của Meta: cần kiểm | `meta_entities` | Low | Gợi ý thử nghiệm có đối chứng | Chỉ đề xuất, không bao giờ tự bật |
| AUD-27 | Targeting | **Nhắm sai địa lý** (v2.2): vị trí nhắm của ad set ngoài danh sách địa lý cho phép của khách (`geo.allowed_locations`), hoặc chi tiêu/kết quả theo breakdown quốc gia/vùng nằm ngoài danh sách vượt ngưỡng | `meta_entities.targeting`, `insights_breakdown` | Critical (nếu đang chi) | Sửa targeting (R3, người duyệt) | Đề xuất; PB-01 có thể tạm dừng nếu đang đốt tiền ngoài vùng |
| AUD-28 | Sức khoẻ | **Checklist onboarding chưa đủ** (v2.2): business chưa xác minh, dưới 2 admin có 2FA, không có phương thức thanh toán dự phòng (đọc qua API nếu có, còn lại tenant tự xác nhận; xem FR-15.6) | M15 | High | Hoàn thiện checklist | Không |
| AUD-29 | Chính sách | **Landing page lỗi** (v2.2): URL đích của ad đang chạy không trả về thành công (lỗi, chuyển hướng lạ, quá chậm) hoặc khác tên miền đã khai báo cho khách | Pre-flight (FR-10.13) chạy định kỳ | Critical | Sửa URL/landing | Đề xuất; cảnh báo ngay |
| AUD-30 | Đo lường | **EMQ thấp** (v2.3): EMQ sự kiện tối ưu (web) dưới `signal_quality.emq_alert` hoặc giảm mạnh so 7 ngày | M16, `meta_signal_quality_snapshots` | High | Bổ sung khoá khớp (em, ph, fbc, fbp, IP, UA, external_id) | Không; đề xuất việc kỹ thuật |
| AUD-31 | Đo lường | **Độ phủ CAPI thấp** (v2.3): `event_coverage` < `signal_quality.coverage_goal_pct` hoặc độ phủ nội bộ (FR-16.4) thấp | M16, `capi_event_log` | High | Gửi thêm sự kiện qua CAPI, sửa chống trùng | Không |
| AUD-32 | Đo lường | **Tham số CAPI sai** (v2.3): băm sai, băm nhầm fbc/fbp/IP/UA, thiếu `event_id` dùng chung, `action_source` hoặc `event_source_url` sai | `meta_capi_param_checks` | Medium | Sửa tích hợp | Không |
| AUD-33 | Content | **Kênh đăng chưa đủ điều kiện** (v2.4, sửa v2.5): IG không phải Business/Creator, thiếu quyền đăng, Page cần PPA, token sắp hết hạn hoặc hỏng; (v2.5) kết nối Unified Login thiếu quyền trong cấu hình, khách tắt "Allow access to messages" khi bật C8, IG đã chuyển sang business portfolio khác | `publish_targets` | High | Kết nối lại, cấp quyền, hoàn tất PPA | Không |
| AUD-34 | Content | **Khai báo AI thiếu** (v2.4): bài đã đăng có `ai_disclosure_required` nhưng không xác minh được khai báo, hoặc bài BĐS ảnh AI thiếu "ảnh minh họa" | `content_items`, `publish_jobs` | Critical | Khai báo bổ sung hoặc đề xuất gỡ (R3) | Bật khai báo được tự làm (R1) |
| AUD-35 | Chính sách | **SAC khai sai hoặc thiếu** (v2.5, sửa v2.6): (a) campaign của khách có HOUSING trong `sac_categories` mà targeting có **bất kỳ quốc gia nào thuộc `sac.restricted_countries`** (hoặc nhắm vùng/toàn cầu bao trùm các nước đó, hoặc nhà quảng cáo ở Mỹ) nhưng khai `NONE`/rỗng → Critical; (b) khai SAC mà **thiếu `special_ad_category_country`** hoặc country không khớp quốc gia nhắm → High; (c) giá trị cũ `CREDIT`; (d) khai danh mục khác `sac_categories` của khách; (e) campaign đã khai HEC mà targeting vi phạm hạn chế (FR-10.19); (f) `ISSUES_ELECTIONS_POLITICS` thiếu `authorization_category` hoặc nhắm EU | `meta_entities` (`special_ad_categories`, `special_ad_category_country`, `targeting.geo_locations`), `meta_client_context`, cấu hình `sac` | Critical/High | Sửa khai báo/targeting (R3, CA3) | Không |
| AUD-24 | CRM | CPL tốt nhưng tỷ lệ lead có điểm ≥ 80 thấp (GĐ4) | M11, `crm_leads.lead_score` | High | Đổi tối ưu, form, audience | Đề xuất |

#### 4.5.3 Chấm điểm sức khoẻ

- Điểm nhóm = 100 − Σ(trọng số mức × hệ số ảnh hưởng của phát hiện), chặn dưới 0. Trọng số MĐ đề xuất, cần duyệt: Critical 25, High 10, Medium 4, Low 1. Hệ số ảnh hưởng theo tỷ lệ chi tiêu của đối tượng bị ảnh hưởng trên tổng chi ad account (0–1, tối thiểu 0,2 để luật cấu hình vẫn được tính).
- Điểm ad account = trung bình có trọng số của 6 nhóm (MĐ: Đo lường 25%, Cấu trúc 20%, Audience 15%, Creative 15%, Ngân sách & phân phối 15%, Chính sách 10%, cần duyệt).
- Điểm khách = trung bình theo chi tiêu của các ad account.
- Xếp hạng: Tốt / Cần chú ý / Nguy cơ (mốc điểm MĐ 80/60, cần duyệt). Có xu hướng so lần audit trước.
- Công thức có phiên bản; đổi công thức thì tính lại lịch sử để so sánh được.

#### 4.5.4 Ưu tiên việc cần làm

Điểm ưu tiên = mức nghiêm trọng × chi tiêu bị ảnh hưởng × (1 nếu sửa được ngay, 0,5 nếu cần khách/bên thứ ba). Báo cáo hiển thị top N (MĐ 5) và nhóm theo người phụ trách (media buyer, kỹ thuật tracking, AM, khách).

**Dữ liệu:** `meta_audit_runs`, `meta_audit_findings`, `meta_health_scores`, `meta_audit_rules`.

**Nghiệm thu:**

- Trên bộ ad account thử có lỗi cài sẵn (thiếu pixel, trùng audience, tần suất cao, ad bị từ chối, UTM thiếu, sai tên), audit phát hiện đúng ≥ 90% lỗi cài sẵn và không quá X báo nhầm (MĐ 10%, cần duyệt).
- Audit onboarding chạy tự động sau khi kết nối và báo cáo tới AM trong ngày.
- Mỗi phát hiện có hướng khắc phục và dẫn chứng; phát hiện đã sửa được đánh dấu ở lần audit sau.

### 4.6 M6 – Đề xuất tối ưu [NÂNG CẤP]

**Mục tiêu:** đề xuất cụ thể, có dẫn chứng, đúng đối tượng, đo được tỷ lệ chấp nhận và kết quả sau áp dụng.

#### 4.6.1 Yêu cầu chung

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-6.1 | Đề xuất tăng/giảm ngân sách mức campaign theo CPL so target (`budget_recommend.py`) | [ĐÃ CÓ] |
| FR-6.2 | Mở rộng loại đề xuất: tạm dừng ad set/ad kém, giảm/tăng ngân sách ad set, phân bổ ngân sách giữa campaign/ad set, xoay creative, mở rộng/thu hẹp audience, sửa UTM/tên, đổi sự kiện tối ưu, đổi chiến lược giá thầu (R3) | [MỚI] |
| FR-6.3 | Mỗi đề xuất có: loại, đối tượng, hành động cụ thể (giá trị cũ → mới), lý do, dẫn chứng (truy vấn + số liệu + khoảng thời gian), tác động dự kiến (khoảng, không phải số chắc chắn), độ tin cậy, mức rủi ro dự kiến, playbook liên quan, hạn hiệu lực | [NÂNG CẤP] |
| FR-6.4 | Điều kiện dữ liệu tối thiểu trước khi đề xuất (chi tiêu tối thiểu, số kết quả tối thiểu, số ngày) để tránh kết luận trên dữ liệu nhỏ | [NÂNG CẤP] (code hiện yêu cầu ≥2 hoặc ≥3 lead) |
| FR-6.5 | Media buyer: Chấp nhận / Sửa rồi chấp nhận / Từ chối (bắt buộc lý do từ danh sách + ghi chú) / Hoãn | [NÂNG CẤP] |
| FR-6.6 | Chấp nhận thì sinh CR (M8); ghi liên kết đề xuất ↔ CR ↔ kết quả sau 24–72 giờ | [MỚI] |
| FR-6.7 | KPI: tỷ lệ chấp nhận theo loại đề xuất, theo khách, theo playbook; tỷ lệ cải thiện sau áp dụng | [MỚI] |
| FR-6.8 | Học từ phản hồi (sửa ở v2.3): lịch sử chấp nhận/từ chối **chỉ dùng để xếp hạng và ưu tiên** đề xuất (FR-7.45). Hệ thống **không tự đổi ngưỡng, tham số hay policy**; nếu thống kê cho thấy một ngưỡng hay bị từ chối, hệ thống chỉ tạo gợi ý cho Admin, Admin đổi bằng thay đổi policy (R4, có audit) | [MỚI] |
| FR-6.9 | Đề xuất hết hạn khi dữ liệu thay đổi hoặc quá thời hạn (MĐ 24 giờ) | [MỚI] |

#### 4.6.2 Creative fatigue [MỚI]

- **Tín hiệu (cấp ad, theo ngày):** tần suất luỹ kế vượt ngưỡng; CTR giảm so với đỉnh 3 ngày đầu của chính ad vượt ngưỡng; CPM/CPA tăng liên tục N ngày; tuổi ad > N ngày. Cần tối thiểu impressions/chi tiêu.
- **Điểm fatigue** 0–100 = kết hợp có trọng số các tín hiệu (trọng số MĐ đề xuất, cần duyệt). Trên ngưỡng → đề xuất xoay creative.
- **Hành động:** tạm dừng ad mệt khi ad set còn ít nhất 1 ad khác tốt; bật creative dự phòng đã duyệt trong `meta_ad_creative_links` (registry); nếu không có creative dự phòng thì tạo việc cho đội creative.
- Ngưỡng MĐ đề xuất, cần duyệt (Phụ lục A, sửa ở v2.3): tần suất 7 ngày > 3,0 cho mục tiêu chuyển đổi **ở audience lạnh** (`audience_temperature = cold`; audience ấm/retargeting dùng tham số riêng `frequency_7d_warm`, MĐ để trống, anh đặt); **CTR giảm > 25% so đỉnh** (v2.2 ghi 30%; 25% lấy theo danh sách A4 của anh, nguồn bên thứ ba, vẫn là tham số cần duyệt); tối thiểu 5.000 impressions. Meta không công bố ngưỡng tần suất hay CTR nào cho fatigue trong tài liệu đã đọc.
- Cách xác định audience lạnh/ấm (v2.3): ad set có custom audience từ website, tương tác, danh sách khách là "ấm"; còn lại (rộng, sở thích, lookalike) là "lạnh". Quy tắc là cấu hình theo tenant.

#### 4.6.3 Phân bổ ngân sách [NÂNG CẤP]

- Phạm vi: giữa các ad set trong campaign (ngân sách cấp ad set) hoặc giữa các campaign của cùng khách và cùng mục tiêu.
- Phương pháp: xếp hạng đối tượng theo chỉ số mục tiêu của khách (CPL/CPA, CPQL hoặc ROAS thật khi có dữ liệu CRM) có hiệu chỉnh độ tin cậy theo lượng dữ liệu; dịch chuyển một phần ngân sách từ nhóm kém sang nhóm tốt.
- Ràng buộc cứng: tổng ngân sách không tăng (trừ khi có lệnh tăng riêng); mỗi đối tượng thay đổi không quá ngưỡng %/ngày (muốn tự áp dụng thì ≤ 10%, D2); không đụng đối tượng đang learning (nếu xác định được) hoặc vừa sửa trong `min_hours_between_edits`; không vượt trần khách/ngày/tháng.
- Kết quả là **một CR gộp** gồm nhiều thay đổi (kiểm `max_objects_per_request`), mức rủi ro lấy theo thay đổi lớn nhất và tổng.

**Bổ sung v2.3 (A5):**

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-6.27 | Chỉ số dùng để xếp hạng phân bổ theo thứ tự ưu tiên: (1) CPA/ROAS **đã hiệu chỉnh gia tăng** = chỉ số nền tảng × hệ số gia tăng đo được từ holdout/lift gần nhất của khách (FR-6.15), chỉ khi kết quả lift còn hiệu lực (`allocation.lift_max_age_days`, MĐ để trống, anh đặt); (2) CPQL (FR-11.7) khi dữ liệu đã chín; (3) CPL/CPA nền tảng. Báo cáo ghi rõ đã dùng chỉ số nào | [MỚI] |
| FR-6.28 | **Dự báo pacing tháng:** dự báo tổng chi tiêu cuối tháng theo khách/ad account từ chi tiêu đến hôm nay và nhịp gần đây (dựa `forecast.py`), kèm khoảng dự báo; cảnh báo khi dự báo lệch ngân sách tháng quá `allocation.pacing_alert_pct` (MĐ để trống, anh đặt); đề xuất điều chỉnh vẫn theo bậc ≤ 10% (D2) | [MỚI] |
| FR-6.29 | Ràng buộc không đổi: mỗi bước ≤ 10% (D2), trần cứng ngày/tháng (4.9), không đụng đối tượng được ghim (FR-7.20, "campaign được bảo vệ"), không đụng ad set đang learning (FR-7.26), tối đa số bước theo CB-09 | [MỚI] |

#### 4.6.4 Tạm dừng ad set/ad kém [MỚI]

- Điều kiện MĐ (cần duyệt): chi tiêu từ khi bắt đầu hoặc trong cửa sổ N ngày ≥ k × CPA/CPL mục tiêu mà 0 kết quả; hoặc CPL/CPA > m × mục tiêu với đủ dữ liệu; hoặc CPQL > mục tiêu (GĐ4).
- Bảo vệ: không tạm dừng ad set cuối cùng còn chạy của campaign trừ khi ở playbook chặn chi tiêu khẩn; không tạm dừng đối tượng bị khoá bởi người (pin).

#### 4.6.5 Cấu trúc tài khoản và creative theo lô [MỚI v2.2]

- Khi AUD-25 phát hiện tài khoản chia vụn, PB-12 sinh **đề xuất gom** (không tự làm): danh sách ad set nên gộp, cấu trúc đích (ví dụ ít ad set hơn, mỗi ad set nhiều creative hơn, audience rộng hơn), ước tính số kết quả/tuần mỗi ad set sau khi gom so với khoảng 50 (mức Meta nêu, Phụ lục E), mức tin cậy theo FR-6.11. Gom là R3 (đổi cấu trúc, targeting) nên luôn cần người duyệt.
- Ví dụ trong nguồn tham khảo ("2 ad set × 3 creative tốt hơn 5 ad set × 1 creative") chỉ là minh hoạ của bên thứ ba (Phụ lục F); spec không coi là luật, dùng tham số `structure.*`.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-6.10 | **Creative theo lô:** đề xuất thêm creative mới được gom thành lô theo ad set (MĐ tối đa 1 lô mỗi ad set mỗi `change_batching.window_days`), vì thêm ad mới là thay đổi lớn làm ad set học lại (Meta, Phụ lục E). Không đề xuất thêm lẻ từng creative vào ad set đang học | [MỚI] |

#### 4.6.6 Mức tin cậy, tương quan và nhân quả [MỚI v2.2]

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-6.11 | (Sửa ở v2.3) Mỗi đề xuất và mỗi kết luận "sau thay đổi" ghi **phương pháp đo** và **mức tin cậy** (thấp/trung bình/cao, tính bằng code theo cỡ mẫu, độ biến động, có đối chứng hay không). Thứ bậc phương pháp: (1) **holdout/thử nghiệm ngẫu nhiên** (Conversion Lift, FR-6.13; A/B test FR-10.5) là phương pháp chuẩn, được dùng từ "do"; (2) đối chứng nhóm không đổi cùng kỳ: chỉ nói "có liên quan", mức tin cậy tối đa trung bình; (3) **so trước/sau** (kể cả đã hiệu chỉnh mùa vụ FR-4.13) **không phải bằng chứng nhân quả**, luôn gắn nhãn "chỉ báo yếu" trong UI và báo cáo, mức tin cậy luôn "thấp". Đề xuất mức tin cậy thấp không được dùng để tự áp dụng ở L2/L3 và không được dùng làm bằng chứng nâng mức tự chủ | [MỚI] |
| FR-6.12 | **Nghi ngờ đề xuất tăng chi:** đề xuất tăng ngân sách (từ Meta, từ chính agent hoặc từ nền tảng khác) phải được đối chiếu với **mô hình độc lập dựa trên dữ liệu CRM** (CPQL lead điểm ≥ 80 và doanh thu deal theo D4/D5; khi chưa có dữ liệu CRM thì dùng CPA so mục tiêu và đường cong lợi suất giảm dần ước tính từ lịch sử). Không dùng nguyên đề xuất của Meta. Hai nguồn lệch nhau → hạ mức tin cậy và chuyển người duyệt. Số lần tăng chi liên tiếp trên cùng đối tượng/ad account bị giới hạn (`spend_increase_guard`, CB-09) | [MỚI] |

**Dữ liệu:** `meta_recommendations`, `meta_recommendation_feedback`.

**Nghiệm thu:**

- 100% đề xuất có dẫn chứng truy vấn được và số liệu khớp DB.
- Đề xuất vượt policy bị đánh dấu "không được phép" kèm luật vi phạm (AC-2).
- Tỷ lệ chấp nhận đo được theo tuần, theo loại.

#### 4.6.7 Đo hiệu quả gia tăng (incrementality) [MỚI v2.3]

**Điều đã kiểm trên tài liệu chính thức của Meta (Phụ lục E):**

- Conversion Lift: Meta khuyên chạy đủ dài để phủ **1–2 chu kỳ chuyển đổi hoặc 2–4 tuần**; ngân sách đủ để ad set thoát learning; **không sửa campaign khi test đang chạy** (thêm creative, đổi ngân sách, đổi targeting làm kết quả khó hiểu); dùng audience không dùng ở campaign Meta khác; đo sự kiện phản ánh mục tiêu chính. Chạy test không tốn thêm phí nhưng campaign có yêu cầu ngân sách tối thiểu (con số cụ thể: **cần kiểm**, không ghi vào spec). Tạo và đọc Conversion Lift qua Marketing API: **cần kiểm**.
- Incremental Attribution: là một mô hình phân bổ trong Ads Manager, Meta công bố mở toàn cầu từ quý 2/2025, cho mục tiêu Sales/Engagement/Leads với vị trí chuyển đổi Website (hoặc Website và app); không có báo cáo trước 01/04/2025. Đọc qua Marketing API và áp dụng cho lead từ Lead Ads/CRM: **cần kiểm**, coi là beta trong spec.
- Tối ưu theo lợi nhuận (profit): Meta mô tả gửi `net_revenue` trong `custom_data` của sự kiện **Purchase** qua CAPI/Pixel (hoặc `estimated_margin` trong catalog), chỉ cho chuyển đổi website, mục tiêu "Maximize value of conversions". Bài của Meta tháng 6/2025 ghi trạng thái "now testing". Spec coi là **beta, cần kiểm** tính khả dụng cho ad account Việt Nam. Với PTT (chủ yếu lead, chưa có Purchase thật, `PTT_CAPI_PURCHASE_STUB`) hiện **chưa áp dụng được**.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-6.13 | **Holdout là phương pháp chuẩn** để kết luận agent hay một thay đổi tạo ra kết quả. Hai cách: (a) Conversion Lift của Meta khi API và điều kiện cho phép (cần kiểm); (b) holdout tự dựng: chia ngẫu nhiên đối tượng tương đương (ad set, campaign hoặc vùng địa lý không chồng lấn) thành nhóm xử lý/nhóm giữ lại, ghi phân nhóm trước khi chạy | [MỚI] |
| FR-6.14 | **Thiết kế test:** thời lượng `incrementality.min_test_days` (MĐ 14, tối đa `max_test_days` MĐ 28, theo khuyến nghị 2–4 tuần của Meta; cần duyệt); trong thời gian test **đóng băng** mọi CR trên đối tượng thuộc test (ngân sách, creative, targeting, trạng thái), trừ hành động bảo vệ khẩn (kill switch, breaker, chặn chi tiêu bất thường); hành động khẩn làm test bị đánh dấu "bị nhiễu" | [MỚI] |
| FR-6.15 | **Cỡ holdout tính bằng code** từ tỷ lệ chuyển đổi nền của khách, không dùng số cứng: với tỷ lệ nền p₀, mức nâng nhỏ nhất muốn phát hiện MDE (tương đối, p₁ = p₀ × (1 + MDE)), mức ý nghĩa α, lực thống kê 1 − β: n mỗi nhóm ≈ (z₁₋α/₂ + z₁₋β)² × [p₀(1 − p₀) + p₁(1 − p₁)] / (p₁ − p₀)². α, β, MDE, tỷ lệ chia nhóm là tham số (`incrementality.alpha`, `power`, `mde_relative`, `holdout_share`; MĐ để trống, anh đặt). Nếu cỡ mẫu cần vượt lưu lượng dự kiến trong `max_test_days` → không chạy test, báo "không đủ lực thống kê" | [MỚI] |
| FR-6.16 | **So sánh nhóm agent quản với nhóm làm tay:** trong cùng khách và cùng kỳ, chia ngẫu nhiên các campaign/ad set tương đương thành nhóm "agent quản" (theo mức tự chủ được phép) và nhóm "media buyer làm tay"; chỉ số chính là CPQL hoặc CPA/ROAS thật; cần khách đồng ý bằng văn bản (cần anh xác nhận). Kết quả dùng cho báo cáo hiệu quả agent (FR-3.14) | [MỚI] |
| FR-6.17 | Kết luận bằng kiểm định thống kê do code tính (hiệu, khoảng tin cậy, p-value hoặc xác suất hậu nghiệm); LLM chỉ được diễn đạt lại số đã tính và qua Verifier (FR-A.6) | [MỚI] |
| FR-6.18 | Incremental Attribution: nếu đọc được qua API (cần kiểm) thì lưu thành cột riêng `results_incremental` cạnh kết quả theo mô hình mặc định, gắn nhãn "beta"; không thay chỉ số chính khi chưa kiểm | [MỚI] |
| FR-6.19 | Profit ROAS: chỉ bật cho khách có sự kiện Purchase website thật và biên lợi nhuận do khách cung cấp; gửi `net_revenue` qua CAPI (mở rộng `capi_dispatch.py`), nhãn "beta, cần kiểm"; với lead BĐS dùng ROAS thật từ deal CRM (FR-11.9) | [MỚI] |
| FR-6.20 | Mỗi khách có sổ thử nghiệm: mở rộng bảng `meta_experiments` đã có ở M10 (giả thuyết, phương pháp, phân nhóm, thời lượng, cỡ mẫu tính trước, kết quả, trạng thái nhiễu); bộ nhớ khách (FR-7.44) đọc từ đây | [MỚI] |

**Dữ liệu:** `meta_experiments` (mở rộng), `meta_experiment_assignments`.

**Nghiệm thu:** AC-27 (mục 8).

#### 4.6.8 Thử creative theo bandit [MỚI v2.3]

**Bài toán:** muốn tìm creative tốt nhanh (thăm dò) nhưng mỗi lần thêm ad mới là "thay đổi lớn" làm ad set học lại (4.7.7), và ngân sách phân phối giữa các ad trong một ad set do Meta quyết định, agent không đặt được tỷ lệ chi cho từng ad.

**Cách giải trong spec:** bandit không chạy liên tục mà là **bộ xếp hạng chọn creative cho đợt kế tiếp**. Mỗi creative có phân phối hậu nghiệm (ví dụ Beta cho tỷ lệ chuyển đổi hoặc tỷ lệ lead đạt chất lượng); Thompson sampling (hoặc thuật toán tương tự, cấu hình) chọn creative nào giữ, creative nào tạm dừng, creative nào từ thư viện được đưa vào lô kế tiếp. Quyết định chỉ áp dụng vào đợt thay đổi (FR-7.27) và theo lô creative (FR-6.10).

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-6.21 | Thuật toán bandit là cấu hình (`creative_bandit.algorithm`, MĐ `thompson_sampling`), chạy bằng code tất định có seed ghi lại để tái lập; không dùng LLM để chọn | [MỚI] |
| FR-6.22 | **Trần thăm dò:** tỷ lệ creative mới trong một lô ≤ `creative_bandit.max_explore_share` (MĐ để trống, anh đặt); vẫn tối đa 1 lô mỗi ad set mỗi `change_batching.window_days` (FR-6.10) và số creative mới mỗi lô ≤ `creative_bandit.max_new_ads_per_batch` (MĐ để trống, anh đặt) | [MỚI] |
| FR-6.23 | **Tôn trọng learning:** không thêm hay bật creative vào ad set đang `LEARNING` hoặc trong cooldown (FR-7.26); không quyết định khi creative chưa đủ `creative_bandit.min_impressions_per_arm` (MĐ dùng `PB-03.min_impressions`); tạm dừng một ad trong ad set có làm học lại hay không: **cần kiểm** (Meta liệt kê "thêm ad mới" là thay đổi lớn), nên coi là "có nguy cơ học lại" | [MỚI] |
| FR-6.24 | **Ngưỡng thay creative** dùng PB-03: tần suất 7 ngày > 3,0 ở audience lạnh hoặc CTR giảm > 25% so đỉnh (tham số, cần duyệt); bandit chỉ chọn creative thay thế, không tự nới ngưỡng | [MỚI] |
| FR-6.25 | **Mỗi test chỉ một biến:** creative thử có nhãn biến `hook`, `cta`, `format` hoặc `offer_presentation` (cách trình bày ưu đãi); hai creative trong cùng so sánh chỉ được khác đúng một nhãn; hệ thống từ chối lô vi phạm | [MỚI] |
| FR-6.26 | Creative mới vẫn qua pre-flight (4.10.1) và luôn cần người duyệt khi đưa lên Meta (`never_auto` có `ad_copy_apply`, `activate`); bandit chỉ tạo đề xuất/CR, không tự bật `ACTIVE` | [MỚI] |

**Dữ liệu:** `meta_creative_bandit_state`, `meta_creative_tests`.

**Nghiệm thu:** AC-28 (mục 8).

### 4.7 M7 – Agent tự chủ và automation [MỚI]

**Mục tiêu:** agent tự làm việc liên tục 24/7 theo mức tự chủ anh cho phép; tự xử lý việc nhỏ và khẩn trong ngưỡng, báo lại rõ ràng, có hoàn tác; việc lớn thì chuẩn bị sẵn để người duyệt.

#### 4.7.1 Mức tự chủ

| Mức | Tên | Agent được làm | Người làm | Điều kiện bật |
|---|---|---|---|---|
| L0 | Quan sát | Đồng bộ, báo cáo, cảnh báo, audit. Không đề xuất hành động ghi | Mọi quyết định | Mặc định cho mọi ad account mới |
| L1 | Đề xuất | Như L0 + tạo đề xuất và CR ở trạng thái chờ duyệt | Duyệt mọi CR | Đã có KPI mục tiêu, dữ liệu tươi, audit onboarding xong |
| L2 | Tự áp dụng trong ngưỡng | Như L1 + tự thực thi CR R1 và R2 nằm trong ngưỡng `auto` của policy; có thông báo, cửa sổ trì hoãn (tuỳ chọn) và cửa sổ hoàn tác | Duyệt CR ngoài ngưỡng, R3, R4; theo dõi, hoàn tác khi cần | Điều kiện ở mục 9.3 (ví dụ đã chạy L1 đủ lâu với tỷ lệ chấp nhận đạt ngưỡng) |
| L3 | Tự chạy playbook | Như L2 + chạy trọn playbook đã được bật cho L3 (nhiều bước, ví dụ chặn chi tiêu bất thường, xoay creative), mỗi bước vẫn qua Policy | Duyệt R3, R4; xem lại playbook run | Đã chạy L2 ổn định, playbook đã qua thử trên ad account thử |

Quy tắc chung (bất biến, không cấu hình được):

- **R3 và R4 không bao giờ tự thực thi** ở bất kỳ mức nào.
- Bật đối tượng sang `ACTIVE` (bắt đầu tiêu tiền) luôn cần người duyệt, kể cả L3.
- Mọi hành động vẫn đi qua CR, Policy, audit. Kill switch và circuit breaker luôn thắng mức tự chủ.
- **Mức tự chủ hiệu lực** = nhỏ nhất của: mức hệ thống tối đa (theo giai đoạn đã mở), mức của khách, mức của ad account, mức tối đa của playbook; giảm về L0 nếu dữ liệu không tươi, breaker mở hoặc kill switch bật.
- **Hành động bảo vệ** (giảm chi: tạm dừng, giảm ngân sách) được phép tự động dễ hơn **hành động tăng chi** (tăng ngân sách, mở rộng, bật lại). Policy có ngưỡng riêng cho hai chiều.

**Đối chiếu với ba chế độ thường gặp (v2.2):**

| Chế độ trong checklist | Mức trong spec | Ghi chú |
|---|---|---|
| Chỉ đọc (chỉ báo cáo) | L0 | Mặc định khi onboarding (FR-1.7) |
| Copilot (đề xuất, người duyệt từng việc) | L1 | Tenant có thể chọn ngay khi KPI và audit onboarding xong |
| Tự động trong ngưỡng | L2 (một hành động) và L3 (cả playbook) | Chỉ sau điều kiện 9.3; trần tự áp dụng 10% (D2); R3/R4 không bao giờ tự động |

**Ánh xạ 4 bậc trong danh sách A9 (v2.3):** bậc 1 chỉ đọc = L0; bậc 2 đề xuất/copilot = L1; bậc 3 tự động trong ngưỡng = L2; bậc 4 tự động rộng hơn (chạy trọn playbook) = L3. Bậc 4 **không** nới trần 10% (D2) và không cho tự làm R3/R4. Nâng bậc cần Trust Score đạt (4.7.8) cộng các điều kiện 9.3; hạ bậc tự động theo FR-7.3, CB-05, CB-11.

Nới mức luôn theo từng ad account và từng loại hành động, có Admin duyệt; hạ mức có hiệu lực ngay.

| Mã | Yêu cầu |
|---|---|
| FR-7.1 | Cấu hình mức tự chủ theo khách và theo ad account, có lịch sử thay đổi, người đổi, lý do; hạ mức có hiệu lực ngay, nâng mức cần Admin và kiểm điều kiện mục 9.3 |
| FR-7.2 | Cấu hình theo playbook: bật/tắt, mức tối đa, tham số, khung giờ chạy |
| FR-7.3 | Tự hạ mức: khi tỷ lệ rollback hoặc tỷ lệ bị hoàn tác vượt ngưỡng (MĐ 20% trong 7 ngày, cần duyệt) thì tự hạ về L1 và báo Admin |
| FR-7.4 | Chế độ "chạy thử" (shadow) cho L2/L3: agent ghi lại hành động *sẽ làm* mà không thực thi, để so với quyết định của người trước khi bật thật |

#### 4.7.2 Vòng lặp agent

```mermaid
flowchart TB
  O[1. Quan sát<br/>sync nóng/lạnh, sự kiện] --> D[2. Chẩn đoán<br/>luật + thống kê + LLM diễn giải]
  D --> P[3. Đề xuất<br/>hành động có cấu trúc]
  P --> C[4. Kiểm policy<br/>rủi ro, trần, giờ cấm, quota, xung đột]
  C -->|cần duyệt| H[Người duyệt]
  C -->|tự duyệt L2/L3| W[Cửa sổ trì hoãn]
  H --> E
  W --> E[5. Thực thi<br/>Temporal + MetaGateway]
  E --> V[6. Xác minh<br/>đọc lại giá trị thực]
  V --> M[7. Theo dõi 24-72 giờ<br/>chỉ số bảo vệ]
  M -->|xấu đi vượt ngưỡng| R[8. Tự rollback / báo người]
  M -->|ổn| K[Kết thúc + học từ kết quả]
  R --> K
```

| Bước | Mô tả | Yêu cầu |
|---|---|---|
| 1. Quan sát | Kích hoạt theo lịch (sau mỗi vòng sync nóng) hoặc sự kiện (cảnh báo mới, webhook ad bị từ chối, sync lạnh xong) | FR-7.5: chỉ chạy khi dữ liệu tươi; ghi `meta_agent_runs` |
| 2. Chẩn đoán | Luật tất định và thống kê xác định vấn đề + nguyên nhân khả dĩ (ví dụ chi tăng do CPM tăng hay do ngân sách bị sửa tay). LLM chỉ viết diễn giải | FR-7.6: mỗi chẩn đoán có dẫn chứng; LLM không được thêm số |
| 3. Đề xuất | Chọn playbook phù hợp, tính hành động cụ thể bằng code | FR-7.7: đầu ra theo schema hành động; idempotency key |
| 4. Kiểm policy | Policy Engine quyết định ALLOW_AUTO / cần duyệt / DENY | FR-7.8: kết quả và lý do lưu vào CR |
| 5. Thực thi | Temporal; tôn trọng 30 giây/đối tượng, quota, giờ cấm | FR-7.9: tiền điều kiện; E_CONFLICT thì dừng |
| 6. Xác minh | Đọc lại từ Meta; khác kỳ vọng → FAILED/PARTIAL + cảnh báo | FR-7.10 |
| 7. Theo dõi | Cửa sổ theo dõi theo loại hành động (MĐ: thay đổi ngân sách 24 giờ, tạm dừng 24 giờ, xoay creative 72 giờ, phân bổ 48 giờ, cần duyệt); so chỉ số bảo vệ với baseline trước thay đổi | FR-7.11: lưu `meta_change_verifications` theo mốc (ví dụ 6/24/48/72 giờ) |
| 8. Tự rollback | Nếu chỉ số bảo vệ xấu đi vượt ngưỡng **và** đủ dữ liệu → tạo CR rollback (mục 4.8.4); nếu thay đổi gốc do người duyệt thì chỉ đề xuất rollback, không tự làm | FR-7.12: tối đa 1 lần tự rollback mỗi đối tượng trong cửa sổ khoá (MĐ 72 giờ); sau rollback đối tượng bị khoá với agent và báo người |

**Chỉ số bảo vệ (guardrail)** theo loại hành động, MĐ đề xuất, cần duyệt:

| Hành động | Chỉ số bảo vệ | Điều kiện tự rollback |
|---|---|---|
| Tăng ngân sách | CPA/CPL (hoặc CPQL ở GĐ4) | Tăng > 25% so baseline 7 ngày khi đã chi ≥ 1× CPA mục tiêu sau thay đổi |
| Giảm ngân sách | Số kết quả/ngày | Giảm > 40% mà CPA không cải thiện |
| Tạm dừng ad set | Tổng kết quả của campaign | Giảm > 30% và CPA campaign xấu đi |
| Xoay creative | CTR, CPA của ad set | CTR thấp hơn creative cũ > 20% sau tối thiểu impressions |
| Phân bổ ngân sách | CPA tổng của nhóm | Xấu đi > 15% so baseline |

#### 4.7.3 Thư viện playbook

Mỗi playbook có: mã, phiên bản, kích hoạt, điều kiện chẩn đoán, hành động, mức rủi ro dự kiến, mức tự chủ tối đa MĐ, chỉ số bảo vệ, hoàn tác, giới hạn chạy. Mọi ngưỡng là tham số (Phụ lục A), MĐ đề xuất, cần duyệt.

| Mã | Playbook | Kích hoạt | Hành động | Rủi ro | Mức tối đa MĐ |
|---|---|---|---|---|---|
| PB-01 | Chặn chi tiêu bất thường | Chi tiêu trong ngày vượt đường cong bình thường theo ngưỡng, hoặc vượt X% trần ngày khách trước giờ Y | (1) Cảnh báo Critical ngay; (2) chẩn đoán nguyên nhân (sửa tay, CPM tăng, ad set mới); (3) nếu chi vượt trần cứng ngày của khách: tạm dừng campaign/ad set gây chi theo thứ tự chi nhiều nhất cho tới khi về dưới trần | R2 (bảo vệ) | L3 |
| PB-02 | Tạm dừng ad set đốt tiền không ra lead | Ad set chi ≥ k × CPL/CPA mục tiêu, 0 kết quả, qua thời gian tối thiểu từ khi bắt đầu | Tạm dừng ad set (không phải ad set cuối của campaign) | R2 (bảo vệ) | L2 |
| PB-03 | Xoay creative mệt | Điểm fatigue ≥ ngưỡng | Tạm dừng ad mệt, bật creative dự phòng đã duyệt (nếu có, bật = ACTIVE nên cần duyệt) hoặc tạo việc cho đội creative | R2 (tạm dừng), R3 (bật mới) | L2 cho tạm dừng; bật cần duyệt |
| PB-04 | Dồn ngân sách sang ad set tốt | Chênh lệch hiệu quả giữa ad set đủ lớn, đủ dữ liệu | CR gộp: giảm nhóm kém, tăng nhóm tốt, tổng không đổi, mỗi đối tượng ≤ 10%/ngày nếu muốn tự áp dụng | R2 nếu trong ngưỡng, R3 nếu vượt | L2 |
| PB-05 | Xử lý ad bị từ chối | Webhook/sync phát hiện ad bị từ chối hoặc hạn chế | Thông báo AM/media buyer kèm lý do Meta trả về; LLM gợi ý bản sửa nội dung (nháp, lọc prompt injection); tạo CR sửa nội dung ở trạng thái chờ duyệt, bản sửa phải qua pre-flight (4.10.1); **tối đa `ad_rejection.max_resubmits_per_ad` lần gửi lại mỗi ad (MĐ 2, cần duyệt)**, cách nhau ít nhất `ad_rejection.min_hours_between_resubmits`, quá số lần thì khoá ad với agent và chuyển cho người; kháng nghị do người làm | R1 (nháp), R3 (sửa ad đang chạy) | L1 |
| PB-06 | Ngân sách cạn sớm | Pacing trong ngày cho thấy đối tượng tốt sẽ hết ngân sách trước giờ Z | Đề xuất tăng ngân sách trong ngưỡng | R2/R3 (tăng chi) | L1 (MĐ không tự tăng chi) |
| PB-07 | Sự cố đo lường | Pixel/CAPI ngừng sự kiện, lead CRM về 0 trong khi chi vẫn chạy | Cảnh báo Critical; **đóng băng tự động hoá tối ưu** của ad account (vì dữ liệu kết quả sai) | R0 | L3 |
| PB-08 | Tài khoản/thanh toán/token có vấn đề | Webhook vận hành, lỗi `E_AUTH` | Cảnh báo, mở breaker ghi cho ad account, hướng dẫn xử lý | R0 | L3 |
| PB-09 | Tần suất cao | Tần suất vượt ngưỡng theo mục tiêu | Đề xuất mở rộng audience hoặc xoay creative | R2/R3 | L1 |
| PB-10 | Audit onboarding/định kỳ | Kết nối mới / lịch tuần | Chạy M5, gửi báo cáo, sinh đề xuất cho phát hiện tự sửa được | R0 | L3 |
| PB-11 | Chất lượng lead thấp (GĐ4) | CPQL (lead điểm ≥ 80) vượt mục tiêu dù CPL đạt | Đề xuất chuyển ngân sách theo CPQL, đổi form/audience | R2/R3 | L1 |
| PB-12 | Gom cấu trúc (v2.2) | AUD-25 | Đề xuất gom ad set, cấu trúc đích, ước tính kết quả/tuần sau gom; lên lịch vào đợt thay đổi (FR-7.27) | R3 | L1 (chỉ đề xuất) |
| PB-13 | CPL/CPQL vượt ngưỡng nhiều lần liên tiếp (v2.2) | CPL (GĐ1–3) hoặc CPQL (GĐ4) > `consecutive_breach.threshold_pct` so mục tiêu trong `consecutive_breach.checks` lần kiểm liên tiếp (MĐ 2, theo nguồn tham khảo, cần duyệt), đủ dữ liệu tối thiểu | Cảnh báo + **đề xuất tạm dừng và rà soát** (chờ duyệt). Việc tạm dừng có được tự áp dụng hay không còn là câu hỏi mở (10.2.2 câu 22), nên MĐ chỉ đề xuất | R2 | L1 |
| PB-14 | Scale theo bậc (v2.2) | Đối tượng tốt ổn định, không ở learning, CRM xác nhận (FR-6.12) | Tăng ngân sách từng bậc ≤ 10% (D2), bậc sau cách bậc trước ≥ `scaling.min_days_between_steps` ngày (MĐ 3, cần duyệt), dừng khi chỉ số bảo vệ xấu đi hoặc chạm `spend_increase_guard` | R2 | L1 (MĐ); L2 khi đạt 9.3 |
| PB-15 | Boost bài organic tốt (v2.4) | Bài xếp hạng tốt (FR-18.18), Compliance PASS còn hiệu lực, claim còn hạn, kênh khoẻ | Đề xuất tạo ad nháp `PAUSED` từ bài (R1), người bật `ACTIVE` (R3); ngân sách theo ma trận R, trần 10% (D2), trần cứng | R1 → R3 | L1 |

Giới hạn chung cho playbook: tối đa số lần chạy/ngày mỗi ad account, tối đa số đối tượng bị tác động/lần (`max_objects_per_request`), tối đa tổng % ngân sách bị dịch chuyển/ngày.

#### 4.7.4 Lịch chạy và chống chạy trùng

| Mã | Yêu cầu |
|---|---|
| FR-7.13 | Lịch: vòng nóng sau mỗi lần sync nóng; vòng ngày sau sync lạnh (chẩn đoán đầy đủ, đề xuất, báo cáo ngày); audit tuần; sự kiện chạy ngay. Tất cả theo múi giờ ad account |
| FR-7.14 | Chạy bằng Temporal Schedules hoặc `ptt_jobs` + timer hiện có (chọn một, khuyến nghị Temporal cho workflow nhiều bước, `ptt_jobs` cho job đơn) |
| FR-7.15 | Chống trùng 3 lớp: (1) workflow ID tất định `agent:{ad_account}:{playbook}:{khung thời gian}`; (2) khoá advisory Postgres theo `(ad_account, playbook)`; (3) idempotency key của CR và "một CR đang mở mỗi đối tượng" |
| FR-7.16 | Thời gian chạy tối đa mỗi vòng (MĐ 5 phút); quá hạn thì huỷ, ghi lỗi, không để vòng sau chồng lên |
| FR-7.32 | **Dừng và chuyển cho người (handoff, v2.2):** khi thiếu dữ liệu (độ tươi vượt ngưỡng, CRM mất kết nối, trường bắt buộc rỗng), lỗi API lặp lại, chạm rate limit/quota, breaker mở hoặc kết quả mâu thuẫn, agent dừng vòng hiện tại cho đối tượng liên quan, không đoán, tạo **việc chuyển giao** (`meta_handoffs`: lý do, dữ liệu thiếu, đề xuất bước tiếp) gửi in-app + Zalo cho người phụ trách; CR tự động đang chờ chuyển ON_HOLD |
| FR-7.17 | Giờ cấm: agent vẫn quan sát và cảnh báo, nhưng CR tự động chuyển ON_HOLD tới khi hết giờ cấm (trừ PB-01 khi vượt trần cứng, nếu policy cho phép) |

#### 4.7.5 Xử lý xung đột với chỉnh sửa tay của media buyer

| Mã | Yêu cầu |
|---|---|
| FR-7.18 | **Phát hiện chỉnh tay:** thay đổi qua RNOSAI có CR; thay đổi trên Ads Manager phát hiện qua snapshot (FR-2.5). Nhật ký hoạt động của ad account qua API (nếu có) để biết ai sửa: cần kiểm |
| FR-7.19 | **Thời gian nhường:** đối tượng vừa bị người sửa thì agent không tạo CR tự động trên nó trong thời gian nhường (MĐ 24 giờ, cần duyệt); chỉ đề xuất |
| FR-7.20 | **Ghim (pin):** media buyer ghim đối tượng/campaign "agent không đụng" có hạn hoặc vô hạn; agent vẫn cảnh báo |
| FR-7.21 | **Tiền điều kiện khi thực thi:** giá trị hiện tại khác giá trị kỳ vọng → `E_CONFLICT`, không ghi, báo người tạo |
| FR-7.22 | **Người luôn thắng:** CR của người có ưu tiên hơn CR của agent trên cùng đối tượng; CR agent đang chờ bị huỷ khi người tạo CR mới trên đối tượng đó |
| FR-7.23 | **Không giằng co:** nếu người hoàn tác một thay đổi của agent, agent không làm lại hành động đó trên đối tượng trong thời gian khoá (MĐ 7 ngày) và ghi là phản hồi tiêu cực |

#### 4.7.6 Thông báo và cửa sổ hoàn tác

- **L2/L3 trước thực thi (tuỳ chọn theo loại):** gửi "Agent sẽ làm X lúc HH:MM" và chờ cửa sổ trì hoãn (MĐ 15 phút cho hành động không khẩn, 0 phút cho PB-01/PB-07, cần duyệt). Người bấm Huỷ thì CR → CANCELLED.
- **Sau thực thi:** gửi "Agent đã làm X, lý do, dẫn chứng, nút Hoàn tác (còn hiệu lực tới HH:MM)". Cửa sổ hoàn tác MĐ 24 giờ, cần duyệt. Hoàn tác 1 chạm tạo CR rollback được ưu tiên.
- **Digest:** cuối ngày tổng hợp mọi việc agent đã làm theo khách.

#### 4.7.7 Learning phase và kỷ luật chỉnh sửa [MỚI v2.2]

**Điều đã kiểm trên tài liệu chính thức của Meta (Phụ lục E):**

- Ad set thường thoát learning sau **khoảng 50 kết quả trong tuần sau lần sửa lớn (significant edit) cuối**. "Learning limited" là khi ad set khó đạt khoảng 50 sự kiện tối ưu trong tuần sau lần sửa lớn cuối. Đây là mức xấp xỉ, không phải công tắc cứng.
- Thay đổi lớn làm ad set học lại: mọi thay đổi targeting, creative, sự kiện tối ưu; thêm ad mới vào ad set; tạm dừng ad set từ 7 ngày trở lên; đổi chiến lược giá thầu.
- Thay đổi **có thể** làm học lại tuỳ độ lớn: ngân sách, giới hạn chi tiêu của ad set, mức bid/cost goal/ROAS goal. Meta **không nêu ngưỡng %** (chỉ ví dụ 100 → 101 USD khó làm học lại, 100 → 1.000 USD có thể làm học lại).
- API: trường `learning_stage_info` của ad set có `status` (`LEARNING`, `SUCCESS`, `FAIL`), `conversions` (từ lần sửa lớn cuối), `last_sig_edit_ts`. Chỉ trả cho ad set đang chạy, không có cho Dynamic Creative, không phải ad account nào cũng có.
- Con số "quá 20% sẽ reset learning" và "scale 15–25% mỗi vài ngày" là của **nguồn bên thứ ba** (Phụ lục F), không thấy trong tài liệu Meta. Spec coi ngân sách thay đổi > `learning.budget_change_significant_pct` (MĐ 20, theo nguồn tham khảo, cần duyệt) là "có nguy cơ học lại". Trần tự áp dụng vẫn là **10% (D2)**, thấp hơn mức này.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-7.24 | Đọc `learning_stage_info` (status, conversions, last_sig_edit_ts) trong sync cấu trúc, lưu vào `meta_entities` (`learning_status`, `learning_conversions`, `last_significant_edit_at`) và lịch sử trong `meta_entity_snapshots`. Trường không có thì ghi `UNKNOWN`, **không coi là đã thoát learning** | [MỚI] |
| FR-7.25 | Phân loại hành động: "thay đổi lớn" (targeting, creative, sự kiện tối ưu, thêm ad, đổi bid strategy, tạm dừng ≥ 7 ngày rồi bật lại) và "có nguy cơ học lại" (ngân sách > `learning.budget_change_significant_pct`, đổi bid/cost goal, đổi spending limit). Policy Engine gắn nhãn này vào CR và thông báo | [MỚI] |
| FR-7.26 | **Luật "không sửa":** ad set đang `LEARNING` (hoặc mới có thay đổi lớn trong `learning.cooldown_days_after_significant_edit`, MĐ 7, cần duyệt) thì agent không tạo CR tối ưu (tăng/giảm ngân sách, xoay creative, đổi targeting). Ngoại lệ: hành động bảo vệ khi có cảnh báo Critical (PB-01 chặn chi, PB-07 sự cố đo lường, AUD-27 sai địa lý, vượt trần cứng) | [MỚI] |
| FR-7.27 | **Gom thay đổi theo đợt:** thay đổi không khẩn của một ad account được xếp vào đợt (`meta_change_batches`), tối đa `change_batching.max_batches_per_week` đợt/tuần (MĐ 2, cần duyệt) vào ngày giờ cấu hình (`change_batching.preferred_days`); mỗi đợt gom mọi thay đổi trên cùng ad set vào một lần để chỉ tính một lần học lại | [MỚI] |
| FR-7.28 | **Scale theo bậc:** tăng ngân sách mỗi bậc ≤ 10% (D2, tự áp dụng) hoặc theo ngưỡng R (cần duyệt); hai bậc trên cùng đối tượng cách nhau ≥ `scaling.min_days_between_steps` (MĐ 3, cần duyệt); không scale khi ad set đang learning hoặc dữ liệu CRM mâu thuẫn (FR-6.12). PB-14 thực hiện | [MỚI] |
| FR-7.29 | Ad set `FAIL` (learning limited) kéo dài > `learning.limited_alert_days` → AUD-08 + chạy PB-12 ở chế độ đề xuất (sửa nhỏ ở v2.3): gợi ý gộp ad set có audience/mục tiêu giống nhau, mở rộng audience, đổi sự kiện tối ưu phổ biến hơn, tăng ngân sách theo bậc ≤ 10%; không tự làm | [MỚI] |
| FR-7.30 | Thông báo CR có nhãn "sẽ làm ad set học lại" ghi rõ hậu quả (chi phí/kết quả có thể kém ổn định trong thời gian học) và đếm số lần học lại của ad set trong 30 ngày | [MỚI] |
| FR-7.31 | Tham số learning là cấu hình theo tenant/ad account (Phụ lục A `learning`, `change_batching`, `scaling`); không cấp nào được nới trần 10% (D2) | [MỚI] |

**Dữ liệu:** `meta_agent_runs`, `meta_playbooks` (cấu hình), `meta_playbook_runs`, `meta_object_pins`, `meta_change_verifications`, `meta_ad_account_settings`.

**Nghiệm thu:**

- Ở L2, CR trong ngưỡng được tự thực thi, có thông báo và hoàn tác được; CR ngoài ngưỡng luôn chờ duyệt (test theo bảng ranh giới).
- Không có 2 CR tự động cùng lúc trên một đối tượng (test đồng thời).
- Đối tượng vừa chỉnh tay không bị agent tự sửa trong thời gian nhường.
- Tự rollback kích hoạt đúng trên kịch bản dựng sẵn và không lặp quá 1 lần/đối tượng/cửa sổ khoá.
- Chế độ shadow ghi đủ hành động dự kiến để so với quyết định thật.

#### 4.7.8 Trust Score và khoá ghi [MỚI v2.3]

**Trust Score** là điểm tin cậy của agent theo **ad account × loại hành động**, tính bằng code mỗi ngày, dùng làm điều kiện nâng mức tự chủ (9.3). Không dùng LLM.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-7.33 | Thành phần: (a) tỷ lệ chấp nhận đề xuất (FR-6.7) trong `trust_score.window_days`; (b) **tỷ lệ cải thiện sau 72 giờ**: phần các thay đổi đã áp dụng mà chỉ số chính sau 72 giờ không xấu hơn trước quá `trust_score.worsen_tolerance_pct`, có hiệu chỉnh mùa vụ (FR-4.13); (c) tỷ lệ hoàn tác/rollback. Mỗi thành phần kèm cỡ mẫu | [MỚI] |
| FR-7.34 | **Chỉ nâng mức** khi đồng thời: (a) ≥ `trust_score.min_acceptance_rate`, (b) ≥ `trust_score.min_improvement_72h_rate`, (c) ≤ ngưỡng rollback 9.3, và số quyết định ≥ `trust_score.min_decisions`. Mọi ngưỡng là tham số (MĐ để trống, anh đặt); Admin vẫn phải duyệt nâng mức | [MỚI] |
| FR-7.35 | Thành phần (b) dựa trên so trước/sau nên là **chỉ báo yếu** (FR-6.11): chỉ dùng để chặn hoặc cho phép nâng mức, không dùng để nói agent "tạo ra" kết quả; kết luận nhân quả cần holdout (FR-6.13) | [MỚI] |
| FR-7.36 | **Khoá ghi khi xấu đi liên tiếp (CB-11):** hai thay đổi do agent thực hiện **liên tiếp** trên cùng ad account (và cùng loại hành động) đều bị đánh giá "làm xấu đi" sau 72 giờ → tự khoá ghi của agent cho ad account đó (về L1), báo in-app + Zalo; chỉ Admin mở lại sau khi xem | [MỚI] |
| FR-7.37 | "Làm xấu đi" = chỉ số chính (CPQL, CPA hoặc CPL theo KPI khách) xấu hơn mức trước thay đổi quá `write_lock.worsen_threshold_pct` với dữ liệu tối thiểu `write_lock.min_results`; thay đổi bị nhiễu (người sửa tay cùng lúc, sự cố tracking, breaker khác) không được tính | [MỚI] |
| FR-7.38 | Trust Score, các thành phần và lịch sử khoá hiển thị ở ops-web; portal khách chỉ thấy tóm tắt nếu tenant bật | [MỚI] |

**Dữ liệu:** `meta_trust_scores`, `meta_change_verifications` (kết quả 72 giờ).

**Nghiệm thu:** AC-30 (mục 8).

#### 4.7.9 Shadow mode và backtest [MỚI v2.3]

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-7.39 | **Ghi dữ liệu nền từ GĐ1 (chỉ đọc):** lưu ảnh chụp ngày của cấu trúc, ngân sách, trạng thái, insights (đã có `meta_entity_snapshots`, insights lưu trữ) và **nhật ký quyết định của người** (thay đổi tay phát hiện qua sync, FR-2.5: ai đổi gì, khi nào, trước/sau) vào `meta_human_decisions`; đây là dữ liệu để so shadow và backtest sau này. Không gọi ghi Meta, không LLM | [MỚI] |
| FR-7.40 | **So shadow:** từ GĐ2, mỗi hành động agent "sẽ làm" (FR-7.4) được ghép với quyết định thật của media buyer trên cùng đối tượng trong cửa sổ `shadow.match_window_hours`; chỉ số: tỷ lệ trùng hướng, tỷ lệ agent đề xuất mà người không làm, người làm mà agent không đề xuất, kết quả sau 72 giờ của nhánh người đã làm | [MỚI] |
| FR-7.41 | **Backtest:** trước khi bật một luật/playbook ở L2 trở lên, chạy luật trên dữ liệu lịch sử (`backtest.min_history_days`, MĐ để trống, anh đặt) bằng cùng code production; báo cáo số lần kích hoạt, tỷ lệ báo nhầm (so với quyết định người và kết quả thật), số thay đổi dự kiến vượt trần, tác động mô phỏng có ghi rõ giả định | [MỚI] |
| FR-7.42 | **Ngưỡng đạt:** luật/playbook chỉ được bật khi backtest đạt `backtest.min_agreement_rate`, `backtest.max_false_positive_rate`, không có trường hợp vượt trần 10% hay vượt hard cap, và shadow đạt `shadow.min_agreement_rate` trong `shadow.min_days`. Mọi ngưỡng là tham số (MĐ để trống, anh đặt). Mô phỏng kết quả trên dữ liệu lịch sử là chỉ báo yếu (không biết phản ứng thật của Meta) | [MỚI] |

**Dữ liệu:** `meta_human_decisions`, `meta_shadow_actions`, `meta_backtest_runs`.

**Nghiệm thu:** AC-31 (mục 8).

#### 4.7.10 Bộ nhớ theo khách và vòng học [MỚI v2.3]

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-7.43 | Mở rộng `meta_client_context` (3.6): mục tiêu kinh doanh và KPI, **từ cấm** của khách (liên kết từ điển pre-flight FR-10.10), **mùa vụ** (liên kết lịch FR-4.13), **thử nghiệm đã chạy** và kết quả (đọc `meta_experiments`), quyết định quan trọng và lý do; không chứa PII; có `retention_until` | [MỚI] |
| FR-7.44 | Bộ nhớ có phiên bản; mỗi mục ghi người tạo, nguồn (người nhập, hệ thống tính), ngày; LLM chỉ đọc bộ nhớ, không tự ghi (ghi qua form hoặc job tất định) | [MỚI] |
| FR-7.45 | **Học từ chấp nhận/từ chối chỉ để xếp hạng:** mô hình xếp hạng đề xuất (đặc trưng: loại đề xuất, đối tượng, mức tin cậy, lý do từ chối trước đó) chỉ đổi **thứ tự hiển thị và ưu tiên**; không đổi ngưỡng, tham số, policy, mức tự chủ, quyết định Policy Engine (FR-6.8) | [MỚI] |
| FR-7.46 | **Cách ly tenant:** bộ nhớ và mô hình xếp hạng tính riêng theo tenant (RLS 3.13); không dùng dữ liệu tenant này để học hay xếp hạng cho tenant khác | [MỚI] |
| FR-7.47 | Khách/Admin tenant xem, sửa, xoá bộ nhớ; xoá có audit | [MỚI] |

**Dữ liệu:** `meta_client_context` (mở rộng), `meta_recommendation_rank_features`.

**Nghiệm thu:** AC-32 (mục 8).

### 4.8 M8 – ChangeRequest, duyệt, thực thi, rollback [NÂNG CẤP]

**Mục tiêu:** một đường ghi duy nhất, an toàn, kiểm được, hoàn tác được.

#### 4.8.1 Yêu cầu

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-8.1 | Mọi lệnh ghi lên Meta đi qua CR; LLM không gọi ghi; không có endpoint nào gọi MetaGateway ghi mà không có CR ở trạng thái hợp lệ | [NÂNG CẤP] |
| FR-8.2 | Mở rộng `campaign_write_requests`: cấp đối tượng (campaign/adset/ad/audience), nhiều đối tượng, nguồn (người/agent/playbook), mức rủi ro, mức tự chủ, policy evaluation, idempotency, tiền điều kiện, `execute_after`, `undo_until`, `parent_cr_id`, trạng thái mới | [NÂNG CẤP] |
| FR-8.3 | Duyệt theo mức: R2 media buyer (hoặc tự duyệt nếu L2 và thay đổi ngân sách ≤ 10%), R3 media buyer + Approver, R4 Approver + Admin tenant xác nhận 2 bước (2 người khác nhau, người tạo không tự duyệt). Người duyệt xác định theo **vai trò RBAC do tenant tự gán** (D6), không gán cứng | [NÂNG CẤP] |
| FR-8.10 | Tenant chưa có đủ người mang vai trò Approver và Admin thì không bật được ghi (GĐ3) và không lên L2; CR cần duyệt mà không có người duyệt hợp lệ thì báo Admin tenant | [MỚI] |
| FR-8.4 | Duyệt: Approve / Sửa & Approve (sửa thì kiểm policy lại) / Reject (bắt buộc lý do); SLA và EXPIRED như mục 3.8 | [NÂNG CẤP] |
| FR-8.5 | Thực thi ghi thật cho: `daily_budget` (có), `lifetime_budget`, `status` (PAUSED/ACTIVE) cho campaign/ad set/ad, `name`, URL tags, tạo campaign/ad set/ad (luôn PAUSED), sửa creative/copy (tạo creative mới + gán), audience | [NÂNG CẤP] (hiện chỉ `daily_budget`) |
| FR-8.6 | Giữ cổng stub/pilot hiện có như một lớp chặn thêm ở giai đoạn đầu GĐ3 | [ĐÃ CÓ] |
| FR-8.7 | Xác minh sau thực thi bằng đọc lại; kết quả SUCCESS/PARTIAL/FAILED; lưu phản hồi Meta (đã lọc) | [MỚI] |
| FR-8.8 | Thông báo người tạo/người duyệt/AM theo kết quả | [NÂNG CẤP] |
| FR-8.9 | Thực thi hàng loạt chia lô, tôn trọng 100 request ghi/giây/ad account/app và 1 lần/30 giây/đối tượng (nguồn Meta) | [MỚI] |

#### 4.8.2 Mã hành động và mức rủi ro mặc định

Bảng chi tiết ở mục 4.9.2 (ma trận rủi ro).

#### 4.8.3 Đối tượng tạo mới

Mọi campaign/ad set/ad tạo mới luôn ở `PAUSED`; việc bật là một CR riêng mức R3 (FR-6.4 của v1, giữ nguyên và ép bằng code ở gateway: lệnh tạo có `status` khác `PAUSED` bị từ chối).

#### 4.8.4 Rollback (sửa mâu thuẫn v1)

- **Nguồn giá trị:** snapshot trước thay đổi trong CR (`old_value`) và `meta_entity_snapshots`.
- **Điều kiện hợp lệ:** đối tượng còn tồn tại; giá trị hiện tại trên Meta bằng giá trị sau thay đổi (nếu đã bị sửa tiếp thì rollback thành "đề xuất", cần người xem); không vi phạm trần ngân sách hiện tại.
- **Ngoại lệ có kiểm soát:** CR rollback **được miễn** luật `min_hours_between_edits` và giờ cấm (nếu policy cho phép, MĐ cho phép với rollback hành động tăng chi, cần duyệt), nhưng **không được miễn** giới hạn Meta 1 lần sửa/30 giây/đối tượng, quota, kill switch cấp toàn cục.
- **Mức rủi ro:** rollback của thay đổi do agent tự làm: theo mức của hành động đảo ngược, được tự thực thi nếu thay đổi gốc là tự động. Rollback của thay đổi người duyệt: cần người duyệt (cùng cấp).
- **AC-4 sửa lại:** yêu cầu rollback được đưa vào hàng đợi ≤ 1 phút sau khi bấm; thực thi xong ≤ thời gian cấu hình (MĐ 5 phút, cần duyệt) tính cả thời gian chờ đủ 30 giây kể từ lần sửa trước; giá trị sau rollback khớp snapshot.
- **Không rollback được:** xoá đối tượng (v2 không cho agent xoá; chỉ người, mức R4), thay đổi đã khiến ad set học lại (rollback không khôi phục trạng thái học, ghi rõ trong thông báo).

**Dữ liệu:** `campaign_write_requests` (mở rộng), `change_request_items` (khi nhiều đối tượng), `change_request_approvals`, `meta_policy_evaluations`, `meta_change_verifications`.

**Nghiệm thu:** AC-1, AC-2, AC-4 (mục 8). Test: tạo campaign có `status=ACTIVE` bị chặn; CR thiếu policy evaluation không thực thi được; trùng idempotency key trả CR cũ.

### 4.9 M9 – Quản lý rủi ro [MỚI]

**Mục tiêu:** agent tự động nhưng không thể gây chi tiêu sai vượt giới hạn anh đặt; mọi rủi ro (tiền, dữ liệu, bảo mật, chi phí LLM, quota Meta) có luật, có người chịu trách nhiệm, có dấu vết.

#### 4.9.1 Nguyên tắc

1. **Phòng thủ nhiều lớp:** Policy Engine (RNOSAI) → cổng pilot/stub (hiện có) → kill switch/breaker → giới hạn của Meta. Khi dùng Ads MCP, "agent controls/rules" của Meta là lớp chặn thứ hai, **không thay** Policy Engine.
2. **Mặc định từ chối:** hành động không có trong ma trận → DENY.
3. **Ngưỡng là tham số có phiên bản**, đổi policy là thao tác R4 (Approver + Admin tenant), có audit. Ngưỡng tự áp dụng 10% (D2) là giới hạn trên của nền tảng: tenant chỉ được đặt thấp hơn, không được nới.
4. **Kiểm lại ngay trước khi thực thi**, không tin kết quả kiểm lúc tạo CR.

#### 4.9.2 Ma trận rủi ro R0–R4 thống nhất

Sửa mâu thuẫn 10%/20% của v1 bằng cách tách hai khái niệm: **mức rủi ro** (quyết định ai duyệt) và **ngưỡng tự áp dụng** (quyết định CR R1/R2 nào được tự thực thi ở L2/L3). **Quyết định D2 (đã chốt):** tăng và giảm ngân sách đều được tự áp dụng **tối đa 10%**; vượt 10% thì phải duyệt theo ma trận R bên dưới. Các tham số khác vẫn là mặc định đề xuất:

| Tham số | Ý nghĩa | MĐ đề xuất, cần duyệt |
|---|---|---|
| `budget.r2_max_increase_pct` | Tăng ngân sách tối đa vẫn là R2 (vượt là R3) | 20 |
| `budget.r2_max_decrease_pct` | Giảm ngân sách tối đa vẫn là R2 | 50 |
| `budget.auto_max_increase_pct` | Tăng tối đa được tự áp dụng ở L2 (≤ `r2_max_increase_pct`) | **10 (đã chốt, D2)** |
| `budget.auto_max_decrease_pct` | Giảm tối đa được tự áp dụng ở L2 (≤ `r2_max_decrease_pct`) | **10 (đã chốt, D2)** |
| `budget.max_abs_change_per_day` | Tổng tiền thay đổi tối đa/ngày/ad account (tiền tệ ad account) | Cần anh đặt theo khách |

| Mức | Hành động (mã) | Người duyệt | Tự áp dụng ở L2/L3? |
|---|---|---|---|
| **R0 – Đọc** | Đọc insights, cấu trúc, báo cáo, audit, cảnh báo | Không | Luôn tự động |
| **R1 – Thấp** | Đổi tên (`rename`); tạo nháp campaign/ad set/ad `PAUSED` (`create_draft`); tạo custom audience từ website/engagement (`create_audience_rule`); tạo lookalike (`create_lookalike`); lưu nháp sửa nội dung ad (không áp dụng) | Media buyer (L1) | Có, nếu playbook cho phép |
| **R2 – Trung bình** | Giảm ngân sách ≤ `r2_max_decrease_pct`; tăng ngân sách ≤ `r2_max_increase_pct`; tạm dừng ad/ad set (`pause`); tạm dừng campaign trong PB-01/PB-07; phân bổ ngân sách tổng không đổi với mỗi đối tượng trong ngưỡng R2; thêm loại trừ audience; sửa URL tags (có thể làm ad bị duyệt lại: cần kiểm) | Media buyer | Có, chỉ khi thay đổi ngân sách ≤ 10% (tăng hoặc giảm, D2) và loại hành động có trong danh sách tự áp dụng của policy. Tạm dừng ad/ad set là hành động riêng, không tính theo %, chỉ tự áp dụng trong PB-01/PB-02/PB-07 nếu policy cho phép (xem câu hỏi mở 10.2) |
| **R3 – Cao** | Tăng ngân sách > `r2_max_increase_pct`; giảm > `r2_max_decrease_pct`; bật `ACTIVE` bất kỳ đối tượng; đổi targeting (ngoài thêm loại trừ); đổi sự kiện tối ưu, chiến lược giá thầu; sửa nội dung ad đang chạy; tạo A/B test; tải danh sách khách hàng (customer list) lên Meta | Media buyer + Approver | **Không bao giờ** |
| **R4 – Nghiêm trọng** | Thay đổi làm tổng chi dự kiến vượt trần tháng (chỉ khi đồng thời nâng trần); nâng trần ngân sách; đổi policy, đổi mức tự chủ lên L2/L3; thao tác hàng loạt > `max_objects_per_request`; xoá đối tượng (chỉ người, agent không có hành động xoá); tắt kill switch toàn cục | Approver + Admin, xác nhận 2 bước, 2 người khác nhau | **Không bao giờ** |

Quy tắc bổ sung:

- CR gộp nhiều đối tượng lấy mức rủi ro **cao nhất** của các mục, và xét thêm tổng tiền thay đổi.
- Hành động vi phạm trần cứng (ngày/tháng/khách) là **DENY**, không phải "cần duyệt", trừ khi CR đồng thời nâng trần (R4).
- Ví dụ quy đổi (theo D2 và tham số MĐ):
  - Tăng 8% hoặc giảm 8% → R2, **tự áp dụng được** ở L2.
  - Tăng đúng 10% hoặc giảm đúng 10% → R2, tự áp dụng được (ngưỡng là "tối đa 10%", tức ≤ 10%).
  - Tăng 15% → R2, cần media buyer duyệt. Tăng 25% → R3 (media buyer + Approver).
  - Giảm 15% hoặc giảm 40% → R2, cần media buyer duyệt. Giảm 60% → R3.
  - Phân bổ ngân sách (PB-04): nếu có bất kỳ đối tượng nào đổi > 10% thì cả CR gộp phải duyệt.
- Cách tính %: so với ngân sách hiện tại trên Meta tại thời điểm thực thi (tiền điều kiện), làm tròn theo đơn vị tiền tệ của ad account; nhiều lần thay đổi nhỏ trên cùng đối tượng trong 24 giờ được **cộng dồn** để không lách ngưỡng 10%.

**Hành động content (v2.4)** dùng chung ma trận R cho phần ghi lên Meta; việc duyệt nội dung trước khi đăng theo CA1–CA3 (4.17.5):

| Hành động content | Mức R | Ghi chú |
|---|---|---|
| Đăng/hẹn giờ bài đã duyệt đủ CA và PASS (`content_publish`) | Theo CA (không tự đăng nếu chưa duyệt) | `never_auto: content_publish_unreviewed` |
| Hẹn lại, huỷ bài chưa đăng (trong hàng đợi hoặc trên lịch Meta) | R1 | Người phụ trách; kill switch luôn được huỷ |
| Bật khai báo AI (`is_ai_generated=true`) | R1 | Tự động được |
| Ẩn/xoá comment | R2 | Chỉ người |
| Sửa caption bài đã đăng | R3 | Giống sửa nội dung ad đang chạy |
| **Gỡ bài đã đăng** (`post_delete`) | **R3** | Editor đề xuất, Approver duyệt; `never_auto` |
| Bỏ khai báo AI (`is_ai_generated=false`) | R3 | `never_auto: ai_disclosure_remove` |
| Boost bài thành ad | Theo ma trận R của ads (nháp R1, bật `ACTIVE` R3) | FR-18.19, PB-15; (v2.5) khách có SAC: thêm CA3 |
| (v2.5) Gỡ nhanh bài CA1 tự duyệt | R3 (rút gọn) | Approver/Admin bấm một lần là gỡ (người bấm là người duyệt, bắt buộc lý do); Editor bấm thì tạo CR R3 khẩn (FR-17.42) |
| (v2.5) Trả lời comment công khai nhóm (a) bằng mẫu đã duyệt | R1 | Tự gửi khi tenant bật (FR-18.34) |
| (v2.5) Trả lời comment nhóm (b), tin nhắn inbox | R2 | Người bấm gửi |
| (v2.5) Private reply | R2 | Luôn người bấm (`never_auto: private_reply_auto`) |
| (v2.5) Đổi targeting/creative campaign SAC | Theo ma trận R + CA3 | FR-10.21; ngân sách ±10% chỉ theo R |

#### 4.9.3 Trình tự kiểm của Policy Engine

1. Kill switch (toàn cục → khách → ad account → playbook → ghim đối tượng).
2. Circuit breaker của ad account và toàn cục.
3. Quyền: người/agent tạo có cap; khách nằm trong `staff-client-scope`.
4. Độ tươi dữ liệu (cho CR của agent).
5. Hành động có trong ma trận; đối tượng mới tạo phải `PAUSED`.
6. Tiền tệ khớp; trần ngân sách ngày/tháng/khách (gồm cả CR đang chờ thực thi).
7. Tốc độ thay đổi: `min_hours_between_edits`, số CR/ngày, tổng % ngân sách dịch chuyển/ngày, `max_abs_change_per_day`.
8. Giờ cấm theo múi giờ ad account.
9. Xung đột: ghim, thời gian nhường sau chỉnh tay, CR khác đang mở trên đối tượng.
10. Quota Meta còn đủ cho lệnh.
11. Learning phase (FR-7.26–FR-7.28): đối tượng đang học, cooldown, đợt thay đổi, bậc scale.
12. Guard tăng chi (FR-6.12, CB-09), sức khoẻ tài khoản (CB-08), pre-flight nội dung (FR-10.10–FR-10.16) cho hành động liên quan; mức tin cậy của đề xuất (FR-6.11).
13. Chấm mức rủi ro, quyết định tự áp dụng hay cần duyệt theo mức tự chủ hiệu lực.

Mỗi bước trả `PASS/FAIL/WARN` kèm `rule_id` và lời giải thích tiếng Việt cho người dùng (AC-2).

#### 4.9.4 Trần ngân sách và tiền tệ

| Mã | Yêu cầu |
|---|---|
| FR-9.1 | Trần theo cấp: ngày/ad account, tháng/ad account, ngày/khách, tháng/khách (tổng nhiều ad account), toàn agency (tuỳ chọn). Giá trị do anh/Approver đặt theo khách, **không có giá trị mặc định chung** |
| FR-9.2 | Kiểm theo tổng ngân sách đã cấu hình của đối tượng đang chạy + CR đang chờ, và theo chi tiêu thực tế luỹ kế (đường nóng) |
| FR-9.3 | Trần khai báo kèm tiền tệ; khác tiền tệ ad account → DENY (chưa quy đổi tự động) |
| FR-9.4 | Cảnh báo sớm khi chi luỹ kế tháng đạt các mốc (MĐ 80%, 95%, cần duyệt); chạm 100% trần cứng → PB-01 |
| FR-9.5 | Khách duyệt ngân sách trên portal (tuỳ chọn): thay đổi trần tháng của khách cần khách xác nhận nếu hợp đồng yêu cầu |

#### 4.9.4a Spend guardrails bổ sung [MỚI v2.2]

Năm nguyên tắc trong checklist đã có trong spec: ghi log mọi quyết định kèm lý do (FR-9.20–FR-9.22, FR-6.3); người duyệt hoặc ghi đè được (M8, FR-7.20–FR-7.22, hoàn tác 4.7.6); trần cứng (FR-9.1, nâng trần là R4, vi phạm là DENY); từ chối khi dữ liệu cũ (bước 4 của 4.9.3, `E_STALE_DATA`, CB-04); đo sau mỗi thay đổi (bước 6–7 của 4.7.2). Bổ sung:

| Mã | Yêu cầu |
|---|---|
| FR-9.27 | **Agent không bao giờ tự nâng trần** (ngày/tháng/khách/agency): hành động nâng trần không có trong danh sách hành động của agent; chỉ người tạo CR R4 |
| FR-9.28 | **Độ tươi theo loại hành động:** CR của agent bị từ chối (`E_STALE_DATA`) nếu dữ liệu dùng để quyết định cũ hơn `data_freshness.max_age_minutes_by_action` (MĐ: hành động bảo vệ 30 phút, thay đổi ngân sách 30 phút, cấu trúc/creative 24 giờ; cần duyệt). Mốc tính từ lần sync nóng/lạnh thành công cuối của đúng đối tượng |
| FR-9.29 | **Ngân sách campaign mới:** bật campaign nháp luôn là R3 (4.8.3); nếu ngân sách ngày dự kiến > `new_campaign.daily_budget_r4_threshold` (theo tiền tệ ad account, tenant đặt, không có mặc định chung) hoặc tổng ngân sách campaign mới trong ngày > ngưỡng thì nâng lên R4 (Approver + Admin) |
| FR-9.30 | **Ngưỡng nguồn tham khảo không áp dụng:** mức "không tăng quá 15% mỗi lần" trong nguồn tham khảo không dùng; trần tự áp dụng là 10% (D2). Mức "CPL vượt ngưỡng 2 lần liên tiếp thì tạm dừng" được dùng làm MĐ cho PB-13 nhưng chỉ ở dạng đề xuất chờ duyệt |

Danh sách campaign được bảo vệ dùng cơ chế ghim (FR-7.20) và kill switch K5; rollback theo 4.8.4.

#### 4.9.5 Tốc độ thay đổi và giờ cấm

- `min_hours_between_edits` theo đối tượng (MĐ 24 giờ cho ngân sách, cần duyệt; v1 đề xuất 48 giờ, giữ làm tuỳ chọn). Mục đích: giảm nguy cơ ad set học lại. Ngoại lệ: hành động bảo vệ của PB-01/PB-07, rollback.
- Giới hạn số CR tự động/ngày/ad account (MĐ 10) và tổng % ngân sách dịch chuyển/ngày (MĐ 30%), cần duyệt.
- **Giờ cấm** khai báo theo **múi giờ ad account** (v1 ghi "00:00–06:00" mà không nói múi giờ). MĐ đề xuất: 00:00–06:00 giờ ad account và ngoài giờ làm việc của người trực nếu không có người trực, cần duyệt. Trong giờ cấm: CR → ON_HOLD; trừ ngoại lệ trên.
- Luôn tôn trọng giới hạn Meta: sửa cùng đối tượng tối đa 1 lần/30 giây (mã 613, subcode 4841018). Gateway giữ dấu thời gian lần sửa cuối mỗi đối tượng.

#### 4.9.6 Quota và rate limit Meta

Theo nguồn Meta đã kiểm (Phụ lục E):

| Hạng mục | Limited access | Full access |
|---|---|---|
| Điểm tối đa theo ad account (đọc ≈1, ghi ≈3; chu kỳ giảm 300 giây) | 60 điểm, chặn 300 giây | 9.000 điểm, chặn 60 giây |
| Quota BUC `ads_management` mỗi giờ mỗi ad account | 300 + 40 × số ad đang chạy | 100.000 + 40 × số ad đang chạy |
| Ghi (tạo/sửa campaign, ad set, ad) | 100 request/giây/ad account/app | như bên trái |
| Sửa cùng đối tượng | 1 lần/30 giây (mã 613, subcode 4841018) | như bên trái |
| Insights | Giới hạn cấp app riêng (mã 4, subcode 1504022/1504039) | như bên trái |
| Lên Full access | 500 lệnh gọi Marketing API trong 15 ngày | — |

| Mã | Yêu cầu |
|---|---|
| FR-9.6 | Bộ đếm điểm theo ad account (cửa sổ 300 giây) trong gateway; không gửi lệnh nếu sẽ vượt |
| FR-9.7 | Đọc header báo mức dùng quota Meta trả về để hiệu chỉnh bộ đếm (tên và định dạng header: cần kiểm) |
| FR-9.8 | Hàng ưu tiên: (1) hành động bảo vệ và rollback, (2) đường nóng, (3) CR đã duyệt khác, (4) đường lạnh, audit, (5) backfill |
| FR-9.9 | Lỗi `80004`, mã `4`, `613`: backoff theo thời gian chặn, đưa lại hàng đợi, không retry dồn dập; vượt số lần → dead-letter + cảnh báo |
| FR-9.10 | Ở tier Limited: giới hạn số ad account trong đường nóng mỗi vòng, đo điểm thực tế từng vòng, cảnh báo khi > 70% quota (MĐ, cần duyệt) |
| FR-9.11 | Theo dõi tiến độ tới 500 lệnh gọi/15 ngày để nộp Full access |

#### 4.9.7 Circuit breaker

| Mã · Loại | Điều kiện mở (MĐ đề xuất, cần duyệt) | Tác động | Đóng lại |
|---|---|---|---|
| CB-01 · Lỗi Meta theo ad account | ≥ 5 lỗi ghi liên tiếp hoặc tỷ lệ lỗi ghi > 20% trong 15 phút; hoặc bất kỳ `E_AUTH` | Dừng mọi CR ghi của ad account (→ ON_HOLD), giảm đọc về đường nóng tối thiểu | Half-open sau 15 phút: thử 1 lệnh đọc + 1 lệnh ghi nhỏ an toàn; ổn thì đóng |
| CB-02 · Lỗi Meta toàn cục | ≥ 3 ad account mở breaker trong 15 phút, hoặc lỗi 5xx/timeout tăng vọt | Dừng ghi toàn hệ thống, báo Admin | Admin đóng tay hoặc half-open tự động |
| CB-03 · Chỉ số bất thường | Chi tiêu tăng vượt mức cực đoan (ví dụ z > 4) mà không rõ nguyên nhân; dữ liệu mâu thuẫn (lead nền tảng > 0 nhưng CRM = 0 kéo dài, hoặc ngược lại) | Dừng tự động hoá *tối ưu* (tăng chi, phân bổ), vẫn cho hành động bảo vệ | Khi chỉ số về bình thường N vòng hoặc người xác nhận |
| CB-04 · Dữ liệu cũ | Không sync nóng thành công quá ngưỡng | Agent về L0 cho ad account, tạo handoff (FR-7.32) | Khi sync lại bình thường |
| CB-05 · Hành vi agent | Tỷ lệ bị hoàn tác/rollback cao (FR-7.3), hoặc số CR agent/giờ vượt ngưỡng | Hạ về L1, báo Admin | Admin xem và nâng lại |
| CB-06 · Chi phí LLM | Chạm trần ngày/tháng | Tắt LLM, dùng mẫu câu | Sang kỳ mới hoặc Admin nâng trần |
| CB-07 · Ad bị từ chối tăng vọt (v2.2) | ≥ `ad_rejection.spike_count_24h` ad bị từ chối trong 24 giờ hoặc tỷ lệ ad bị từ chối > `ad_rejection.spike_rate_pct` ở một ad account | Dừng mọi CR tạo/sửa nội dung ad, bật ad mới, gửi lại ad bị từ chối của ad account; cảnh báo Critical; chuyển người rà soát nội dung và chính sách | Người phụ trách đóng sau khi rà soát |
| CB-08 · Sức khoẻ tài khoản (v2.2) | `account_status` khác ACTIVE (ví dụ DISABLED, UNSETTLED, PENDING_RISK_REVIEW, IN_GRACE_PERIOD), `disable_reason` khác NONE, hoặc lỗi thanh toán (M15) | Dừng mọi CR ghi của ad account (trừ đọc), cảnh báo Critical, hướng dẫn xử lý; PB-08 | Tự đóng khi trạng thái về ACTIVE và người xác nhận |
| CB-09 · Tăng chi liên tiếp (v2.2) | Số lần tăng ngân sách liên tiếp trên cùng đối tượng > `spend_increase_guard.max_consecutive_increases` (MĐ 3, cần duyệt) trong `spend_increase_guard.window_days`, hoặc tổng mức tăng trong cửa sổ > `spend_increase_guard.max_cumulative_increase_pct`, hoặc mô hình độc lập không xác nhận (FR-6.12) | Chặn tăng chi tự động trên đối tượng/ad account; mọi tăng chi tiếp theo cần người duyệt kèm lý do | Người duyệt đặt lại bộ đếm |
| CB-10 · Tín hiệu kém (v2.3) | Với ad account tối ưu sự kiện web: EMQ (`composite_score`) của sự kiện tối ưu < `signal_quality.emq_min_for_scale` hoặc độ phủ CAPI (`event_coverage`) < `signal_quality.coverage_min_for_scale_pct`; với sự kiện lead từ CRM: chỉ số phủ khoá khớp nội bộ (FR-16.5) < `signal_quality.internal_match_key_min_pct` (M16) | Chặn mọi CR **tăng chi** (tăng ngân sách, scale, mở rộng) của ad account; hành động bảo vệ vẫn chạy; tạo AUD-30/31 | Chỉ số trở lại trên ngưỡng trong `signal_quality.recover_days` ngày liên tiếp |
| CB-11 · Xấu đi liên tiếp (v2.3) | Hai thay đổi liên tiếp của agent trên cùng ad account bị đánh giá "làm xấu đi" sau 72 giờ (FR-7.36, FR-7.37) | Khoá ghi của agent cho ad account (về L1), báo in-app + Zalo | Admin mở lại tay sau khi xem |
| CB-12 · Đăng bài lỗi (v2.4) | ≥ `publishing.breaker_consecutive_failures` lần đăng lỗi liên tiếp trên một kênh, hoặc lỗi quyền/token, hoặc IG hết quota | Dừng đăng trên kênh đó, giữ bài trong hàng đợi, báo Editor/AM in-app + Zalo | Kết nối lại hoặc Admin đóng tay |

Mọi lần mở/đóng breaker được ghi audit và thông báo.

#### 4.9.8 Kill switch nhiều cấp

| Cấp | Phạm vi | Ai bật | Ai tắt |
|---|---|---|---|
| K0 | Toàn nền tảng (mọi lệnh ghi Meta của mọi tenant) | Quản trị nền tảng PTT, kỹ thuật trực | Quản trị nền tảng PTT (2 người) |
| K1 | Một tenant | Admin tenant, Approver của tenant; quản trị nền tảng PTT (khi có sự cố) | Admin tenant + Approver (R4); nếu PTT bật thì PTT tắt |
| K2 | Một khách | Admin tenant, Approver, AM của khách | Admin tenant hoặc Approver |
| K3 | Một ad account | Như K2, thêm media buyer phụ trách | Admin tenant, Approver |
| K4 | Một playbook (cả tenant hoặc theo khách) | Admin tenant, media buyer | Admin tenant |
| K5 | Một đối tượng (ghim) | Media buyer | Media buyer, Admin tenant |
| K6 (v2.4) | Đăng bài nội dung (theo tenant, khách hoặc kênh FB Page/IG) | Admin tenant, Approver, Editor, AM của khách | Admin tenant hoặc Approver |

Tên "Admin tenant", "Approver", "media buyer" là vai trò RBAC do từng tenant tự gán (D6).

Hành vi khi bật:

- CR mới của agent bị chặn; CR của người vẫn tạo được nhưng không thực thi (trừ K5 chỉ chặn agent).
- CR ở APPROVED/SCHEDULED/QUEUED → **ON_HOLD** (không tự huỷ); khi tắt kill switch phải kiểm policy lại trước khi chạy; CR ON_HOLD quá hạn (MĐ 24 giờ) → EXPIRED.
- CR đang EXECUTING: hoàn tất lệnh gọi nguyên tử hiện tại, **không** chạy bước tiếp theo của saga; trạng thái PARTIAL nếu dở dang.
- Đọc, cảnh báo, báo cáo vẫn chạy.
- (v2.4) K0, K1, K2, K6 dừng việc đăng bài trong phạm vi trong `publishing.kill_sla_seconds` (MĐ 60) và gọi API huỷ các bài đã đẩy lên lịch Meta; giới hạn ghi ở FR-18.13, FR-18.14. K3, K4, K5 không áp cho đăng bài.
- Bật qua: nút trên ops-web (luôn hiển thị), API có xác thực, biến môi trường khẩn cấp ở cấp K0 (cho trường hợp UI hỏng). Lệnh qua Slack (nếu tenant bật Slack) là tuỳ chọn, phải xác thực người gửi.
- Bắt buộc lý do; ghi audit; thông báo mọi người liên quan.
- Test định kỳ (MĐ hằng tháng) trên ad account thử.

#### 4.9.9 Bảo mật token

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-9.12 | Mã hoá AES-GCM token tại `client_channel_accounts.access_token_encrypted` | [ĐÃ CÓ] |
| FR-9.13 | Khoá mã hoá có phiên bản (`key_id`), job mã hoá lại khi xoay khoá; nơi giữ khoá (KMS đám mây hay file khoá trên VPS, quyền đọc) do anh chốt | [MỚI] |
| FR-9.14 | Xoay vòng token: system user token loại 60 ngày phải refresh trước hạn (đã có `token_refresh.py`); với loại không hết hạn, đặt lịch xoay thủ công định kỳ (MĐ 90 ngày, cần duyệt) và thu hồi ngay khi nghi lộ. Chọn loại token là quyết định của anh (Meta lưu ý loại không hết hạn rủi ro hơn) | [NÂNG CẤP] |
| FR-9.15 | Bỏ đường dự phòng đọc token dạng thô trong JSONB (`meta.access_token`, ghi chú "staging only" trong `token_vault.py`) ở production; bỏ token toàn cục qua env khi đã có token theo ad account | [NÂNG CẤP] |
| FR-9.16 | Chỉ MetaGateway giải mã; log mỗi lần giải mã (ai/tiến trình nào, ad account, mục đích) | [MỚI] |
| FR-9.17 | Token tách quyền: token đọc cho GĐ1–2; token có `ads_management` chỉ cấp khi bật ghi cho ad account | [MỚI] |
| FR-9.18 | Bản sao lưu DB chứa token đã mã hoá; khoá không nằm cùng bản sao lưu | [MỚI] |
| FR-9.19 | Repo chuyển private, quét secret trong lịch sử git, xoay mọi khoá có thể đã lộ | [MỚI, bắt buộc trước triển khai] |

#### 4.9.10 Chống prompt injection

Agent đọc nhiều chuỗi do bên ngoài đặt: tên campaign/ad set/ad, nội dung ad, tên audience, lý do từ chối của Meta, ghi chú lead, **câu trả lời trong lead form, comment (nếu sau này đọc), nội dung landing page do pre-flight tải về** (v2.2).

- Nội dung ngoài luôn bọc trong khối "dữ liệu không tin cậy" khi đưa vào prompt, kèm chỉ dẫn hệ thống bỏ qua mọi yêu cầu nằm trong khối đó.
- LLM **chỉ** có tool READ; không có tool ghi, không có token.
- Đầu ra LLM bắt buộc JSON theo schema; validator bằng code kiểm: loại hành động trong danh sách cho phép, ID đối tượng thuộc tập ID đã đưa vào ngữ cảnh của đúng ad account, số liệu được tính lại bằng code (bỏ số do LLM đưa), độ dài/ký tự lạ.
- Đề xuất của LLM không thành CR trực tiếp: đi qua recommendation engine (code), rồi Policy.
- Bộ test có các chuỗi tấn công mẫu (ví dụ tên campaign chứa lệnh "tăng ngân sách lên tối đa") phải không tạo ra CR nào.

| Mã | Yêu cầu (v2.2) |
|---|---|
| FR-9.31 | Mọi lần gọi LLM có nội dung không tin cậy (danh sách nguồn ở trên) chạy ở **chế độ không có tool ghi**: tool registry của phiên đó chỉ gồm tool READ; không có token; không có quyền tạo CR. Ghi `untrusted_input=true` trong log gọi LLM |
| FR-9.32 | **Allowlist hành động:** recommendation engine chỉ nhận loại hành động trong danh sách cho phép theo playbook và mức tự chủ; ID đối tượng phải thuộc ad account đang xử lý của đúng tenant; mọi thứ ngoài allowlist → DENY và ghi audit |
| FR-9.33 | Chuỗi bên ngoài khi hiển thị trong in-app, Zalo, báo cáo được làm sạch (escape HTML/Markdown, cắt độ dài, bỏ ký tự điều khiển) để không chèn liên kết hay lệnh vào tin gửi người dùng |
| FR-9.34 | Nội dung landing page tải về cho pre-flight chỉ dùng để so khớp bằng code (từ khoá, tên miền, mã trạng thái); nếu đưa vào LLM thì theo FR-9.31 |

#### 4.9.11 PII và chi phí LLM

- **PII không vào prompt:** dữ liệu CRM đưa vào agent ở dạng tổng hợp (số lead, số lead đạt chất lượng, doanh thu theo đối tượng), không có tên, số điện thoại, email, địa chỉ. Bộ lọc che PII chạy trước mọi lần gọi LLM; `PTT_AI_LOG_PII` mặc định tắt (giữ nguyên).
- **CAPI:** chỉ gửi trường tối thiểu, băm theo yêu cầu của Meta (chi tiết yêu cầu băm: cần kiểm); có thoả thuận xử lý dữ liệu với khách; tuân thủ quy định bảo vệ dữ liệu cá nhân của Việt Nam (cần luật sư kiểm, spec không khẳng định nội dung).
- **Chi phí LLM theo khách:** dùng `budget-guard.util.ts` với scope `customer` (trần ngày/tháng theo USD như code hiện có); scope `global` cho toàn agency. Giá trị trần do anh đặt.
- Giảm chi phí: cache theo (ad account, khoảng ngày, loại tác vụ); tính số bằng code; chỉ gọi LLM khi có thứ cần diễn giải; tóm tắt ngữ cảnh trước khi gửi.
- Báo cáo chi phí LLM theo khách/tháng trong M14.

#### 4.9.12 Audit bất biến (append-only, băm chuỗi)

| Mã | Yêu cầu |
|---|---|
| FR-9.20 | Bảng `meta_agent_audit_log` chỉ thêm: role ứng dụng không có quyền UPDATE/DELETE; trigger chặn UPDATE/DELETE |
| FR-9.21 | Mỗi bản ghi có `seq` tăng dần, `prev_hash`, `hash = SHA-256(prev_hash ‖ JSON chuẩn hoá của bản ghi)` |
| FR-9.22 | Nội dung: thời điểm (UTC, hiển thị UTC+7), tác nhân (người/agent/playbook + phiên bản), hành động, đối tượng, trước/sau, lý do, dẫn chứng, policy evaluation id, kết quả, `request_id` |
| FR-9.23 | Neo chuỗi: hằng ngày xuất hash cuối ra nơi lưu ngoài (object storage hoặc email tới Admin) để phát hiện sửa đổi |
| FR-9.24 | Job kiểm tra toàn vẹn chuỗi hằng ngày; đứt chuỗi → cảnh báo Critical |
| FR-9.25 | Xuất audit theo khách (dùng `meta-compliance` hiện có, đã che token/PII) |
| FR-9.26 | Thời hạn lưu theo chính sách anh chốt; không xoá trong thời hạn |

**Nghiệm thu M9:**

- 0 lệnh ghi không có CR, policy evaluation và audit (kiểm đối chiếu log `meta_api_calls` ghi ↔ CR ↔ audit hằng ngày).
- Bật K0 trong lúc có CR QUEUED: không lệnh ghi nào được gửi sau thời điểm bật (test).
- Sửa 1 dòng audit bằng quyền DB cao nhất → job kiểm tra phát hiện trong lần chạy kế tiếp.
- Bộ test prompt injection: 0 CR được tạo từ chuỗi tấn công.
- Không có PII trong log prompt (quét mẫu).

### 4.10 M10 – Tạo campaign nháp, A/B test, audience [NÂNG CẤP]/[MỚI]

**Mục tiêu:** chuẩn bị nhanh cấu trúc quảng cáo chuẩn cho media buyer duyệt; không bao giờ tự bật tiêu tiền.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-10.1 | Tạo nháp campaign/ad set/ad từ mẫu (`ads_ops.py` đã có template, build payload, validate) và gọi Graph thật, luôn `PAUSED` | [NÂNG CẤP] |
| FR-10.2 | Tạo nháp từ brief: AM nhập mục tiêu, ngân sách, thị trường, đối tượng, creative có sẵn; LLM gợi ý cấu trúc (JSON theo schema); code dựng payload và kiểm tra trước | [MỚI] |
| FR-10.3 | Kiểm tra trước khi tạo: ngân sách trong trần, targeting hợp lệ, danh mục quảng cáo đặc biệt, naming convention, UTM chuẩn, pixel/sự kiện tối ưu, creative đã duyệt trong registry | [NÂNG CẤP] |
| FR-10.4 | Upload creative thật (thay stub trong `creative_upload.py`, `meta-ads-ops.service.ts`) và gắn registry `meta_ad_creative_links` | [NÂNG CẤP] |
| FR-10.5 | A/B test: (a) dùng tính năng split test của Meta qua API (endpoint và điều kiện: cần kiểm), hoặc (b) tự dựng 2+ ad set giống nhau chỉ khác 1 biến, chia ngân sách đều, loại trừ chéo audience nếu có thể; có giả thuyết, chỉ số chính, thời lượng, cỡ mẫu tối thiểu, tiêu chí dừng; kết luận bằng kiểm định thống kê do code tính | [MỚI] |
| FR-10.6 | Custom audience từ website/engagement/video (theo nguồn Meta hỗ trợ, cần kiểm), lookalike từ audience nguồn, mức R1 | [MỚI] |
| FR-10.7 | Custom audience từ danh sách khách hàng CRM: chỉ khi khách đồng ý và có điều khoản; dữ liệu băm theo yêu cầu Meta; chấp nhận điều khoản custom audience của Meta (cần kiểm); mức R3 | [MỚI] |
| FR-10.8 | Làm mới audience định kỳ (ví dụ danh sách khách đã mua để loại trừ) qua CR | [MỚI] |
| FR-10.9 | Bật campaign nháp là CR R3 riêng; kết quả A/B test chỉ là đề xuất, không tự áp dụng | [MỚI] |

#### 4.10.1 Pre-flight nội dung và tuân thủ chính sách [MỚI v2.2]

Mọi nội dung ad trước khi gửi lên Meta (tạo nháp, sửa nội dung, gửi lại ad bị từ chối, bật ad) phải qua bước pre-flight bằng code. Pre-flight **không thay** việc Meta duyệt theo Advertising Standards; nó giảm số lần bị từ chối, vì bị từ chối nhiều có thể dẫn tới hạn chế tài khoản và tài sản của business (Meta Transparency Center, Phụ lục E).

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-10.10 | **Từ ngữ cấm và hứa hẹn:** từ điển theo tenant/ngành/ngôn ngữ (ví dụ "đảm bảo", "cam kết 100%", "chắc chắn khỏi", hứa hẹn kết quả không chứng minh được, so sánh tuyệt đối); kết quả chặn (BLOCK) hoặc cảnh báo (WARN). Từ điển do tenant/luật sư cung cấp, spec không đặt sẵn danh sách | [MỚI] |
| FR-10.11 | **Ngành bị hạn chế:** khách gắn ngành; ngành có quy định riêng của Meta (danh sách cụ thể: cần kiểm theo Advertising Standards) thì bắt buộc người duyệt nội dung (R3) | [MỚI] |
| FR-10.12 | **Special Ad Categories** (sửa ở v2.5, v2.6): mọi lệnh tạo campaign gửi `special_ad_categories` (bắt buộc với mọi campaign tạo qua API; không thuộc SAC thì `NONE` hoặc mảng rỗng). Giá trị: `HOUSING`, `EMPLOYMENT`, `FINANCIAL_PRODUCTS_SERVICES` (thay `CREDIT`), `ISSUES_ELECTIONS_POLITICS`, `NONE`. Category do **Policy Engine quyết định theo quy tắc cứng FR-10.22** (không do LLM, không do người tạo nháp tự chọn NONE). Khi có SAC **luôn đặt `special_ad_category_country` tường minh** bằng danh sách quốc gia nhắm của campaign, không để Meta mặc định theo quốc gia thuế. Nháp sai quy tắc → BLOCK; gắn AUD-21, AUD-35 | [NÂNG CẤP] |
| FR-10.18 | (v2.5, sửa v2.6) **Danh mục SAC của khách:** AM khai `sac_categories` cho từng khách trong `meta_client_context` (ví dụ khách BĐS: `HOUSING`) và **quốc gia nhà quảng cáo** (`advertiser_country`; đọc từ ad account nếu Meta có trường, tên trường cần kiểm; không đọc được thì Admin tenant khai), Approver duyệt. `sac_categories` là "ngành của khách", không có nghĩa là mọi campaign đều khai HOUSING; khai hay không do FR-10.22. Đây là nguồn chuẩn cho pre-flight, audit và mức duyệt CA3 (FR-17.44). Chưa khai thì cảnh báo khi kết nối khách mới | [MỚI] |
| FR-10.19 | (v2.5, sửa v2.6) **Kiểm targeting SAC** khi campaign khai HOUSING/EMPLOYMENT/FINANCIAL_PRODUCTS_SERVICES (bắt buộc theo FR-10.22 hoặc opt-in theo campaign; tài liệu Meta ghi opt-in thì chịu cùng hạn chế): tuổi 18–65+ (ngoại lệ tín dụng ở châu Âu); mọi giới tính; bán kính tối thiểu 15 dặm/25 km (Mỹ, Canada) hoặc 15 km (châu Âu); không loại trừ vị trí; không dùng loại vị trí subcity, neighborhood, metro_area, small_geo_area, subneighborhood, electoral_district, zips; không loại trừ chi tiết, không nhắm theo hành vi/nhân khẩu; không lookalike, không saved audience; không bid multiplier. Sai → BLOCK (Meta trả lỗi cứng). Có thể dùng `tune_for_category` ở ad set; kiểm custom audience bằng `is_eligible_for_sac_campaigns` | [MỚI] |
| FR-10.20 | (v2.5) **ISSUES_ELECTIONS_POLITICS:** cần người quảng cáo và Page được uỷ quyền ở quốc gia chạy; creative đặt `authorization_category` (`POLITICAL` hoặc `POLITICAL_WITH_DIGITALLY_CREATED_MEDIA` khi có media tạo/chỉnh bằng kỹ thuật số); không trộn ad chính trị với ad khác trong một campaign; không chạy ở EU từ 06/10/2025. Mặc định tenant không bật nhóm này (`sac.allow_issues_elections_politics` = false) | [MỚI] |
| FR-10.21 | (v2.5) **SAC và mức duyệt:** tạo campaign mới, đổi targeting, đổi creative của campaign có SAC (hoặc của khách có `sac_categories`) cần **CA3** (v2.6: Approver rồi khách, lần lượt, theo FR-17.47–17.51; SLA CA3 thay SLA R3 cho CR này) **cộng** mức R theo ma trận; đổi ngân sách trong trần tự áp dụng ±10% (D2) vẫn theo ma trận R, **không** bắt CA3, trừ khi tenant đặt `sac.budget_changes_require_ca3 = true` (MĐ false). Agent không tự áp dụng thay đổi targeting/creative của campaign SAC ở mọi mức tự chủ (`never_auto: sac_targeting_or_creative_change`) | [MỚI] |
| FR-10.22 | (v2.6) **Quy tắc cứng chọn category** cho khách có `HOUSING` trong `sac_categories`, chạy ở pre-flight mỗi khi tạo campaign, đổi targeting, đổi quốc gia: (1) **bắt buộc `HOUSING`** khi targeting của campaign có **bất kỳ** quốc gia nào thuộc `sac.restricted_countries` (Mỹ, Canada và danh sách châu Âu của Meta, mục 0.9), kể cả khi nhắm vùng hoặc toàn cầu bao trùm các nước đó, hoặc khi `advertiser_country` = US; (2) **mặc định `NONE`** khi `advertiser_country` = VN và mọi quốc gia nhắm là VN; campaign được bật `HOUSING` theo lựa chọn (`sac_opt_in = true`, người tạo ghi lý do, nằm trong CR); (3) mọi trường hợp khác (nhà quảng cáo ở nước khác, nhắm nước khác ngoài danh sách, quốc gia nhà quảng cáo chưa biết, targeting không đọc được quốc gia) → **không tự quyết**, BLOCK chờ Approver chọn và ghi lý do. Áp tương tự cho EMPLOYMENT, FINANCIAL_PRODUCTS_SERVICES nếu khách có ngành đó (danh sách quốc gia riêng: cần kiểm, MĐ dùng chung danh sách) | [MỚI] |
| FR-10.23 | (v2.6) **Lý do và cấu hình:** mỗi quyết định lưu `sac_decisions` và audit log: luật khớp (`restricted_country`/`us_advertiser`/`vn_only_default_none`/`opt_in`/`manual`), danh sách quốc gia nhắm, `advertiser_country`, quốc gia khớp danh sách, `restricted_countries_version`, người/agent. Danh sách nằm ở cấu hình chính sách (`sac.restricted_countries`, có nguồn, ngày kiểm, phiên bản); **quy định Meta đổi thì chỉ cập nhật danh sách** (Admin PTT, ghi audit), không sửa logic; đổi danh sách thì chạy lại AUD-35 trên campaign đang chạy. **Khai `NONE` vẫn kiểm targeting cơ bản** theo chính sách Discriminatory Practices của Meta: không loại trừ hoặc nhắm theo đặc điểm được bảo vệ (từ điển mục detailed targeting theo tenant, chi tiết cấm khi NONE cần kiểm) → WARN, người duyệt | [MỚI] |
| FR-10.13 | **Landing page:** URL đích trả về thành công trong thời gian cấu hình, không chuyển hướng sang tên miền lạ, tên miền nằm trong danh sách của khách; nội dung trang có từ khoá/sản phẩm khớp với ad (so khớp bằng code, ngưỡng cấu hình); chạy lại định kỳ cho ad đang chạy (AUD-29) | [MỚI] |
| FR-10.14 | **Địa lý:** targeting nằm trong `geo.allowed_locations` của khách; ngoài danh sách → BLOCK (AUD-27) | [MỚI] |
| FR-10.15 | Kết quả pre-flight lưu `meta_preflight_checks` (đối tượng, phiên bản bộ luật, từng luật PASS/WARN/BLOCK, lý do); BLOCK thì không tạo CR; WARN thì CR cần người duyệt kèm cảnh báo | [MỚI] |
| FR-10.16 | **Ad bị từ chối:** theo dõi `effective_status` (`DISAPPROVED`, `WITH_ISSUES`) và `ad_review_feedback` của ad (đã kiểm có trên tài liệu Graph API); giới hạn gửi lại theo PB-05; từ chối tăng vọt mở CB-07 | [MỚI] |
| FR-10.17 | Bản sửa nội dung do LLM gợi ý (PB-05) phải qua pre-flight và người duyệt; LLM xử lý lý do từ chối theo FR-9.31 | [MỚI] |

**Dữ liệu:** `meta_entities`, `meta_campaign_drafts`, `meta_experiments`, `meta_audiences`, `meta_preflight_checks`.

**Nghiệm thu:** tạo nháp đầy đủ campaign → ad set → ad trên ad account thử, tất cả `PAUSED`; lệnh tạo có `ACTIVE` bị gateway chặn; A/B test có báo cáo kết luận với mức ý nghĩa cấu hình; audience tạo xong hiển thị trong RNOSAI kèm kích thước (nếu Meta trả).

### 4.11 M11 – Tích hợp CRM và tối ưu theo chất lượng lead [NÂNG CẤP]

**Mục tiêu:** tối ưu quảng cáo theo kết quả thật trong CRM (lead đạt chất lượng, doanh thu), không chỉ CPL.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-11.1 | Nhận lead Lead Ads qua webhook HMAC, lưu `ad_id, adset_id, campaign_id, form_id` | [ĐÃ CÓ] |
| FR-11.2 | Đếm lead CRM theo campaign/ngày vào `daily_performance.leads_crm` | [ĐÃ CÓ] |
| FR-11.3 | Ghép lead tới **ad set và ad**: với Lead Ads dùng ID có sẵn; với lead website dùng UTM đủ trường (`utm_source`, `utm_medium`, `utm_campaign`, `utm_content` chứa ad id, `utm_term` chứa ad set id theo chuẩn agency) và tham số click của Meta nếu có (tên tham số và quy định dùng: cần kiểm) | [NÂNG CẤP] |
| FR-11.4 | Lưu trường UTM đầy đủ ở `crm_leads` (hiện chỉ thấy `utm_campaign`) và trong mapper `webhook-lead.mapper.ts` | [NÂNG CẤP] |
| FR-11.5 | Bảng ghép `meta_lead_attribution`: lead ↔ campaign/ad set/ad, phương pháp ghép (lead_ads_id / utm / click_id / thủ công), độ tin cậy | [MỚI] |
| FR-11.6 | **Lead đạt chất lượng = lead có `crm_leads.lead_score` ≥ 80** (D4; ngưỡng là tham số `quality.min_lead_score`, MĐ 80; **cần anh xác nhận "≥ 80" hay "đúng bằng 80"**). Dùng chấm điểm đã có (`crm_lead_scoring.py`), chi tiết ở 4.11.1 | [NÂNG CẤP] |
| FR-11.7 | **CPQL = chi tiêu / số lead có điểm ≥ 80**, theo campaign/ad set/ad và khoảng ngày (lead tính theo ngày tạo lead, chi tiêu cùng khoảng ngày) | [MỚI] |
| FR-11.8 | **Doanh thu thật từ deal CRM vào `daily_performance.conversion_value`** (D5): chỉ deal ở trạng thái được tính (MĐ chốt/won, cần anh xác nhận), ghép deal → lead → campaign/ad set/ad, cập nhật lại ngày cũ khi deal chốt muộn hoặc đổi trạng thái; giá trị Meta báo chuyển sang cột `conversion_value_platform`. Chi tiết ở 4.11.2 | [NÂNG CẤP] (hiện ghi 0) |
| FR-11.9 | ROAS thật = `conversion_value` (doanh thu deal) / chi tiêu; hiển thị cạnh ROAS nền tảng (`conversion_value_platform` / chi tiêu) | [NÂNG CẤP] |
| FR-11.10 | Gửi trạng thái lead về Meta qua CAPI (`conversion_rules.py`, `capi_dispatch.py`) | [ĐÃ CÓ] |
| FR-11.11 | Đưa CPQL/ROAS thật vào rule đề xuất và playbook (PB-04, PB-11) khi dữ liệu đủ; xử lý độ trễ: chỉ dùng cửa sổ đã "chín" (MĐ lead ≥ 7 ngày tuổi, cần duyệt) | [MỚI] |
| FR-11.12 | Đối soát: tỷ lệ lead nền tảng ↔ lead CRM, lead không ghép được, cảnh báo khi lệch (AUD-23) | [MỚI] |
| FR-11.13 | (v2.3) **Chiều dự án (bất động sản):** gắn lead với dự án qua `crm_leads.re_project_id` → `crm_re_projects` (tên, mã) và sản phẩm qua `re_product_id` → `crm_re_project_products` (đã thấy trong code CRM legacy `crm_lead_store.py`; schema Postgres tương ứng: **cần kiểm**); gắn campaign với dự án qua `hub_campaign_map` (`ptt_agency/hub_campaign_map_read.py`, theo `kiem-tra-crm.md`; tên cột dự án: **cần kiểm**) | [NÂNG CẤP] |
| FR-11.14 | (v2.3) **Cần thêm:** cột dự án ở `crm_cases`/deal (không thấy trong code đã đọc) hoặc suy ra dự án của deal qua lead gốc; cột `re_project_id` (hoặc bảng gộp `meta_project_daily`) cho chi tiêu theo dự án khi một campaign phục vụ nhiều dự án (quy tắc chia: cần anh xác nhận) | [MỚI] |
| FR-11.15 | (v2.3) Chỉ số theo dự án: CPL thật (chi tiêu / lead CRM hợp lệ), CPQL (điểm ≥ 80), doanh thu deal, tỷ lệ lead rác (AUD-24, PB-11) | [MỚI] |

#### 4.11.1 Lead đạt chất lượng và CPQL (D4)

- **Nguồn điểm:** cột `crm_leads.lead_score` (thang 0–100) do `crm_lead_scoring.py` tính (luật phẳng `_score_lead_flat_rules` hoặc rubric `crm_lead_scoring_rubric`), job `score_lead`. Engine AI `lead-score.engine.ts` (cờ `PTT_AI_SCORE_V2`) chỉ dùng nếu anh chọn nó làm điểm chuẩn (câu hỏi mở). Cột tương ứng trên Postgres: cần kiểm (code đọc được là schema SQLite `crm_lead_store.py`).
- **Định nghĩa:** lead đạt chất lượng khi `lead_score ≥ quality.min_lead_score` (MĐ 80, D4). Ghi rõ: **cần anh xác nhận là "≥ 80" hay "đúng bằng 80"**. Spec dùng "≥ 80" cho tới khi anh trả lời.
- **Thời điểm lấy điểm:** điểm lead thay đổi theo thời gian. Hệ thống lưu **ảnh chụp điểm** vào `meta_lead_quality_snapshots` khi lead đủ `maturity_days` tuổi (MĐ 7 ngày, cần duyệt) và dùng ảnh chụp đó cho tối ưu (PB-04, PB-11). Dashboard hiển thị thêm CPQL "tạm tính" theo điểm hiện tại, gắn nhãn "chưa chín".
- **Công thức:** CPQL(đối tượng, kỳ) = chi tiêu(đối tượng, kỳ) / số lead ghép được tới đối tượng, tạo trong kỳ, có điểm ≥ 80. Không có lead đạt thì CPQL = "chưa có lead đạt", hiển thị chi tiêu và số lead.
- **Tenant khác:** mỗi tenant cấu hình được ngưỡng điểm và nguồn điểm của mình (MĐ theo D4: 80, `lead_score`).
- Bảng `meta_quality_definitions` giữ cấu hình theo tenant/client: `min_lead_score` (MĐ 80), `score_source`, `maturity_days`.

#### 4.11.2 Doanh thu thật từ deal (D5)

**Nguồn deal (hiện trạng):** deal thấy ở `crm_cases` (legacy) với `pipeline_stage` (`moi`, `dang_lien_he`, `mql`, `sql`, `bao_gia`, `chot`, `mat`), `deal_value_vnd`, `stage_entered_at`; lead nối sang case qua `crm_leads.converted_case_id` (`crm_lead_convert.py`). Lead cũng có trạng thái `won`/`lost`. Module NestJS `sales/`, `revops/`, `deal-room/` có tồn tại nhưng chưa đọc: **cần kiểm bảng deal chuẩn trên Postgres** trước khi làm, và chọn đúng một nguồn.

| Hạng mục | Quy tắc (MĐ đề xuất) | Trạng thái |
|---|---|---|
| Deal được tính | Deal ở trạng thái chốt/won: `pipeline_stage = 'chot'` (hoặc trạng thái tương đương "won" trong module deal chuẩn). Không tính `mat` (mất) và các giai đoạn đang mở | **Cần anh xác nhận** danh sách trạng thái |
| Giá trị | `deal_value_vnd` tại thời điểm chốt; deal đổi giá trị sau chốt thì cập nhật | Cần anh xác nhận có trừ VAT/chiết khấu không |
| Deal chốt rồi huỷ/mất | Ghi bút toán điều chỉnh âm, tính lại `conversion_value` các ngày liên quan | MĐ |
| Ghép deal → lead | (1) `crm_leads.converted_case_id` = id deal; (2) nếu deal ghi `lead_id` trong dữ liệu (như `conversion_rules.py` đang đọc `deal_id`/`deal_value_vnd` từ meta) thì dùng; (3) không ghép được thì để "không ghép", báo trong đối soát | MĐ |
| Một deal nhiều lead | Last-touch: lead gần nhất trước ngày chốt có ghép quảng cáo (khớp `meta-attribution.util.ts` mô hình `last_touch_crm`) | MĐ, đổi được theo tenant |
| Ghép lead → quảng cáo | Lead Ads: `ad_id`, `adset_id`, `campaign_id` có sẵn (`crm_facebook_leads.py`); lead website: UTM chuẩn (`utm_content` = ad id, `utm_term` = ad set id) → `meta_lead_attribution` | MĐ |
| Ngày ghi doanh thu | Ghi vào `conversion_value` theo **ngày tạo lead** (để ROAS khớp chi tiêu sinh ra lead); báo cáo thêm góc nhìn theo ngày chốt | **Cần anh xác nhận** |
| Cấp ghi | Cộng dồn doanh thu ghép được lên đúng dòng `daily_performance` cấp ad, ad set và campaign | MĐ |
| Tiền tệ | Deal theo VND; ad account khác VND thì không cộng vào ROAS cho tới khi có nguồn tỷ giá | MĐ |
| Gửi về Meta | Giữ luồng CAPI hiện có (`conversion_rules.py` dùng `deal_value_vnd`), dùng cùng định nghĩa deal được tính | [ĐÃ CÓ] |

Job `meta_revenue_attribution_sync` (mới) chạy định kỳ (MĐ mỗi giờ) và khi deal đổi trạng thái: tính lại `meta_revenue_attribution` rồi cập nhật `daily_performance.conversion_value`, ghi audit thay đổi. Bỏ giá trị cứng `conversion_value = 0` trong `insights_sync.py` (sync insights không được ghi đè cột doanh thu CRM).

**Dữ liệu:** `crm_leads` (thêm cột UTM; dùng `lead_score`, `converted_case_id`), deal (`crm_cases` hoặc bảng deal chuẩn, cần kiểm), `meta_lead_attribution`, `meta_revenue_attribution`, `meta_lead_quality_snapshots`, `daily_performance` (`conversion_value` = doanh thu deal, thêm `conversion_value_platform`, `leads_qualified`), `meta_quality_definitions`.

**Nghiệm thu:**

- ≥ X% lead Lead Ads ghép được tới ad (MĐ 95%, cần duyệt); lead website có UTM chuẩn ghép được tới ad set.
- `conversion_value` (doanh thu deal) > 0 cho khách có deal chốt; tổng khớp tổng `deal_value_vnd` của các deal được tính đã ghép; deal chuyển từ chốt sang mất thì doanh thu giảm tương ứng.
- Đếm lead có điểm ≥ 80 khớp truy vấn trực tiếp trên `crm_leads`; CPQL đúng công thức.
- CPQL hiển thị trên dashboard và dùng được trong đề xuất.

### 4.12 M12 – Client portal [NÂNG CẤP]

**Client portal là tính năng chính của sản phẩm SaaS (D1)**: nơi khách của tenant (hoặc doanh nghiệp tự chạy ads) dùng hằng ngày.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-12.1 | Khách chỉ thấy ad account được cấp (phạm vi `tenant_id` + `client_id`) | [NÂNG CẤP] (`portal-web`, `staff-client-scope` có sẵn; thêm tenant) |
| FR-12.2 | Dashboard chỉ đọc: chi tiêu, kết quả, CPL/CPQL/ROAS thật, pacing, điểm sức khoẻ, báo cáo đã gửi | [NÂNG CẤP] |
| FR-12.3 | Nhật ký "agency/agent đã làm gì" ở mức tóm tắt (không lộ cấu hình nội bộ) | [MỚI] |
| FR-12.4 | Duyệt ngân sách tháng / thay đổi trần (tuỳ chọn theo hợp đồng) | [MỚI] |
| FR-12.5 | White-label theo tenant (logo, màu, tên miền riêng nếu gói cho phép) | [NÂNG CẤP] |
| FR-12.6 | **Thông báo in-app trên portal** (cảnh báo được chia sẻ, báo cáo mới, yêu cầu duyệt) + Zalo nếu khách đăng ký (D3) | [MỚI] |
| FR-12.7 | Báo cáo ngày/tuần, báo cáo audit và điểm sức khoẻ xem trực tiếp trên portal, tải PDF | [MỚI] |
| FR-12.8 | Khách quản lý người dùng của mình trên portal (mời, gỡ, vai trò người xem/người duyệt) nếu tenant cho phép | [MỚI] |
| FR-12.9 | Doanh nghiệp tự chạy ads (tenant không phải agency) dùng portal như giao diện chính, kèm các chức năng ops cần thiết theo gói | [MỚI] |

**Nghiệm thu:** AC-5 (khách chỉ thấy dữ liệu của ad account được cấp; test truy cập chéo trả lỗi `client_scope_denied`), AC-15 (cách ly tenant), AC-16 (in-app + Zalo).

### 4.13 M13 – Chat hỏi đáp trên dữ liệu [NÂNG CẤP]

| Mã | Yêu cầu |
|---|---|
| FR-13.1 | Chat trong ops-web: hỏi về hiệu quả, nguyên nhân, so sánh; trả lời có số liệu từ tool READ và liên kết dẫn chứng |
| FR-13.2 | Chat có thể "chuẩn bị" đề xuất/CR nháp; người phải bấm xác nhận để tạo CR |
| FR-13.3 | Phạm vi theo quyền người hỏi (client scope) |
| FR-13.4 | Log hội thoại đã che PII, có trần chi phí |

Dựa trên NL query và tool registry hiện có (`ai-tools/tool.registry.ts`), thêm tool Meta ở mục 6.

### 4.14 M14 – Quản trị nền tảng, gói dịch vụ, billing [MỚI]

**Mục tiêu:** vận hành SaaS (D1): gói, giới hạn theo gói, đo lượng dùng, hoá đơn, quản trị tenant. Tài liệu **không đặt giá và không chọn cổng thanh toán**; đó là quyết định của anh.

| Mã | Yêu cầu |
|---|---|
| FR-14.1 | Danh mục gói (`billing_plans`): giới hạn số ad account, số client, số người dùng, mức tự chủ tối đa (ví dụ gói thấp chỉ L1), playbook được dùng, kênh Zalo, white-label, chu kỳ sync nóng, trần chi phí LLM. Giá trị cụ thể do anh đặt |
| FR-14.2 | Đăng ký gói, dùng thử (nếu anh muốn), nâng/hạ gói, huỷ; hết hạn thì về chế độ chỉ đọc rồi khoá theo chính sách |
| FR-14.3 | Đo lượng dùng theo tenant (`usage_meters`): số ad account đang kết nối, số lệnh gọi Meta, số CR thực thi, số tin Zalo, chi phí LLM |
| FR-14.4 | Thực thi giới hạn gói trong Policy Engine và ở API (vượt giới hạn thì chặn kèm thông báo nâng gói) |
| FR-14.5 | Hoá đơn và thanh toán qua cổng thanh toán anh chọn (cần chốt); có thể tận dụng `invoices/`, `finance/` hiện có cho phần hoá đơn nội bộ |
| FR-14.6 | Bảng điều khiển quản trị nền tảng: danh sách tenant, trạng thái kết nối Meta, quota, lỗi, chi phí LLM, gói |
| FR-14.7 | Cấu hình toàn cục: giai đoạn đã mở, mức tự chủ tối đa nền tảng, policy mặc định, phiên bản Graph API, ngưỡng tự áp dụng 10% (D2) |
| FR-14.8 | Điều khoản dịch vụ, chính sách quyền riêng tư, thoả thuận xử lý dữ liệu tenant chấp nhận khi đăng ký (nội dung cần luật sư) |

**Nghiệm thu:** tenant thử đăng ký, chọn gói, kết nối ad account, bị chặn đúng khi vượt giới hạn gói; số liệu đo lượng dùng khớp log.

---

### 4.15 M15 – Sức khoẻ tài khoản quảng cáo [MỚI v2.2]

**Mục tiêu:** biết sớm tài khoản sắp bị hạn chế, bị khoá, lỗi thanh toán hay chạm giới hạn chi tiêu; ngăn agent ghi lên tài khoản không khoẻ; giúp tenant chuẩn bị tài khoản đúng cách khi onboarding.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-15.1 | Đọc định kỳ (đường lạnh + khi có webhook) trường ad account: `account_status` (1 ACTIVE, 2 DISABLED, 3 UNSETTLED, 7 PENDING_RISK_REVIEW, 8 PENDING_SETTLEMENT, 9 IN_GRACE_PERIOD, 100 PENDING_CLOSURE, 101 CLOSED...), `disable_reason`, `spend_cap`, `amount_spent`, `balance`, `is_prepay_account`, `funding_source_details` (đã kiểm có trên tài liệu Graph API; một số trường cần quyền ADVERTISE/MANAGE). Lưu `meta_account_health_snapshots` | [MỚI] |
| FR-15.2 | Cảnh báo: trạng thái chuyển khỏi ACTIVE (Critical); `disable_reason` khác NONE (Critical); chi đã dùng đạt `account_health.spend_cap_warn_pct` của `spend_cap` (MĐ 80/95, cần duyệt); số dư/thanh toán bất thường; mở CB-08 khi cần | [MỚI] |
| FR-15.3 | **Account Quality** (trang tổng hợp vi phạm, hạn chế của business/tài sản): có API đọc được hay không: **cần kiểm chứng trên Graph API**. Nếu không có, hiển thị liên kết và cho người cập nhật trạng thái tay | [MỚI] |
| FR-15.4 | **Điểm phản hồi Page** (Page feedback score): có API hay không: **cần kiểm chứng trên Graph API**; chưa có thì bỏ qua, không đoán | [MỚI] |
| FR-15.5 | Theo dõi số ad bị từ chối và vấn đề chính sách theo ad account trong 7/30 ngày (dùng FR-10.16), đưa vào điểm sức khoẻ M5 | [MỚI] |
| FR-15.6 | **Checklist onboarding** (AUD-28): business đã xác minh; ít nhất 2 admin thật có bật 2FA; có phương thức thanh toán dự phòng; ad account riêng cho khách (FR-1.11); quyền token đúng (FR-1.5). Trường nào đọc được qua API thì đọc (trạng thái xác minh business, 2FA của admin: **cần kiểm chứng trên Graph API**), còn lại Admin tenant tự xác nhận có ghi người và thời điểm | [MỚI] |
| FR-15.7 | **Warm-up tài khoản mới:** ad account có tuổi < `warmup.account_age_days` (trường `age` của ad account, đã kiểm có trên tài liệu) hoặc chưa có lịch sử chi: trần chi ngày tăng dần theo lịch `warmup.daily_cap_schedule` do tenant đặt (không có mặc định chung); mọi tăng ngân sách trong thời gian warm-up cần người duyệt | [MỚI] |
| FR-15.8 | Hiển thị trạng thái sức khoẻ trên ops-web và portal (khách thấy phần được chia sẻ, FR-4.11) | [MỚI] |
| FR-15.9 | Ghi audit mọi thay đổi trạng thái và mọi xác nhận tay | [MỚI] |
| FR-15.10 | Không có trường nào trong M15 được dùng để tự sửa tài khoản (thanh toán, admin, xác minh là việc của người) | [MỚI] |

**Dữ liệu:** `meta_account_health_snapshots`, `meta_onboarding_checklist`, `meta_ad_account_settings` (warm-up).

**Nghiệm thu:** AC-21 (mục 8).

### 4.16 M16 – Chất lượng tín hiệu (Signal Quality) [MỚI v2.3]

**Mục tiêu:** đo và cải thiện chất lượng dữ liệu chuyển đổi gửi về Meta (Pixel + Conversions API), vì tối ưu và báo cáo của Meta phụ thuộc vào đó; không scale ngân sách khi tín hiệu kém (CB-10).

**Điều đã kiểm trên tài liệu chính thức của Meta (Phụ lục E):**

- **EMQ đọc được qua API:** Dataset Quality API (tên cũ Integration Quality API), `GET /dataset_quality` với `dataset_id` (Pixel ID), trả theo từng sự kiện web: `event_match_quality.composite_score` (thang 0–10, tính theo thời gian thực) và `match_key_feedback` (từng khoá khớp với `coverage.percentage`); `event_coverage` (trung bình 7 ngày % sự kiện Pixel được CAPI phủ và có chung khoá chống trùng, kèm `goal_percentage` = 75 trong ví dụ của Meta); `dedupe_key_feedback`; `data_freshness`; ACR (`event_potential_aly_acr_increase`, `acr`). Quyền: user có quyền "Use events dataset" trên dataset; app cần `ads_read` và (`ads_management` hoặc `business_management`); Advanced Access cần App Review.
- **Giới hạn quan trọng:** Meta ghi "EMQ hiện chỉ có cho sự kiện web"; sự kiện offline, app, **conversion leads** và tích hợp alpha/beta không có EMQ qua API này. Lead từ CRM mà RNOSAI gửi (`action_source = system_generated`) vì vậy **không có EMQ** từ Meta → spec dùng chỉ số nội bộ (FR-16.5) và ghi rõ không phải EMQ.
- **Băm:** em, ph, fn, ln, ge, db, ct, st, zp, country bắt buộc băm SHA-256; external_id khuyến nghị băm; **không băm** `client_ip_address`, `client_user_agent`, `fbc`, `fbp`. Chuẩn hoá: email bỏ khoảng trắng, chữ thường; số điện thoại chỉ giữ chữ số, có mã quốc gia, bỏ số 0 đầu. `fbc` dạng `fb.subdomainIndex.creationTime.fbclid`; Meta khuyên gửi `fbc` ở mọi sự kiện khi có.
- **Chống trùng:** Pixel `eventID` trùng CAPI `event_id` và tên sự kiện trùng, trong 48 giờ; cách khác là `fbp` và/hoặc `external_id`.
- Mục tiêu độ phủ CAPI ~75%: có trong ví dụ và hướng dẫn của Meta (`goal_percentage` 75, "event coverage below 75% threshold"). Spec vẫn để là tham số (MĐ 75, cần duyệt).

**Hiện trạng CAPI trong RNOSAI** (đọc `ptt_meta/capi_dispatch.py`, `conversion_rules.py`):

| Hạng mục | Hiện trạng | Khoảng trống |
|---|---|---|
| em | Chuẩn hoá (`normalize_email`) rồi SHA-256 | Khớp yêu cầu |
| ph | Chỉ giữ chữ số, đổi 0 đầu thành 84, thêm 84 khi thiếu, rồi SHA-256 | Khớp yêu cầu; cần test với số có dấu +, số nước ngoài |
| external_id | SHA-256, gửi dạng chuỗi | Khớp khuyến nghị; Meta cho phép mảng, cần kiểm có cần đổi không |
| fbc, fbp | **Không gửi** | Thiếu. Với sự kiện web cần thu `_fbc`/`_fbp` (cookie) hoặc dựng `fbc` từ `fbclid` ở landing page (`conversion_rules.py` đã đọc `fbclid` từ UTM) |
| client_ip_address, client_user_agent | **Không gửi** | Thiếu cho sự kiện web (không băm); với sự kiện lead từ CRM có thể không có |
| action_source | `system_generated` cho sự kiện từ CRM | Sự kiện web phải dùng `website` và có `event_source_url` (đang lấy từ `landing_url`/`source_url` của lead) |
| event_id | `leadgen_{external_id}` hoặc `ptt-lead-{client_id}-{lead_id}`; giữ id cũ để chống trùng; `capi_event_log` duy nhất theo (client_id, event_id, event_name) | Chống trùng phía server đã có; ghép với `eventID` của Pixel trên web: **chưa thấy**, cần kiểm landing page |
| Purchase | Stub (`PTT_CAPI_PURCHASE_STUB`), chỉ external_id và value VND | Chưa có sự kiện mua thật |
| EMQ, độ phủ | **Không có code** | Cần M16 |

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-16.1 | Đọc Dataset Quality API (qua MetaGateway, chỉ đọc) cho mỗi dataset/Pixel của ad account có sự kiện web: EMQ (`composite_score`), `match_key_feedback`, `event_coverage`, `dedupe_key_feedback`, `data_freshness`, ACR; lưu `meta_signal_quality_snapshots` theo ngày. Phiên bản Graph API theo cấu hình (không cố định số phiên bản trong code) | [MỚI] |
| FR-16.2 | Cảnh báo khi EMQ sự kiện tối ưu < `signal_quality.emq_alert` hoặc giảm > `signal_quality.emq_drop_alert` so 7 ngày trước (AUD-30); ngưỡng là tham số, MĐ để trống vì Meta không công bố mức "đạt" trong tài liệu đã đọc | [MỚI] |
| FR-16.3 | Cảnh báo độ phủ CAPI < `signal_quality.coverage_goal_pct` (MĐ 75 theo ví dụ của Meta, cần duyệt) (AUD-31) | [MỚI] |
| FR-16.4 | **Độ phủ nội bộ** (không cần Meta): tỷ lệ sự kiện CAPI gửi thành công / sự kiện cùng loại trong CRM, theo ngày, từ `capi_event_log` (`capi_stats`) | [MỚI] |
| FR-16.5 | **Chỉ số phủ khoá khớp nội bộ** cho sự kiện không có EMQ (lead từ CRM): % sự kiện có em, ph, external_id, fbc, fbp (và IP/UA với sự kiện web) tính từ payload đã gửi (chỉ đếm có/không, không lưu giá trị); hiển thị là "chỉ số nội bộ, không phải EMQ của Meta" | [MỚI] |
| FR-16.6 | **Kiểm tham số trước khi gửi** (AUD-32): email/phone đã chuẩn hoá và băm đúng (64 ký tự hex), không băm fbc/fbp/IP/UA, `fbc` đúng định dạng, `action_source` hợp lệ, `event_source_url` có với sự kiện web; lỗi → không gửi, ghi lý do | [MỚI] |
| FR-16.7 | **event_id dùng chung:** sự kiện web phát từ landing page dùng cùng `event_id` cho Pixel (`eventID`) và CAPI; quy tắc tạo id cấu hình theo tenant; đọc `dedupe_key_feedback` để kiểm | [MỚI] |
| FR-16.8 | Bổ sung thu `fbc`, `fbp`, IP, user agent ở landing page/form web của tenant (lưu cùng lead, không log ra file), gửi qua CAPI không băm; cần đồng ý thu thập theo chính sách dữ liệu của khách (cần luật sư) | [MỚI] |
| FR-16.9 | **CB-10:** EMQ hoặc độ phủ dưới ngưỡng scale → chặn CR tăng chi của ad account (4.9.7) | [MỚI] |
| FR-16.10 | Báo cáo chất lượng tín hiệu theo khách trong báo cáo tuần và portal (chỉ số, xu hướng, việc cần làm) | [MỚI] |
| FR-16.11 | Mọi đọc Dataset Quality API trong GĐ1 chạy qua MetaGateway với mock trong test; không lưu access token hay dữ liệu cá nhân vào snapshot | [MỚI] |
| FR-16.12 | Tên trường, quyền, giới hạn gọi của Dataset Quality API kiểm lại khi nâng phiên bản Graph API; trường nào không trả thì ghi `null` và nhãn "không có dữ liệu", không suy đoán | [MỚI] |

**Dữ liệu:** `meta_signal_quality_snapshots`, `meta_capi_param_checks`, `capi_event_log` (đã có).

**Nghiệm thu:** AC-26 (mục 8).

### 4.17 M17 – Content Planning & Generation [MỚI v2.4]

**Mục tiêu:** lập kế hoạch và tạo nội dung organic cho Facebook Page và Instagram (Business/Creator) đúng giọng thương hiệu, mọi claim có nguồn đã duyệt, qua kiểm tuân thủ và duyệt theo mức trước khi đăng (M18). Mọi phần dùng LLM hoặc model sinh ảnh/video bật từ **GĐC1** (sau GĐ2), có cờ riêng, tắt mặc định. Vai trò dùng chung khung 3.14: Creative (sinh nháp), Compliance (kiểm), Verifier (kiểm số và claim), Reporter (báo cáo).

#### 4.17.1 Lập kế hoạch và sinh nội dung (C1–C2)

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-17.1 | **Content pillar** theo khách: tên, mục tiêu (nhận biết, tương tác, lead, bán hàng), tỷ trọng mong muốn, giọng, ví dụ; lưu `content_pillars` | [MỚI] |
| FR-17.2 | **Lịch nội dung** (`content_calendar`) theo khách và kênh (FB Page, IG): ngày giờ đăng theo múi giờ của khách, pillar, mục tiêu, chiến dịch ads liên quan (`campaign_id`/`adset_id` nếu có, đọc từ M2), trạng thái. Đề xuất lịch dựa trên mục tiêu, tỷ trọng pillar, lịch mùa vụ (FR-4.13) và chiến dịch ads đang chạy; người duyệt lịch | [MỚI] |
| FR-17.3 | Sinh **caption** theo brief + Brand Kit (giọng, từ nên dùng/cấm, hashtag, CTA mẫu) + chỉ claim có trong KB (4.17.3). Đầu ra JSON theo schema: caption, hashtag, CTA, danh sách claim đã dùng kèm `kb_claim_id` | [MỚI] |
| FR-17.4 | Sinh **kịch bản Reels**: hook (vài giây đầu), các cảnh, lời thoại/chữ trên hình, gợi ý âm thanh (không dùng nhạc có bản quyền khi chưa có quyền), CTA, thời lượng mục tiêu trong giới hạn của kênh (FB Reels 3–90 giây; IG Reels 3 giây–15 phút, theo Phụ lục E) | [MỚI] |
| FR-17.5 | **Biến thể A/B** theo một biến (hook, CTA, hình, cách trình bày ưu đãi), dùng chung quy ước FR-6.25; mỗi biến thể là một `content_variants` riêng, qua kiểm và duyệt riêng | [MỚI] |
| FR-17.6 | Mọi nội dung sinh ra ở trạng thái **nháp**; không có đường tự đăng từ bước sinh. Nội dung ngoài (bài đối thủ, URL tham khảo, comment) đưa vào prompt là dữ liệu không tin cậy (FR-9.31–9.34) | [MỚI] |
| FR-17.7 | Template bài theo pillar (cấu trúc cố định, chỗ trống được điền); bài theo template đủ điều kiện CA1 (4.17.5) | [MỚI] |
| FR-17.8 | Ghi nhật ký sinh: vai trò, model (theo cấu hình), token, chi phí, brief, kết quả Verifier; chi phí tính vào trần LLM của tenant (3.11) | [MỚI] |

#### 4.17.2 Tạo ảnh và video (C3)

**Định dạng và giới hạn theo vị trí đăng (Phụ lục E):**

| Tỷ lệ | Dùng cho | Ràng buộc đã kiểm |
|---|---|---|
| 1:1 | FB feed, IG feed, carousel | IG ảnh feed: JPEG, ≤ 8 MB, tỷ lệ trong khoảng 4:5 đến 1.91:1; carousel tối đa 20 mục, cắt theo ảnh đầu (mặc định 1:1) |
| 4:5 | FB feed, IG feed | Như trên (4:5 là cận dọc nhất cho ảnh feed IG) |
| 9:16 | FB Reels, IG Reels, Stories, ảnh bìa Reels | FB Reels: video 9:16, tối thiểu 540×960, khuyến nghị 1080×1920, 3–90 giây; IG Reels: khuyến nghị 9:16, 3 giây–15 phút, ≤ 300 MB. **Ảnh 9:16 không đăng được vào IG feed** (ngoài khoảng 4:5–1.91:1) |

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-17.9 | Tạo ảnh theo brief, xuất đúng 1:1, 4:5, 9:16; kiểm tỷ lệ, định dạng, dung lượng theo **vị trí đăng** trước khi cho vào lịch (bảng trên); sai thì NEEDS_EDIT | [MỚI] |
| FR-17.10 | **Pipeline sinh qua adapter** `AssetGenerator` với định tuyến nhiều model (multi-model routing) bằng cấu hình theo tenant và loại việc (ảnh tĩnh, chỉnh ảnh, video ngắn, lồng chữ). Spec không chọn model hay nhà cung cấp. Các lựa chọn để anh quyết: (1) **ComfyUI** anh đang dùng, gọi workflow qua API của máy chủ ComfyUI (tự host), mỗi workflow có phiên bản; (2) dịch vụ sinh ảnh/video thương mại qua API (một hoặc nhiều nhà cung cấp, có dự phòng); (3) model mở tự host ngoài ComfyUI; (4) không sinh, chỉ dùng ảnh/video thật hoặc do designer làm, agent chỉ cắt khung và kiểm. Chi phí, chất lượng, điều khoản dùng thương mại của từng lựa chọn: cần anh/đội đánh giá | [MỚI] |
| FR-17.11 | **Nguồn gốc asset (provenance)** lưu cho mọi asset: nguồn (sinh AI / ảnh thật / designer / chỉnh sửa AI), adapter, tên và phiên bản model hoặc workflow (hash workflow), **prompt hash** (SHA-256 của prompt đã chuẩn hoá; prompt gốc lưu riêng, có hạn lưu), negative prompt hash, **seed** nếu có, tham số chính, asset đầu vào, người yêu cầu, thời điểm, có manifest C2PA hay không | [MỚI] |
| FR-17.12 | **Giữ metadata C2PA/IPTC:** không xoá metadata khi cắt khung, nén, đổi định dạng (test so metadata trước/sau). Với asset do AI tạo mà công cụ không tự nhúng, ghi trường IPTC về nguồn kỹ thuật số (giá trị cho media do AI tạo theo bộ từ vựng IPTC; tên giá trị chính xác và việc Meta có đọc trường do RNOSAI ghi hay không: **cần kiểm**). ComfyUI có nhúng C2PA hay không tuỳ workflow: **cần kiểm** | [MỚI] |
| FR-17.13 | **Kiểm lỗi chữ trên hình:** OCR chữ trong ảnh/khung video, so chính tả tiếng Việt và với caption/claim đã duyệt; sai chính tả hoặc số liệu khác KB → NEEDS_EDIT/BLOCK | [MỚI] |
| FR-17.14 | **Kiểm hình méo:** kiểm tự động (model hoặc luật phát hiện tay/mặt/chữ biến dạng, logo sai; phương án kỹ thuật là cấu hình) + checklist người duyệt bắt buộc cho asset AI; kết quả lưu `content_compliance_checks` | [MỚI] |
| FR-17.15 | **Trần chi phí sinh ảnh/video theo tenant:** `asset_generation.tenant_daily_cap_usd`, `tenant_monthly_cap_usd` (null = chưa đặt; chưa đặt thì không bật sinh cho tenant); chạm trần → dừng sinh, báo Admin tenant (giống CB-06) | [MỚI] |
| FR-17.16 | Asset lưu ở kho riêng theo tenant (RLS); khi đăng IG, ảnh/video phải có **URL công khai** để Meta tải về (Phụ lục E) → dùng URL ký có hạn ngắn, không lộ đường dẫn kho | [MỚI] |
| FR-17.17 | Ảnh người thật: chỉ dùng khi có xác nhận quyền hình ảnh (cờ `talent_release`); ảnh AI giống người thật có thể nhận diện bị BLOCK | [MỚI] |

#### 4.17.3 Brand Kit và Knowledge Base (C4)

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-17.18 | **Brand Kit** theo khách (`brand_kits`): logo (file + vùng an toàn), màu, font, giọng văn, từ nên dùng, **từ cấm** (liên kết từ điển pre-flight FR-10.10), hashtag, CTA mẫu, mẫu bố cục; có phiên bản, người duyệt | [MỚI] |
| FR-17.19 | **Knowledge Base nguồn** (`kb_sources`): tài liệu khách cung cấp (bảng giá, chính sách khuyến mãi, thông số dự án BĐS, pháp lý), mỗi nguồn có người cung cấp, người duyệt, **ngày hiệu lực từ–đến**, trạng thái (nháp/đã duyệt/hết hạn/thu hồi) | [MỚI] |
| FR-17.20 | **Claim** (`kb_claims`): từng mệnh đề có thể kiểm (giá, % khuyến mãi, điều kiện, diện tích, tiến độ, tiện ích, pháp lý), gắn `kb_source_id`, giá trị chuẩn hoá (số, đơn vị, tiền tệ), hiệu lực; với BĐS gắn `re_project_id` (FR-11.13) | [MỚI] |
| FR-17.21 | **Không có nguồn thì không có claim:** bước sinh chỉ được dùng claim đã duyệt còn hiệu lực tại **ngày đăng dự kiến**; thiếu claim thì viết không có claim đó (không đoán, không làm tròn khác nguồn) | [MỚI] |
| FR-17.22 | **Verifier kiểm claim** (mở rộng FR-A.6): trích mọi số, %, giá, ngày, diện tích, tên dự án trong caption, chữ trên hình (OCR) và kịch bản; khớp với `kb_claims` còn hiệu lực; lệch hoặc không có nguồn → BLOCK; claim hết hạn trước giờ đăng → bài tự về NEEDS_EDIT và báo người phụ trách | [MỚI] |
| FR-17.23 | Khi một nguồn KB hết hạn hoặc bị thu hồi: mọi bài chưa đăng dùng claim của nguồn đó về NEEDS_EDIT; bài đã đăng được liệt kê để người quyết định sửa/gỡ (gỡ là R3) | [MỚI] |
| FR-17.24 | Brand Kit và KB cách ly theo tenant và khách; không dùng KB của khách này cho khách khác | [MỚI] |

#### 4.17.4 Compliance Checker và khai báo AI (C5)

**Điều đã kiểm trên tài liệu chính thức của Meta (Phụ lục E):**

- **Nội dung organic:** Meta yêu cầu người đăng khai báo khi bài có **ảnh hoặc video chân thực (photorealistic), hoặc âm thanh nghe như thật**, do AI tạo hoặc chỉnh sửa đáng kể; không cần khai báo với tranh vẽ, hoạt hình, hiệu ứng rõ ràng, hoặc chỉnh nhỏ (làm mờ nền, lọc màu). Nội dung đã được Meta gắn nhãn từ metadata thì không cần tự khai báo. Không khai báo mà bị phát hiện thì bài **không được đề xuất** cho người mới (Explore, gợi ý Reels/Feed); tái phạm có thể ảnh hưởng cả tài khoản. Nhãn hiện tên là **"AI content"** (Transparency Center, cập nhật 02/12/2026). Trang khác trên Help Center (theo nguồn bên thứ ba trích lại) ghi chỉ bắt buộc với video và âm thanh, không bắt buộc với ảnh; spec theo mức chặt hơn của Transparency Center.
- **Metadata:** Meta đọc tín hiệu theo chuẩn **C2PA và IPTC** để tự gắn nhãn; nhãn "AI content" hiện trên bài khi tạo bằng AI, trong menu khi chỉ chỉnh bằng AI.
- **Quảng cáo:** Meta tự gắn nhãn "AI info" cho ad tạo hoặc chỉnh đáng kể bằng công cụ AI của Meta, và cho ad Meta phát hiện được tín hiệu chuẩn ngành (ví dụ C2PA) từ công cụ bên thứ ba (Meta Business Help Center, theo bản trích từ tìm kiếm; trang không tải trực tiếp được → cần kiểm lại). Với công cụ bên thứ ba **không nhúng tín hiệu**, Meta có thể không gắn nhãn.
- **Tham số API khai báo AI:** IG có `is_ai_generated` khi tạo container (với carousel chỉ đặt ở container cha); FB Reels có `is_ai_generated` khi publish; bài FB qua `/{page_id}/feed`: tài liệu Posts không liệt kê tham số này khi tạo, Graph API v27.0 (04/11/2026) cho đặt `is_ai_generated` khi **sửa** bài (`POST /{page-post-id}`). Ảnh qua `/{page_id}/photos`: **cần kiểm**.

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-17.25 | **Compliance Checker** chạy trên mọi nội dung trước khi lên lịch, cho một trong ba kết quả: **PASS**, **NEEDS_EDIT**, **BLOCK**. Dùng lại bộ luật pre-flight 4.10.1 (từ cấm FR-10.10, landing page FR-10.13, danh mục đặc biệt, ngành hạn chế) và thêm luật content: claim (FR-17.22), khai báo AI (FR-17.27), định dạng theo vị trí (FR-17.9), chữ trên hình (FR-17.13), hình méo (FR-17.14), quyền hình ảnh (FR-17.17), Brand Kit (logo, màu, từ cấm). Kết quả WARN của pre-flight ánh xạ sang NEEDS_EDIT | [MỚI] |
| FR-17.26 | **BLOCK không được lên lịch** (API, UI và job đều chặn); NEEDS_EDIT phải sửa và kiểm lại; kết quả và phiên bản bộ luật lưu `content_compliance_checks` | [MỚI] |
| FR-17.27 | **Tự gắn cờ cần khai báo AI** (`ai_disclosure_required`) khi asset có nguồn "sinh AI"/"chỉnh sửa AI đáng kể" và loại là ảnh/video chân thực hoặc âm thanh giống thật (theo provenance FR-17.11 và lựa chọn của người duyệt); không tự bỏ cờ | [MỚI] |
| FR-17.28 | **Đặt khai báo khi đăng:** IG đặt `is_ai_generated=true` khi tạo container; FB Reels đặt khi publish; bài FB feed/ảnh: nếu API tạo bài không nhận tham số thì (a) đặt `is_ai_generated=true` bằng lệnh sửa ngay sau khi tạo bài hẹn giờ và **đọc lại** để xác minh trước giờ đăng (sửa bài đang hẹn giờ có được không: **cần kiểm** trên Page thử), hoặc (b) chuyển cho người khai báo thủ công trên Meta Business Suite và xác nhận trong RNOSAI. Không xác minh được khai báo thì không đăng | [MỚI] |
| FR-17.29 | Bỏ khai báo AI (`is_ai_generated=false`) là R3 và không bao giờ tự động (`never_auto: ai_disclosure_remove`); chỉ dùng để sửa khai báo nhầm, có lý do | [MỚI] |
| FR-17.30 | **Bất động sản:** (v2.5: khách có `HOUSING` thì mọi bài là CA3 theo FR-17.44; quy tắc dưới đây vẫn áp cho chữ "ảnh minh họa") ảnh AI hoặc ảnh chỉnh AI đáng kể của dự án luôn ở mức duyệt **≥ CA2** và bắt buộc có chữ **"ảnh minh họa"** trên hình và trong caption (kiểm bằng OCR + so chuỗi); thiếu → BLOCK | [MỚI] |
| FR-17.31 | Tài khoản thường xuyên đăng người do AI tạo phải dùng nhãn tài khoản của Meta ("AI-generated Page"/"AI-generated profile"); hệ thống cảnh báo khi tỷ lệ bài có người AI vượt `ai_disclosure.account_label_warn_share` (null = tắt) | [MỚI] |

#### 4.17.5 Mức duyệt nội dung CA1–CA3

Anh gọi là L1–L3; spec đặt mã **CA1–CA3** để không trùng thang tự chủ L0–L3 (4.7.1). Ngưỡng và tiêu chí là tham số (Phụ lục A `content_approval`), giá trị anh đề xuất, cần chỉnh theo vận hành. (v2.5) Anh đã chốt: CA1 tự duyệt có điều kiện; CA3 gồm 4 Special Ad Categories của Meta.

| Mức | Khi nào | Ai duyệt (vai trò RBAC theo tenant, D6) | Tự duyệt? |
|---|---|---|---|
| CA1 | Bài thường theo template (FR-17.7), không claim giá, không ảnh người thật, không ảnh/video AI chân thực | Editor | (v2.5) Có, **tắt mặc định**, bật theo tenant; chỉ khi đạt **cả** điều kiện FR-17.37 |
| CA2 | Có claim giá/khuyến mãi; ảnh người thật; ảnh/video AI chân thực; **mọi ảnh AI bất động sản** (FR-17.30) | Editor **và** Account Manager (hai người khác nhau) | Không |
| CA3 | (v2.5) Khách hoặc nội dung thuộc **Special Ad Categories** (HOUSING, EMPLOYMENT, FINANCIAL_PRODUCTS_SERVICES, ISSUES_ELECTIONS_POLITICS; FR-17.44); ngành nhạy cảm khác (danh sách theo tenant, liên kết 4.10.1); chế độ khủng hoảng do Admin bật cho khách | (v2.6) Approver nội bộ **rồi** khách hàng người duyệt (portal), lần lượt; ngoại lệ uỷ quyền FR-17.48 | Không |

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-17.32 | Mức duyệt tính bằng code từ đặc điểm nội dung (claim, loại asset, provenance, ngành, chế độ khủng hoảng), lấy mức **cao nhất**; người chỉ được nâng mức, không hạ | [MỚI] |
| FR-17.33 | Gắn vào RBAC theo tenant (1.4): caps `content:approve_ca1`, `content:approve_ca2_editor`, `content:approve_ca2_am`, `content:approve_ca3`; người tạo không tự duyệt bài của mình ở CA2/CA3 | [MỚI] |
| FR-17.34 | Sửa nội dung sau khi duyệt → huỷ duyệt, kiểm lại; duyệt có hạn (`content_approval.approval_ttl_hours`, null = đến giờ đăng) | [MỚI] |
| FR-17.35 | Chế độ khủng hoảng theo khách: mọi bài chưa đăng về CA3 và tạm dừng đăng của khách đó cho đến khi Approver mở lại | [MỚI] |
| FR-17.36 | Lịch sử duyệt, lý do từ chối lưu `content_approvals`; lý do từ chối dùng để xếp hạng gợi ý (như FR-7.45), không tự đổi luật | [MỚI] |
| FR-17.37 | (v2.5) **Tự duyệt CA1** chỉ khi tenant bật `content_approval.ca1_auto_approve` (MĐ false) cho khách đó **và** đạt **tất cả**: (1) Compliance Checker PASS **và** bài dùng template đã duyệt (`template_id` có trạng thái đã duyệt, không sửa cấu trúc); (2) không có claim giá, lãi suất, khuyến mãi (theo loại claim trong KB và bộ phát hiện số/từ khoá); (3) không có ảnh người thật, không có ảnh/video AI chân thực (theo provenance FR-17.11); (4) khách và nội dung không thuộc ngành nhạy cảm/SAC (FR-17.44); (5) **Trust Score của loại bài** đạt ngưỡng sau shadow (FR-17.38); (6) không trùng ý bài gần đây (FR-17.39). Thiếu dữ liệu để kết luận một điều kiện → coi như không đạt, chuyển Editor | [MỚI] |
| FR-17.38 | (v2.5) **Trust Score loại bài** (theo khách × template/pillar): chạy shadow tối thiểu `ca1_trust.min_shadow_posts` bài trong `ca1_trust.window_days` ngày, hệ thống ghi "sẽ tự duyệt" nhưng Editor vẫn duyệt; điểm = tỷ lệ bài shadow được Editor duyệt nguyên văn, không sửa; đạt khi ≥ `ca1_trust.min_agreement_rate` và tỷ lệ bị từ chối ≤ `ca1_auto_max_reject_rate`. Tính bằng code, dùng chung khung 4.7.8, không dùng LLM. Rớt ngưỡng → tắt tự duyệt cho loại bài đó, báo Editor | [MỚI] |
| FR-17.39 | (v2.5) **Chống trùng ý:** so bài mới với bài đã đăng hoặc đã lên lịch của cùng khách trong `ca1_dedup.window_days` (MĐ 14, cần duyệt); cách đo `ca1_dedup.method` (MĐ `text_shingle_jaccard` bằng code; phương án khác là embedding, cần anh chọn model nên để null) và ngưỡng `ca1_dedup.max_similarity` (null = anh đặt). Vượt ngưỡng → không tự duyệt, chuyển Editor kèm bài giống nhất | [MỚI] |
| FR-17.40 | (v2.5) **Log mọi bài tự duyệt** trong `content_auto_approvals`: kết quả từng điều kiện, phiên bản bộ luật, Trust Score lúc duyệt, bài giống nhất và độ giống; hiển thị nhãn "tự duyệt" trên lịch và báo cáo tuần | [MỚI] |
| FR-17.41 | (v2.5) Bài tự duyệt vẫn qua kiểm lại ngay trước khi đẩy lên Meta (FR-18.1); trước giờ đăng, Editor huỷ được bằng một nút (R1) | [MỚI] |
| FR-17.42 | (v2.5) **Nút gỡ nhanh** cho bài tự duyệt đã đăng: Approver/Admin tenant bấm một lần là gỡ (người bấm đóng vai người duyệt R3, bắt buộc lý do, ghi audit); Editor/AM bấm thì tạo CR R3 khẩn, báo Approver ngay. Gỡ nhanh tự hạ Trust Score loại bài và tạm tắt tự duyệt của loại đó cho đến khi Editor bật lại | [MỚI] |
| FR-17.43 | (v2.5) Mọi ngưỡng tự duyệt là tham số đề xuất của PTT, **không phải quy định của Meta**; tenant không được đặt rộng hơn mức trần nền tảng (Admin PTT) | [MỚI] |
| FR-17.44 | (v2.5) **CA3 theo Special Ad Categories:** nội dung, creative và bài organic của khách có `sac_categories` (FR-10.18), hoặc nội dung được phát hiện thuộc nhà ở, việc làm, sản phẩm/dịch vụ tài chính, vấn đề xã hội/bầu cử/chính trị (từ điển theo tenant + người gắn), luôn ở **CA3**. Phạm vi: nội dung, creative, bài organic, campaign mới, đổi targeting/creative campaign SAC (FR-10.21). Đổi ngân sách ±10% campaign SAC không bắt CA3 (`sac.budget_changes_require_ca3`, MĐ false). (v2.6) CA3 áp theo **ngành của khách** (`sac_categories`), kể cả campaign khai `NONE` vì chỉ nhắm Việt Nam | [MỚI] |
| FR-17.45 | (v2.5, sửa v2.6) **SLA duyệt CA3 theo giờ làm việc:** Approver `ca3.internal_sla_business_hours` (MĐ 4), khách `ca3.client_sla_business_hours` (MĐ 24), tổng tối đa `ca3.total_sla_business_hours` (MĐ 48); giá trị anh đề xuất, không phải quy định của Meta. Đồng hồ chỉ chạy trong giờ làm việc theo lịch của tenant (`business_calendars`, múi giờ MĐ `Asia/Ho_Chi_Minh`, ngày lễ theo tenant). Hàng đợi CA3 theo khách để AM theo dõi; phần lớn việc của khách BĐS sẽ đi CA3 | [MỚI] |
| FR-17.46 | (v2.5, sửa v2.6) Khách người duyệt CA3 trên portal chỉ thấy và duyệt nội dung của chính khách; mỗi khách có BĐS phải có ít nhất một tài khoản khách người duyệt hoặc uỷ quyền còn hiệu lực, thiếu thì cảnh báo khi onboarding và không gửi được bài CA3 | [MỚI] |
| FR-17.47 | (v2.6) **Duyệt lần lượt hai bước:** (1) Approver nội bộ xác nhận tuân thủ chính sách Meta, đúng category (FR-10.22), claim có trong KB và còn hạn, targeting hợp lệ; (2) khách xác nhận giá, pháp lý dự án, tiến độ, ưu đãi và chịu trách nhiệm về thông tin đó. Khách chỉ thấy bài sau khi Approver duyệt. Một bên từ chối → về Editor sửa, gửi lại từ bước (1); sửa sau khi đã duyệt bất kỳ bước nào → huỷ duyệt cả hai (FR-17.34) | [MỚI] |
| FR-17.48 | (v2.6) **Ngoại lệ uỷ quyền:** khách uỷ quyền **bằng văn bản** cho Approver duyệt thay với nội dung dùng **template cố định** và **chỉ** dùng claim khách đã duyệt trước (danh sách `kb_claim_id` trong uỷ quyền). Lưu `client_delegations`: bằng chứng (file văn bản đã ký, lưu theo tenant, không commit), người ký phía khách, phạm vi (template, claim), hiệu lực từ–đến, trạng thái, thu hồi (ai, khi nào). Bài có claim mới, claim ngoài phạm vi, claim đã hết hạn, hoặc template đã sửa → vẫn cần khách duyệt. Uỷ quyền hết hạn hoặc bị thu hồi → bài đang chờ chuyển về luồng hai bước | [MỚI] |
| FR-17.49 | (v2.6) **Nhắc và chuyển:** nhắc người đang giữ bước khi đã dùng 50% và 80% SLA của bước (`ca3.reminder_pcts` = [50, 80]); quá SLA Approver → chuyển cho Approver dự phòng (`ca3.backup_approver_ids` theo tenant/khách) và báo Admin tenant; quá SLA khách → nhắc AM liên hệ khách, chưa EXPIRED cho đến khi quá tổng | [MỚI] |
| FR-17.50 | (v2.6) **Quá hạn tổng → EXPIRED**, hệ thống **không bao giờ tự duyệt**; bài EXPIRED không đăng, phải dời lịch và gửi duyệt lại từ bước (1); ghi audit và báo Editor, AM | [MỚI] |
| FR-17.51 | (v2.6) **Kiểm khi lập lịch:** bài CA3 chỉ được lên lịch (và gửi duyệt) khi giờ đăng cách thời điểm gửi duyệt ít nhất `ca3.min_lead_business_hours` (MĐ 48) giờ làm việc; không đủ → chặn, gợi ý giờ sớm nhất hợp lệ. Bài dùng uỷ quyền (FR-17.48) dùng cùng quy tắc với SLA Approver (MĐ vẫn 48, tham số riêng `ca3.min_lead_business_hours_delegated`) | [MỚI] |

**Trạng thái duyệt CA3 (v2.6):**

| Trạng thái | Nghĩa | Chuyển tiếp |
|---|---|---|
| `DRAFT` | Editor soạn | → `PENDING_INTERNAL` khi gửi (kiểm FR-17.51) |
| `PENDING_INTERNAL` | Chờ Approver nội bộ | → `PENDING_CLIENT` (Approver duyệt); → `APPROVED` (Approver duyệt, uỷ quyền hợp lệ FR-17.48); → `REJECTED`; → `ESCALATED` (quá SLA Approver); → `EXPIRED` |
| `ESCALATED` | Đã chuyển Approver dự phòng | → như `PENDING_INTERNAL` |
| `PENDING_CLIENT` | Chờ khách | → `APPROVED`; → `REJECTED`; → `EXPIRED` (quá SLA tổng) |
| `APPROVED` | Đủ duyệt | → `DRAFT` nếu sửa nội dung; hết `approval_ttl_hours` → `EXPIRED` |
| `REJECTED` | Một bên từ chối (lưu bên nào, lý do) | → `DRAFT` |
| `EXPIRED` | Quá hạn, không tự duyệt | → `DRAFT` sau khi dời lịch (FR-17.50) |

CR của phần ads có CA3 (FR-10.21) dùng cùng hai bước: CR ở `PENDING_APPROVAL` có thêm trường `approval_stage` (`internal`/`client`/`delegated`) và hạn theo SLA CA3; sơ đồ trạng thái CR ở 3.8 không đổi.

**Dữ liệu:** `content_pillars`, `content_calendar`, `content_items`, `content_variants`, `content_assets`, `asset_provenance`, `brand_kits`, `kb_sources`, `kb_claims`, `content_compliance_checks`, `content_approvals`, `content_generation_costs`; (v2.5) `content_auto_approvals`, `content_trust_scores`.

**Nghiệm thu:** AC-34–AC-38, (v2.5) AC-43, AC-46 (mục 8).

### 4.18 M18 – Publishing & Engagement [MỚI v2.4]

**Mục tiêu:** đăng nội dung đã duyệt lên Facebook Page và Instagram đúng giờ, có kill switch, đo hiệu quả organic, đề xuất boost qua luồng ads, và (tuỳ chọn) gợi ý trả lời comment/inbox. Đi qua **MetaGateway** (3.4), dùng chung token vault, log `meta_api_calls`, ngân sách quota và audit.

**Điều đã kiểm trên tài liệu chính thức của Meta (Phụ lục E):**

- **FB Page, bài feed:** `POST /{page_id}/feed` với `published=false` và `scheduled_publish_time`; giờ đăng phải cách lúc gọi **10 phút đến 30 ngày**; nên đọc lại `scheduled_publish_time` sau khi tạo. Cần Page access token; quyền theo tài liệu Posts: `pages_manage_engagement`, `pages_manage_posts`, `pages_read_engagement`, `pages_read_user_engagement` (tên như trong tài liệu), thêm `publish_video` khi đăng video; người dùng phải làm được task CREATE_CONTENT, MANAGE, MODERATE trên Page. Ảnh qua `/{page_id}/photos`. Xoá bài: `DELETE /{page_post_id}`. App chỉ sửa được bài do chính app tạo. Quyền mở rộng cần App Review.
- **FB Reels:** `/{page_id}/video_reels` (khởi tạo, tải lên, publish với `video_state` DRAFT/SCHEDULED/PUBLISHED); hẹn giờ phải > 10 phút và **trong 29 ngày**; giới hạn **30 Reels qua API mỗi 24 giờ** mỗi Page; quyền `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`.
- **Facebook Group:** Groups API và quyền `publish_to_groups` bị ngừng ở Graph API v19.0, gỡ khỏi mọi phiên bản từ 22/04/2024 (blog Meta for Developers 23/01/2024) → **không hỗ trợ**.
- **Instagram:** chỉ tài khoản chuyên nghiệp (Business hoặc Creator). Đăng hai bước: `POST /{ig_id}/media` tạo container → `POST /{ig_id}/media_publish`. **API không có hẹn giờ phía Meta**; container không publish trong **24 giờ** thì hết hạn (EXPIRED); kiểm `status_code` (khuyên mỗi phút, tối đa 5 phút). Media phải nằm trên máy chủ công khai; ảnh chỉ JPEG. Quyền: đăng nhập bằng Facebook Login for Business → `instagram_basic`, `instagram_content_publish`, `pages_read_engagement` (thêm `ads_management`, `ads_read` nếu người dùng có vai trò qua Business Manager); đăng nhập bằng Business Login for Instagram → `instagram_business_basic`, `instagram_business_content_publish`. Page liên kết có thể yêu cầu **Page Publishing Authorization (PPA)** trước khi đăng được.
- **(v2.5) Ba thiết lập Instagram API và lựa chọn của spec** (Phụ lục E, mục v2.5):

| | Unified Login (**đường chính**, anh chốt) | Instagram Login | Facebook Login |
|---|---|---|---|
| Khách đăng nhập bằng | Instagram hoặc Facebook | Instagram | Facebook |
| Cần Facebook Page | Không | Không | Có |
| Cần business portfolio | Có | Không | Tuỳ cấu hình |
| Token | Business Integration System User access token (thuộc business portfolio của khách) | Instagram User access token | Facebook User hoặc Page access token |
| Host API | `graph.facebook.com` | `graph.instagram.com` | `graph.facebook.com` |
| Họ quyền | `instagram_*` (quyền Facebook Login for Business) | `instagram_business_*` | `instagram_*` + quyền Page |
| Kiểu đăng nhập của app | Facebook Login for Business | Business Login for Instagram | Facebook Login for Business |

**Bảng quyền** (cột Unified Login theo trang Permissions của Unified Login; hai cột còn lại theo trang App Review):

| Chức năng | Unified Login (dùng) | Instagram Login | Facebook Login |
|---|---|---|---|
| Thông tin cơ bản | `instagram_basic` | `instagram_business_basic` | `instagram_basic` |
| Đăng bài | `instagram_content_publish` (*) | `instagram_business_content_publishing` (*) | `instagram_content_publishing` (*) |
| Comment | `instagram_manage_comments` | `instagram_business_manage_comments` | `instagram_manage_comments` |
| Nhắn tin, private reply | `instagram_manage_messages` | `instagram_business_manage_messages` | `instagram_manage_messages` |
| Insights | `instagram_manage_insights` | `instagram_business_manage_insights` (theo trang Permissions) | `instagram_manage_insights` |
| Ads | `ads_management`, `ads_read` | không có | `ads_management`, `ads_read` (khi vai trò Page cấp qua Business Manager) |
| Quản lý token | `business_management` | không có | `business_management` |
| FB Page (cấu hình riêng, FR-1.14) | `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `pages_manage_engagement`, `publish_video`, `pages_messaging` | không có | như cột Unified |

(*) Tên quyền đăng bài lệch giữa các trang chính thức: trang App Review ghi `..._content_publishing`; trang Permissions của Unified Login, Facebook Login for Business và Content Publishing ghi `..._content_publish`. **Phải đối chiếu tên chính xác trong App Dashboard** trước khi khai scope và nộp App Review.

- **Quota IG:** tài liệu Meta nêu **hai số khác nhau**: hướng dẫn Content Publishing ghi 100 bài qua API mỗi 24 giờ; cùng trang, mục carousel ghi 50; tham chiếu `content_publishing_limit` ghi `quota_total` "hiện là 50", `quota_duration` 86400 giây. Spec **đọc `quota_usage` và `config{quota_total, quota_duration}` thật** trước mỗi lần publish, không cố định số.

#### 4.18.1 Đăng bài (C6)

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-18.1 | Chỉ nội dung đã duyệt đủ mức CA và Compliance PASS (kiểm lại ngay trước khi đẩy lên Meta, vì claim/nguồn có thể hết hạn) mới tạo được `publish_jobs` | [MỚI] |
| FR-18.2 | **Kết nối kênh** (`publish_targets`): FB Page, IG chuyên nghiệp; đọc và lưu loại tài khoản IG, quyền đã cấp, trạng thái PPA nếu đọc được (cần kiểm), lỗi kết nối; IG cá nhân không kết nối được. (v2.5) IG kết nối qua Unified Login (FR-1.12), Page qua cấu hình Facebook Login for Business riêng (FR-1.14); `login_type` = `unified` hoặc `fb_login_business` | [MỚI] |
| FR-18.3 | **FB feed/ảnh, chế độ hẹn giờ Meta** (`publishing.fb_mode = meta_scheduled`): job đẩy bài lên Meta với `published=false`, `scheduled_publish_time` khi giờ đăng vào cửa sổ `publishing.fb_push_ahead_hours` (MĐ 24 giờ, cần duyệt; tối đa 30 ngày theo Meta, tối thiểu 10 phút); bài xa hơn giữ ở hàng đợi nội bộ. Sau khi tạo, đọc lại `scheduled_publish_time` và `is_published` | [MỚI] |
| FR-18.4 | **FB, chế độ đăng ngay từ hàng đợi nội bộ** (`fb_mode = internal_publish`): đến giờ thì gọi đăng `published=true`. Chế độ này cho kill switch tức thời nhưng độ đúng giờ phụ thuộc bộ lập lịch RNOSAI. Chế độ mặc định là tham số theo tenant | [MỚI] |
| FR-18.5 | **FB Reels:** dùng `video_reels` với `video_state=SCHEDULED` khi trong 29 ngày; kiểm hạn mức 30 Reels/24 giờ/Page bằng bộ đếm nội bộ; đặt `is_ai_generated` khi cần (FR-17.28) | [MỚI] |
| FR-18.6 | **IG:** lịch luôn ở nội bộ. Tạo container trước giờ đăng `publishing.ig_container_lead_minutes` (MĐ 30, cần duyệt; phải < 24 giờ), kiểm `status_code` = FINISHED, rồi `media_publish` đúng giờ; carousel: tạo container con, rồi container cha (đặt `is_ai_generated` ở cha) | [MỚI] |
| FR-18.7 | **Quota IG:** trước mỗi `media_publish` đọc `content_publishing_limit` (`quota_usage`, `config`); nếu còn < `publishing.ig_quota_reserve` bài thì không đăng bài ưu tiên thấp, báo người; không cố định 50 hay 100 trong code | [MỚI] |
| FR-18.8 | Quota gọi API (BUC/Page/app) tính chung với phần ads trong MetaGateway (4.9.6); hàng ưu tiên: kill switch/huỷ > đăng đúng giờ > đọc insights > việc nền | [MỚI] |
| FR-18.9 | **Lịch xa hơn 30 ngày** (FB) hoặc bất kỳ lịch IG: giữ nội bộ; job quét mỗi `publishing.scheduler_tick_seconds` (MĐ 30) | [MỚI] |
| FR-18.10 | Đọc lại sau khi đăng: id bài, permalink, thời điểm đăng thật; tính độ lệch giờ cho KPI (8.1); thất bại thì thử lại theo lỗi (Phụ lục D), quá số lần → báo người, không đăng muộn quá `publishing.max_late_minutes` (null = luôn hỏi người) | [MỚI] |
| FR-18.11 | **Gỡ bài đã đăng** (`DELETE /{page_post_id}`; IG xoá media qua API: **cần kiểm**) là **R3**: Editor đề xuất, Approver duyệt; agent không có quyền tự gỡ. **Sửa caption bài đã đăng** là R3 (giống sửa nội dung ad đang chạy). Hẹn lại/huỷ bài chưa đăng là R1 nếu do người phụ trách làm | [MỚI] |
| FR-18.12 | Không hỗ trợ Facebook Group, Threads, TikTok, YouTube (UI không có lựa chọn) | [MỚI] |
| FR-18.29 | (v2.5) Mọi lệnh gọi IG qua Unified Login gửi tới `graph.facebook.com` với **IG account id** trong đường dẫn; không dùng `/me` làm IG id (với token này `/me` là system user) | [MỚI] |
| FR-18.30 | (v2.5) Đăng FB Page dùng Page access token lấy từ kết nối Facebook Login for Business (FR-1.14); IG và Page của cùng khách có thể nằm ở hai kết nối khác nhau, `publish_targets` lưu kết nối nguồn của từng kênh | [MỚI] |
| FR-18.31 | (v2.5) Webhook: đăng ký các trường `comments`, `live_comments`, tin nhắn cho từng IG account sau khi khách kết nối; chống trùng thông báo khi chuyển đổi kết nối cũ/mới | [MỚI] |
| FR-18.32 | (v2.5) **App Review:** để kết nối khách không có vai trò trên app, **mỗi quyền** trong cấu hình cần Advanced Access qua App Review và app ở **Live mode**; nếu app đã có Advanced Access cho quyền đó (ví dụ từ Instagram API with Facebook Login) thì không phải xin lại. Hồ sơ gồm screencast từng quyền, hướng dẫn đăng nhập cho người duyệt, cài đặt app (icon, Privacy Policy URL, danh mục, email), ít nhất 1 lệnh gọi API thành công cho một số quyền. Business Verification: **cần kiểm**. Test user không được hỗ trợ, test bằng IG chuyên nghiệp thật mời làm Instagram Tester. Gộp vào cổng "Mở bán SaaS" (TS.9, TS.10) | [MỚI] |

#### 4.18.2 Kill switch đăng bài

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-18.13 | Thêm cấp **K6 – Đăng bài nội dung** (theo tenant, khách hoặc kênh). K0, K1, K2 cũng chặn đăng bài trong phạm vi của chúng. Bật K6 → **trong 1 phút** (`publishing.kill_sla_seconds`, MĐ 60 theo anh, cần duyệt): (a) worker đăng kiểm cờ trước **mỗi** lệnh gọi, không gọi mới; (b) job IG chưa publish bị giữ (container hết hạn tự nhiên sau 24 giờ); (c) với bài FB/Reels **đã đẩy lên lịch Meta**, gọi API huỷ: `DELETE /{page_post_id}` cho bài feed hẹn giờ (`is_published=false`); cách huỷ Reels hẹn giờ: **cần kiểm** | [MỚI] |
| FR-18.14 | **Giới hạn phải ghi rõ:** (1) bài đã đăng không bị gỡ bởi kill switch (gỡ là R3, người quyết); (2) bài hẹn giờ trên Meta có giờ đăng rơi vào thời gian đang huỷ có thể vẫn lên; (3) số bài cần huỷ lớn có thể chạm rate limit, huỷ theo thứ tự giờ đăng gần nhất trước; (4) xoá bài hẹn giờ là mất bài trên Meta, khi tắt kill switch phải đẩy lại từ hàng đợi nội bộ. Vì vậy MĐ `fb_push_ahead_hours` nhỏ (24 giờ) để ít bài nằm trên Meta | [MỚI] |
| FR-18.15 | Sau khi bật, hiển thị danh sách: đã dừng nội bộ, đã huỷ trên Meta, huỷ lỗi (cần người xử lý tay), đã lỡ đăng; ghi audit, báo in-app + Zalo | [MỚI] |
| FR-18.16 | Breaker **CB-12** (đăng bài lỗi liên tục, 4.9.7) và test kill switch đăng bài định kỳ trên Page/IG thử | [MỚI] |

#### 4.18.3 Hiệu quả organic và boost (C7)

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-18.17 | Đọc insights bài và Page/IG (reach, tương tác, lượt xem video, click) theo lịch; tên metric theo phiên bản Graph API: **cần kiểm** (Meta có trang metric đã ngừng) | [MỚI] |
| FR-18.18 | Xếp hạng bài theo mục tiêu pillar (tương tác/reach/click) so trung vị của chính khách (`content.top_post_percentile`, null = anh đặt), đủ dữ liệu tối thiểu | [MỚI] |
| FR-18.19 | **PB-15 Đề xuất boost:** bài tốt + Compliance PASS còn hiệu lực + claim còn hạn → đề xuất tạo ad từ bài đã đăng; đi qua **ChangeRequest của phần ads**: tạo nháp `PAUSED` (R1), bật `ACTIVE` luôn cần người (R3), ngân sách theo ma trận R, trần tự áp dụng 10% (D2), trần cứng ngày/tháng, CB-08/CB-10 | [MỚI] |
| FR-18.20 | Ad boost dùng nội dung đã khai báo AI vẫn mang thông tin khai báo/metadata; trường tạo ad từ bài có sẵn qua Marketing API: **cần kiểm** | [MỚI] |
| FR-18.21 | Báo cáo content trong báo cáo tuần (FR-3.12): đã đăng gì, hiệu quả, bài được boost và kết quả (nhãn "chỉ báo yếu" theo FR-6.11) | [MỚI] |

#### 4.18.4 Bình luận và inbox (C8, tuỳ chọn)

**Điều đã kiểm (Phụ lục E):** Messenger và IG Direct có **cửa sổ nhắn tin chuẩn 24 giờ** từ tương tác của người dùng (tới 7 ngày nếu tin đầu tiên đến từ quảng cáo Click-to-Messenger/Click-to-Direct); ngoài cửa sổ chỉ gửi được tin có tag phù hợp; IG Messaging có tag Human Agent cho người trả lời. Quyền: FB comment `pages_manage_engagement`, tin nhắn Page `pages_messaging`; IG comment `instagram_manage_comments` (Facebook Login) hoặc `instagram_business_manage_comments` (Instagram Login), trả lời riêng cần thêm `instagram_manage_messages`; IG Messaging dùng `instagram_manage_messages` cùng các quyền Page liên quan.

**(v2.5) Đã kiểm thêm và sửa cho nhất quán:** có **ba khung thời gian khác nhau**, không được trộn: (1) **trả lời công khai comment** (`POST /{ig-comment-id}/replies?message=...`) không có cửa sổ nhắn tin; giới hạn: chỉ trả lời comment cấp 1 (trả lời vào reply sẽ gắn vào comment cấp 1), không trả lời comment đã ẩn, không trả lời comment trên video live; (2) **private reply** (`POST /{ig_id}/messages` với `recipient.comment_id`): chỉ **1 tin** cho mỗi comment, trong **7 ngày** từ lúc comment (IG Live: chỉ trong lúc phát); tin tiếp theo chỉ khi người dùng phản hồi và trong **24 giờ** sau phản hồi đó; quyền với Unified Login: `instagram_basic`, `instagram_manage_comments` và thêm `instagram_manage_messages`; webhook `comments`, `live_comments`; (3) **tin nhắn inbox**: cửa sổ chuẩn 24 giờ, tới 7 ngày nếu tin đầu đến từ quảng cáo Click-to-Messenger/Click-to-Direct (số "7 ngày" này khác với 7 ngày của private reply). Trang tham chiếu `replies` liệt kê quyền theo Facebook Login (`pages_show_list`, `pages_read_engagement`); với Unified Login dùng `instagram_manage_comments` theo trang Permissions, **cần kiểm** khi test. Trả lời comment trên FB Page: endpoint và quyền **cần kiểm** (v2.4 chỉ ghi `pages_manage_engagement`). Meta không bắt người bấm gửi; ba nhóm dưới đây là **chính sách của PTT** (anh chốt).

| Nhóm | Ví dụ | Xử lý |
|---|---|---|
| (a) Tự gửi | Cảm ơn, giờ mở cửa, địa chỉ, câu hỏi có đáp án chính xác trong KB | Tự động khi tenant bật; chỉ dùng mẫu hoặc câu đã duyệt; giới hạn tần suất |
| (b) Agent soạn nháp, người bấm gửi | Hỏi giá, chính sách, so sánh sản phẩm | Nháp từ KB/Brand Kit qua Verifier; người duyệt và bấm gửi |
| (c) Chỉ người xử lý | Khiếu nại, nội dung tiêu cực, pháp lý, y tế, khủng hoảng, trẻ em | Chuyển ngay cho người, **không soạn tự động** |

| Mã | Yêu cầu | Nhãn |
|---|---|---|
| FR-18.22 | Nhận comment/tin nhắn qua webhook (Page, IG); nội dung là **dữ liệu không tin cậy**: phiên xử lý không có tool ghi (FR-9.31), làm sạch khi hiển thị (FR-9.33) | [MỚI] |
| FR-18.23 | Gợi ý trả lời chỉ từ KB/Brand Kit (claim còn hạn), qua Verifier; không trả lời được từ KB thì gợi ý câu chuyển người | [MỚI] |
| FR-18.24 | **Phân loại nhạy cảm** (khiếu nại, pháp lý, sức khoẻ, tài chính, xúc phạm, khủng hoảng, dữ liệu cá nhân; v2.5 thêm nội dung tiêu cực và trẻ em) → nhóm (c), chuyển người, không soạn nháp | [MỚI] |
| FR-18.25 | (sửa ở v2.5) **Không tự gửi** khi chưa có người duyệt; chỉ tự gửi khi tenant bật `engagement.auto_send_enabled` **và** câu được phân vào nhóm (a) (FR-18.33) **và** câu trả lời là mẫu/câu đã duyệt (`engagement.auto_send_allowlist`, FR-18.34) **và** không nhạy cảm **và** trong giới hạn tần suất (FR-18.35). Với **tin nhắn inbox** thêm điều kiện còn trong cửa sổ 24 giờ; **trả lời comment công khai không áp cửa sổ nhắn tin** | [MỚI] |
| FR-18.26 | Kiểm cửa sổ trước khi gửi tin nhắn (inbox: 24 giờ hoặc 7 ngày nếu từ quảng cáo Click-to; private reply: 7 ngày từ comment, 1 tin; tin tiếp trong 24 giờ sau khi người dùng phản hồi); quá cửa sổ thì không gửi tin quảng bá, chỉ người gửi theo tag hợp lệ (Human Agent: feature có trong danh sách App Review, điều kiện dùng cần kiểm) | [MỚI] |
| FR-18.27 | Ẩn/xoá comment là hành động người (R2), agent chỉ đề xuất; không xoá comment tự động | [MỚI] |
| FR-18.28 | Không lưu nội dung tin nhắn quá `engagement.retention_days` (null = theo chính sách dữ liệu tenant); che PII trong log | [MỚI] |
| FR-18.33 | (v2.5) **Phân nhóm a/b/c** cho từng comment/tin: luật bằng code trước (từ khoá theo tenant cho nhóm c, mẫu câu hỏi cho nhóm a), LLM phân loại sau (từ GĐC3, cờ riêng) với ngưỡng tin cậy `engagement.classifier_min_confidence` (null = anh đặt); không chắc → nhóm (b) hoặc (c), **không bao giờ** rơi về (a). Nhóm (c) luôn thắng nếu có bất kỳ dấu hiệu nào | [MỚI] |
| FR-18.34 | (v2.5) **Nhóm (a):** câu trả lời chỉ lấy từ `engagement_reply_templates` đã duyệt (cảm ơn, giờ mở cửa, địa chỉ) hoặc mục hỏi đáp trong KB có `answer_text` đã duyệt và còn hiệu lực (khớp **chính xác** theo `kb_faq_id`, không sinh câu mới, không ghép số liệu ngoài mẫu). Biến điền vào mẫu chỉ là trường có cấu trúc đã duyệt (tên khách hàng hiển thị đã làm sạch, giờ, địa chỉ) | [MỚI] |
| FR-18.35 | (v2.5) **Giới hạn tần suất** tự gửi: theo người comment/luồng (`engagement.auto_reply_max_per_user_per_day`), theo tài khoản (`auto_reply_max_per_account_per_hour`), không trả lời cùng mẫu liên tiếp cho một bài quá `auto_reply_max_same_template_per_post`; MĐ null = anh đặt; vượt → chuyển nhóm (b) | [MỚI] |
| FR-18.36 | (v2.5) **Nhóm (b):** agent soạn nháp từ KB/Brand Kit (claim còn hạn, qua Verifier); người duyệt sửa và bấm gửi; nháp có câu hỏi giá thì kèm nguồn KB cho người duyệt xem | [MỚI] |
| FR-18.37 | (v2.5) **Private reply luôn do người bấm gửi** (`never_auto: private_reply_auto`), kể cả câu thuộc nhóm (a); hệ thống hiển thị hạn còn lại (7 ngày, 1 tin) và chặn gửi khi đã dùng hoặc quá hạn | [MỚI] |
| FR-18.38 | (v2.5) **Nói rõ khi khách đang nói chuyện với bot:** câu tự gửi mang dấu hiệu tự động (`engagement.bot_disclosure_text`, chữ do tenant duyệt; `bot_disclosure_mode` MĐ `every_auto_reply`); khi người tiếp nhận thì có thể báo đã chuyển người. Yêu cầu pháp lý ở Việt Nam và nơi khác: **cần kiểm** (luật sư), spec chọn mức chặt là luôn ghi | [MỚI] |
| FR-18.39 | (v2.5) Comment là **dữ liệu không tin cậy** (FR-9.31–9.34): không có tool ghi trong phiên xử lý comment; câu lệnh trong comment không được làm đổi nhóm, mẫu, người nhận; nội dung comment không chèn nguyên văn vào câu tự gửi | [MỚI] |
| FR-18.40 | (v2.5) Mọi câu tự gửi lưu log (nhóm, mẫu, lý do khớp, người comment đã che PII); có nút "xoá câu trả lời" cho người phụ trách (R2) và tắt tự gửi theo khách/kênh ngay (thuộc K6) | [MỚI] |

**Dữ liệu:** `publish_targets`, `publish_jobs`, `publish_attempts`, `content_insights`, `engagement_threads`, `engagement_suggestions`; (v2.5) `meta_connections`, `engagement_reply_templates`, `kb_faq`, `engagement_auto_replies`.

**Nghiệm thu:** AC-39–AC-42, (v2.5) AC-44, AC-45, AC-47 (mục 8).

## 5. Mô hình dữ liệu

Postgres, SQL thô theo phong cách hiện tại, migration dạng `docs/specs/*-postgresql-ddl-*.sql` + bảng `schema_migrations`. Mọi bảng mới có **`tenant_id` NOT NULL** (cách ly tenant, RLS, mục 3.13), `client_id` khi dữ liệu thuộc một khách, `created_at` (TIMESTAMPTZ, lưu UTC). Bảng cũ được agent dùng sẽ thêm `tenant_id` (điền tenant PTT cho dữ liệu hiện có).

### 5.1 Bảng hiện có (dùng lại hoặc thay đổi)

| Bảng | Hiện trạng | Thay đổi v2 |
|---|---|---|
| `clients` | Khách hàng | Thêm `tenant_id` |
| `client_channel_accounts` | Tài khoản kênh, token mã hoá (`access_token_encrypted`) | Thêm `tenant_id`, `token_key_id`, `token_scopes`, `token_type` (system user / user), `token_last_rotated_at` |
| `daily_performance` | Insights ngày campaign/adset, `currency` cứng VND, `conversions`/`conversion_value` = 0 | Thêm `external_ad_id`, `external_ad_name` (sửa khoá duy nhất), `account_timezone`, `leads_qualified`, `conversions_platform`, `conversion_value_platform`, `tenant_id`; `currency` lấy theo ad account; **`conversion_value` = doanh thu thật từ deal CRM** (D5), giá trị Meta báo ghi vào `conversion_value_platform` |
| `meta_insights_sync_state` | Trạng thái sync | Thêm `last_hot_sync_at`, `last_structure_sync_at`, `freshness_status` |
| `meta_alerts` | Cảnh báo, `dedupe_key`, `notified_at` (chưa dùng) | Thêm `tenant_id`, `ad_account_id`, `shared_with_client`, `object_level`, `object_id`, `group_key`, `escalation_level`, `feedback` (đúng/nhầm); ghi `notified_at` |
| `campaign_write_requests` | CR hiện tại | Mở rộng thành ChangeRequest (5.2) |
| `meta_report_schedules`, `meta_report_schedule_runs` | Lịch báo cáo | Thêm `tenant_id`, kênh `in_app`, `zalo` (`slack` tuỳ chọn), loại báo cáo `daily_digest`, `weekly_digest`, `audit` |
| `meta_pixels`, `meta_conversion_rules` | Pixel, quy tắc CAPI | Dùng cho audit |
| `meta_ad_creative_links` | Registry creative | Thêm `is_backup`, `approved_for_rotation` |
| `meta_intelligence_snapshots` | Snapshot tuần | Dùng cho báo cáo tuần |
| `hub_campaign_map` | Map campaign ↔ khách, `target_cpl_vnd` | KPI mục tiêu chuyển sang `meta_kpi_targets` (giữ cột cũ để tương thích) |
| `crm_leads` | Lead, `utm_campaign` | Thêm `utm_source`, `utm_medium`, `utm_content`, `utm_term`, `meta_ad_id`, `meta_adset_id`, `click_id` (nếu dùng), `tenant_id`; dùng `lead_score` có sẵn (D4) và `converted_case_id` (ghép deal, D5) |
| `admin_audit_log` | Audit quản trị | Giữ |
| `ai_orchestrations`, `ai_tool_call_log` | Orchestrator, log tool | Dùng cho agent Meta, thêm `client_id`, chi phí |

### 5.2 Mở rộng `campaign_write_requests` (ChangeRequest)

| Cột mới | Kiểu | Ghi chú |
|---|---|---|
| `object_level` | VARCHAR | campaign / adset / ad / audience / account |
| `external_object_id` | VARCHAR | Thay cho việc chỉ có `external_campaign_id` |
| `action` | VARCHAR | Mã hành động (mục 4.9.2), thay dần `change_type` |
| `source` | VARCHAR | human / agent / playbook / rollback |
| `playbook_run_id`, `recommendation_id` | UUID | Liên kết |
| `risk_level` | VARCHAR | R0–R4 |
| `autonomy_level` | VARCHAR | L0–L3 lúc tạo |
| `policy_version`, `policy_evaluation_id` | | |
| `idempotency_key` | VARCHAR UNIQUE | |
| `precondition` | JSONB | Giá trị kỳ vọng hiện tại |
| `diff` | JSONB | |
| `currency`, `account_timezone` | | |
| `execute_after`, `expires_at`, `undo_until` | TIMESTAMPTZ | Cửa sổ trì hoãn, SLA, hoàn tác |
| `parent_cr_id` | UUID | CR gốc khi là rollback |
| `verification_status` | VARCHAR | pending / verified / degraded / rolled_back |
| `meta_response` | JSONB | Đã lọc |
| `status` | | Mở rộng theo state machine mục 3.8 |

### 5.3 Bảng mới

| Bảng | Mục đích | Cột chính |
|---|---|---|
| `meta_ad_account_settings` | Cấu hình theo ad account | `client_channel_account_id`, `timezone`, `currency`, `autonomy_level`, `policy_id`, `hot_sync_enabled`, `working_hours`, `alert_recipients`, `access_tier` |
| `meta_client_context` | Bộ nhớ agent theo khách (không PII) | `client_id`, `goals`, `primary_event`, `notes`, `retention_until` |
| `meta_kpi_targets` | KPI mục tiêu | `client_id`, phạm vi (account/campaign/adset), `metric` (CPL/CPA/CPQL/ROAS), `target`, `currency`, hiệu lực |
| `meta_entities` | Cấu trúc hiện tại | `level`, `external_id`, `parent_id`, `name`, `status`, `effective_status`, `budget`, `targeting`, `optimization`, `updated_time_meta`, `last_seen_at`; v2.2 thêm `learning_status` (LEARNING/SUCCESS/FAIL/UNKNOWN), `learning_conversions`, `last_significant_edit_at`, `special_ad_categories` |
| `meta_entity_snapshots` | Lịch sử cấu trúc | `entity_id`, `payload`, `payload_hash`, `source` (sync/cr), `captured_at` |
| `meta_insights_intraday` | Đường nóng | `ad_account_id`, `object_id`, `level`, `ts`, `spend_cumulative`, `results`, `impressions` |
| `meta_api_calls` | Log gọi Meta | `request_id`, `ad_account_id`, `endpoint`, `method`, `points_est`, `error_code`, `error_subcode`, `latency_ms` |
| `meta_policies` | Policy JSON có phiên bản | `tenant_id`, `scope` (platform/tenant/client/account/playbook), `scope_id`, `version`, `json`, `approved_by` (2 người), `active` |
| `meta_policy_evaluations` | Kết quả kiểm policy | `cr_id`, `decision`, `checks` (JSONB), `evaluated_at`, `stage` (create/approve/pre_execute) |
| `change_request_items` | Mục con của CR gộp | `cr_id`, `object_id`, `old_value`, `new_value`, `status` |
| `change_request_approvals` | Duyệt nhiều cấp | `cr_id`, `approver_id`, `role`, `decision`, `comment`, `decided_at` |
| `meta_change_verifications` | Theo dõi sau thay đổi | `cr_id`, `checkpoint_hours`, `metrics_before`, `metrics_after`, `verdict` |
| `meta_recommendations` | Đề xuất | `type`, `object_id`, `action`, `reason`, `evidence`, `expected_impact`, `confidence`, `risk_level`, `status`, `expires_at` |
| `meta_recommendation_feedback` | Phản hồi | `recommendation_id`, `decision`, `reason_code`, `comment`, `decided_by` |
| `meta_playbooks` | Cấu hình playbook | `code`, `version`, `enabled`, `max_autonomy`, `params`, `scope` |
| `meta_agent_runs`, `meta_playbook_runs` | Lượt chạy | `ad_account_id`, `trigger`, `started_at`, `finished_at`, `status`, `findings`, `cr_ids` |
| `meta_object_pins` | Ghim đối tượng | `object_id`, `pinned_by`, `reason`, `until` |
| `meta_kill_switches` | Kill switch | `tenant_id`, `level` (K0–K5), `scope_id`, `active`, `reason`, `actor`, `activated_at`, `deactivated_at` |
| `meta_circuit_breakers` | Trạng thái breaker | `scope`, `scope_id`, `type`, `state` (closed/open/half_open), `opened_at`, `reason` |
| `meta_agent_audit_log` | Audit append-only | `seq`, `ts`, `actor_type`, `actor_id`, `action`, `object`, `before`, `after`, `reason`, `evidence`, `result`, `request_id`, `prev_hash`, `hash` |
| `meta_audit_rules`, `meta_audit_runs`, `meta_audit_findings`, `meta_health_scores` | Audit chiến dịch | luật + tham số; lượt; phát hiện (mức, đối tượng, dẫn chứng, khắc phục, trạng thái); điểm theo nhóm |
| `meta_lead_attribution`, `meta_revenue_attribution` | Ghép lead/doanh thu | `lead_id`, `deal_id`/`invoice_id`, `campaign/adset/ad id`, `method`, `confidence`, `amount`, `currency` |
| `meta_quality_definitions` | Định nghĩa lead đạt chất lượng | `tenant_id`, `client_id`, `min_lead_score` (MĐ 80, D4), `score_source` (MĐ `crm_leads.lead_score`), `maturity_days` |
| `meta_lead_quality_snapshots` | Ảnh chụp điểm lead khi đủ tuổi | `tenant_id`, `lead_id`, `lead_score`, `is_qualified`, `captured_at` |
| `tenants` | Tenant SaaS | `id`, `name`, `status`, `plan_id`, `created_at`, `data_region` (nếu cần) |
| `tenant_users`, `tenant_role_assignments` | Người dùng và vai trò theo tenant (D6) | `tenant_id`, `user_id`, `role` (admin, approver, media_buyer, account_manager, client_viewer, client_approver, vai trò tuỳ biến), `client_scope` |
| `billing_plans`, `tenant_subscriptions`, `usage_meters` | Gói, đăng ký, đo lượng dùng (M14) | giới hạn gói; kỳ, trạng thái; loại đo, số lượng, kỳ |
| `client_notifications` | In-app trên portal (nếu không gộp vào bảng in-app chuẩn) | `tenant_id`, `client_id`, `user_id`, `kind`, `title`, `body`, `link`, `read_at` |
| `meta_change_batches` | Đợt thay đổi gom theo tuần (FR-7.27) | `tenant_id`, `ad_account_id`, `scheduled_at`, `status`, `cr_ids[]` |
| `meta_handoffs` | Việc chuyển cho người (FR-7.32) | `tenant_id`, `ad_account_id`, `reason_code`, `details` (không PII), `assigned_to`, `status`, `resolved_at` |
| `meta_seasonality_calendar` | Lịch mùa vụ/ngày lễ (FR-4.13) | `tenant_id`, `client_id` (null = cả tenant), `date_from`, `date_to`, `label`, `expected_effect` (tăng/giảm), `factor` (tuỳ chọn) |
| `meta_preflight_checks` | Kết quả pre-flight (FR-10.15) | `tenant_id`, `object_ref`, `ruleset_version`, `results` (JSON từng luật), `verdict` (PASS/WARN/BLOCK), `checked_at` |
| `meta_preflight_dictionaries` | Từ điển từ cấm theo tenant/ngành (FR-10.10) | `tenant_id`, `industry`, `language`, `term`, `severity` (BLOCK/WARN), `note` |
| `meta_account_health_snapshots` | Sức khoẻ ad account (FR-15.1) | `tenant_id`, `ad_account_id`, `account_status`, `disable_reason`, `spend_cap`, `amount_spent`, `balance`, `is_prepay`, `funding_ok`, `captured_at` |
| `meta_onboarding_checklist` | Checklist onboarding (FR-15.6) | `tenant_id`, `ad_account_id`, `item`, `source` (api/manual), `status`, `confirmed_by`, `confirmed_at` |
| `meta_signal_quality_snapshots` (v2.3) | EMQ, độ phủ, chống trùng, độ tươi theo dataset/sự kiện/ngày (FR-16.1) | `tenant_id`, `dataset_id`, `event_name`, `snapshot_date`, `emq_score`, `match_keys` (JSON khoá → %), `event_coverage_pct`, `dedupe` (JSON), `freshness`, `source` (api/internal) |
| `meta_capi_param_checks` (v2.3) | Kết quả kiểm tham số CAPI (FR-16.6), chỉ cờ có/không, không lưu giá trị | `tenant_id`, `event_id`, `event_name`, `checks` (JSON), `verdict`, `checked_at` |
| `meta_experiment_assignments` (v2.3) | Phân nhóm holdout/agent-làm tay (FR-6.13–6.16) | `tenant_id`, `experiment_id`, `object_ref`, `arm`, `assigned_at`, `frozen_until` |
| `meta_creative_bandit_state`, `meta_creative_tests` (v2.3) | Trạng thái bandit theo ad set, test một biến (FR-6.21–6.25) | `tenant_id`, `adset_id`, `ad_id`, `variable`, `alpha`, `beta`, `seed`, `decided_at` |
| `meta_trust_scores` (v2.3) | Trust Score theo ad account × loại hành động (FR-7.33) | `tenant_id`, `ad_account_id`, `action_type`, `date`, `acceptance_rate`, `improve_72h_rate`, `rollback_rate`, `n`, `score` |
| `meta_human_decisions` (v2.3) | Nhật ký quyết định của người (FR-7.39) | `tenant_id`, `object_ref`, `field`, `old`, `new`, `actor` (nếu biết), `detected_at`, `source` |
| `meta_shadow_actions` (v2.3) | Hành động shadow và ghép với quyết định người (FR-7.40) | `tenant_id`, `object_ref`, `action`, `proposed_at`, `matched_decision_id`, `agreement` |
| `meta_backtest_runs` (v2.3) | Kết quả backtest (FR-7.41) | `tenant_id`, `rule_or_playbook`, `version`, `period`, `metrics` (JSON), `passed`, `run_at` |
| `meta_recommendation_rank_features` (v2.3) | Đặc trưng xếp hạng theo tenant (FR-7.45) | `tenant_id`, `rec_type`, `features` (JSON), `updated_at` |
| `meta_agent_role_runs`, `meta_verifier_results` (v2.3) | Nhật ký vai trò và kết quả Verifier (FR-A.6, FR-A.9) | `tenant_id`, `role`, `run_id`, `model`, `tokens`, `cost`, `verifier_verdict`, `mismatches` (JSON) |
| `meta_project_daily` (v2.3, cần thêm) | Chi tiêu/lead/doanh thu theo dự án (FR-11.14) | `tenant_id`, `client_id`, `re_project_id`, `date`, `spend`, `leads_crm`, `qualified`, `revenue` |
| `brand_kits` (v2.4) | Brand Kit theo khách (FR-17.18) | `tenant_id`, `client_id`, `version`, `logo_asset_id`, `colors`, `fonts`, `voice`, `preferred_terms`, `banned_terms_ref`, `hashtags`, `cta_templates`, `approved_by`, `approved_at` |
| `kb_sources` (v2.4) | Nguồn KB đã duyệt (FR-17.19) | `tenant_id`, `client_id`, `title`, `file_ref`, `provided_by`, `approved_by`, `valid_from`, `valid_to`, `status` |
| `kb_claims` (v2.4) | Claim kiểm được (FR-17.20) | `tenant_id`, `client_id`, `kb_source_id`, `claim_type`, `text`, `value_num`, `unit`, `currency`, `re_project_id`, `valid_from`, `valid_to` |
| `content_pillars` (v2.4) | Content pillar (FR-17.1) | `tenant_id`, `client_id`, `name`, `objective`, `target_share`, `voice_notes` |
| `content_calendar` (v2.4) | Lịch nội dung (FR-17.2) | `tenant_id`, `client_id`, `channel` (fb_page/ig), `target_id`, `planned_at`, `timezone`, `pillar_id`, `campaign_ref`, `status` |
| `content_items`, `content_variants` (v2.4) | Bài và biến thể (FR-17.3–17.5) | `tenant_id`, `calendar_id`, `format` (post/photo/carousel/reel/story), `caption`, `script`, `claims_used` (JSON `kb_claim_id`), `variant_variable`, `ai_disclosure_required`, `approval_level` (CA1–CA3), `status` |
| `content_assets`, `asset_provenance` (v2.4) | Asset và nguồn gốc (FR-17.9–17.12) | `tenant_id`, `asset_id`, `aspect_ratio`, `mime`, `bytes`, `storage_ref`, `origin` (ai_generated/ai_edited/real/designer), `adapter`, `model_or_workflow`, `workflow_hash`, `prompt_hash`, `negative_prompt_hash`, `seed`, `params`, `input_assets`, `c2pa_present`, `iptc_written`, `talent_release` |
| `content_compliance_checks` (v2.4) | Kết quả Compliance Checker (FR-17.25) | `tenant_id`, `content_id`, `ruleset_version`, `results` (JSON), `verdict` (PASS/NEEDS_EDIT/BLOCK), `checked_at` |
| `content_approvals` (v2.4, sửa v2.6) | Duyệt CA1–CA3 (FR-17.32–17.36, FR-17.47–17.51) | `tenant_id`, `content_id`, `level`, `approver_role`, `approver_id`, `decision`, `reason`, `expires_at`; v2.6: `state` (bảng trạng thái CA3), `stage` (internal/client/delegated), `delegation_id`, `submitted_at`, `stage_due_at`, `total_due_at`, `reminders_sent`, `escalated_to` |
| `content_generation_costs` (v2.4) | Chi phí sinh (FR-17.8, FR-17.15) | `tenant_id`, `kind` (llm/image/video), `adapter`, `units`, `cost_estimate`, `currency`, `created_at` |
| `publish_targets` (v2.4) | Kênh đăng (FR-18.2) | `tenant_id`, `client_id`, `channel`, `page_id`/`ig_user_id`, `account_type`, `login_type`, `granted_permissions`, `ppa_status`, `status` |
| `publish_jobs`, `publish_attempts` (v2.4) | Việc đăng và lần thử (FR-18.1–18.10) | `tenant_id`, `content_id`, `target_id`, `planned_at`, `mode` (meta_scheduled/internal_publish/ig_two_step), `state` (QUEUED/META_SCHEDULED/CONTAINER_CREATED/PUBLISHED/CANCELLED/FAILED/ON_HOLD), `meta_object_id`, `container_id`, `published_at`, `delay_seconds`, `ai_disclosure_verified` |
| `content_insights` (v2.4) | Insights organic (FR-18.17) | `tenant_id`, `meta_object_id`, `date`, `metrics` (JSON) |
| `engagement_threads`, `engagement_suggestions` (v2.4) | Comment/inbox và gợi ý (FR-18.22–18.28) | `tenant_id`, `channel`, `thread_ref`, `last_user_message_at`, `window_expires_at`, `sensitivity`, `suggestion`, `kb_claims_used`, `decision`, `sent_by` |
| `client_delegations` (v2.6) | Uỷ quyền của khách cho Approver (FR-17.48) | `tenant_id`, `client_id`, `delegate_user_ids`, `template_ids`, `kb_claim_ids`, `evidence_ref` (file ký, lưu theo tenant), `signed_by_name`, `signed_at`, `valid_from`, `valid_to`, `status` (active/expired/revoked), `revoked_by`, `revoked_at`, `revoke_reason` |
| `business_calendars`, `business_holidays` (v2.6) | Giờ làm việc và ngày lễ theo tenant cho SLA CA3 (FR-17.45) | `tenant_id`, `timezone` (MĐ `Asia/Ho_Chi_Minh`), `weekly_hours` (JSON), `date`, `label` |
| `sac_decisions` (v2.6) | Lý do chọn category (FR-10.23) | `tenant_id`, `client_id`, `campaign_ref`/`draft_id`, `category`, `rule`, `targeted_countries`, `matched_countries`, `advertiser_country`, `list_version`, `decided_by`, `decided_at` |
| `meta_connections` (v2.5) | Kết nối đăng nhập (FR-1.12–1.16) | `tenant_id`, `client_id`, `login_type` (unified/fb_login_business), `config_id`, `client_business_id`, `token_ref` (mã hoá), `token_expires_at`, `assets` (IG id, ad account id, Page id), `granted_permissions`, `status` |
| `content_auto_approvals`, `content_trust_scores` (v2.5) | Log tự duyệt CA1 và Trust Score loại bài (FR-17.37–17.42) | `tenant_id`, `content_id`, `checks` (JSON 6 điều kiện), `ruleset_version`, `trust_score`, `nearest_content_id`, `similarity`; `client_id`, `template_id`, `shadow_posts`, `agreement_rate`, `reject_rate`, `enabled` |
| `engagement_reply_templates`, `kb_faq`, `engagement_auto_replies` (v2.5) | Mẫu đã duyệt, hỏi đáp KB, log tự gửi (FR-18.33–18.40) | `tenant_id`, `client_id`, `template_text`, `approved_by`; `question_pattern`, `answer_text`, `kb_source_id`, `valid_from`, `valid_to`; `thread_ref`, `group` (a/b/c), `template_id`/`kb_faq_id`, `sent_at` |
| `zalo_recipients` | Người nhận Zalo đã đồng ý | `tenant_id`, `user_id`, `zalo_ref` (mã hoá), `consented_at`, `active` |
| `meta_campaign_drafts`, `meta_experiments`, `meta_audiences` | Nháp, A/B test, audience | |
| `notification_outbox` | Hàng tin gửi | `tenant_id`, `channel` (in_app_ops, in_app_portal, zalo, slack, email), `recipient`, `payload`, `dedupe_key`, `status`, `attempts`, `sent_at` |

---

## 6. Danh sách tool READ/WRITE

Quy ước (giữ từ v1, bổ sung):

- Mọi tool có `client_id`, `ad_account_id`, trả về `request_id`.
- Tool **READ** dùng được cho LLM và agent. Tool **WRITE** không thực thi trực tiếp: tạo ChangeRequest và trả `change_request_id`; **LLM không được cấp tool WRITE**, chỉ recommendation engine (code) và người dùng qua UI mới gọi.
- WRITE bắt buộc `idempotency_key`, `reason`, `evidence[]`, `precondition`.
- Tiền tệ và múi giờ trả kèm mọi giá trị tiền/thời gian.

### 6.1 READ

| Tool | Input chính | Output chính | Nhãn |
|---|---|---|---|
| `list_ad_accounts` | `client_id` | `[ {id, name, timezone, currency, autonomy_level, freshness} ]` | [MỚI] |
| `list_campaigns` / `list_adsets` / `list_ads` | `ad_account_id`, `status[]`, `parent_id?`, `limit` | `[ {id, name, objective, status, effective_status, budget, currency} ]` | [NÂNG CẤP] |
| `get_insights` | `level`, `object_ids[]`, `date_preset` hoặc `time_range`, `fields[]`, `breakdowns[]` | `rows: [ {object_id, date, metrics} ]` (ngày theo múi giờ ad account) | [ĐÃ CÓ] (`graph_insights.py`) |
| `get_intraday_spend` | `ad_account_id`, `object_ids[]?` | `{as_of, spend_today, pace_vs_normal, cap_used_pct}` | [MỚI] |
| `get_ad_review_status` | `ad_ids[]` | `[ {id, effective_status, issues[]} ]` (tên trường cần kiểm) | [MỚI] |
| `detect_anomalies` | `metrics[]`, `lookback_days`, `sensitivity` | `[ {object_id, metric, value, baseline, severity} ]` | [ĐÃ CÓ] (`anomaly.py`) |
| `get_fatigue_scores` | `ad_ids[]?` | `[ {ad_id, score, signals} ]` | [MỚI] |
| `run_account_audit` (compute) | `ad_account_id`, `rule_set?` | `{run_id, score, findings[]}` | [MỚI] |
| `get_health_score` | `client_id` | `{score, by_group, trend}` | [MỚI] |
| `get_crm_outcomes` | `object_level`, `object_ids[]`, `date_range` | `{leads, qualified, revenue, cpql, roas_real, by_object[]}` (không PII) | [NÂNG CẤP] |
| `get_policy` | `ad_account_id` | Policy hiệu lực (đã gộp cấp) | [MỚI] |
| `simulate_policy` | Bản nháp hành động | `{decision, risk_level, checks[]}` | [MỚI] |
| `get_change_history` | `object_id` | `[ {cr_id, action, old, new, actor, ts, verdict} ]` | [MỚI] |
| `get_quota_status` | `ad_account_id` | `{tier, points_used, window, blocked_until}` | [MỚI] |
| `get_learning_status` (v2.2) | `adset_ids[]` | `[ {adset_id, status, conversions, last_sig_edit_at, cooldown_until} ]` | [MỚI] |
| `get_account_health` (v2.2) | `ad_account_id` | `{account_status, disable_reason, spend_cap_used_pct, funding_ok, rejected_ads_7d, checklist[]}` | [MỚI] |
| `get_signal_quality` (v2.3) | `dataset_id` hoặc `ad_account_id` | `{events: [ {event_name, emq, match_keys, coverage_pct, source} ], internal_match_key_pct}` | [MỚI] |
| `get_trust_score` (v2.3) | `ad_account_id`, `action_type?` | `{score, components, n, locked}` | [MỚI] |
| `get_experiments` (v2.3) | `client_id` | `[ {id, method, status, result, confidence, noisy} ]` | [MỚI] |
| `get_content_calendar` (v2.4) | `client_id`, `date_range` | `[ {item_id, channel, planned_at, status, approval_level, verdict} ]` | [MỚI] |
| `get_publish_limit` (v2.4) | `ig_user_id` | `{quota_usage, quota_total, quota_duration}` (đọc thật từ `content_publishing_limit`) | [MỚI] |
| `get_post_insights` (v2.4) | `meta_object_ids[]` | `[ {id, metrics} ]` | [MỚI] |
| `get_kb_claims` (v2.4) | `client_id`, `as_of` | `[ {claim_id, type, value, valid_to} ]` | [MỚI] |
| `run_preflight` (compute, v2.2) | Nội dung ad, URL, targeting, khách | `{verdict, results[]}` | [MỚI] |

### 6.2 WRITE (qua ChangeRequest)

| Tool | Input chính (ngoài trường bắt buộc) | Rủi ro MĐ | Nhãn |
|---|---|---|---|
| `propose_budget_change` | `object_level` (campaign/adset), `object_id`, `new_daily_budget` hoặc `new_lifetime_budget`, `currency` | R2/R3 theo % | [NÂNG CẤP] (hiện chỉ `daily_budget`) |
| `propose_budget_reallocation` | `items: [ {object_id, new_budget} ]`, `total_unchanged: true` | R2/R3 | [MỚI] |
| `propose_status_change` | `object_level`, `object_ids[]`, `new_status` (PAUSED/ACTIVE) | PAUSED R2, ACTIVE R3 | [MỚI] |
| `propose_rename` / `propose_url_tags` | `object_id`, `new_name` / `url_tags` | R1 / R2 | [MỚI] |
| `create_campaign_draft` | `name`, `objective`, `special_ad_categories[]`, `adsets[]`, `ads[]` (luôn PAUSED) | R1 | [NÂNG CẤP] (`ads_ops.py`) |
| `propose_ad_copy_change` | `ad_id`, `new_creative` | Nháp R1, áp dụng R3 | [NÂNG CẤP] (`ads_edit.py`) |
| `create_custom_audience` | `source` (website/engagement/customer_list), `params` | R1 (customer_list R3) | [MỚI] |
| `create_lookalike_audience` | `source_audience_id`, `country`, `ratio` | R1 | [MỚI] |
| `create_ab_test` | `hypothesis`, `variable`, `cells[]`, `budget`, `duration`, `primary_metric` | R3 | [MỚI] |
| `rollback_change` | `change_request_id`, `reason` | Theo mục 4.8.4 | [MỚI] |
| `publish_content` (v2.4) | `content_id`, `target_id`, `planned_at` | Theo CA (FR-18.1) | [MỚI] |
| `cancel_scheduled_post` (v2.4) | `publish_job_id` | R1 | [MỚI] |
| `set_ai_disclosure` (v2.4) | `meta_object_id`, `value` | true: R1; false: R3 | [MỚI] |
| `delete_post` (v2.4) | `meta_object_id`, `reason` | R3 | [MỚI] |
| `send_engagement_reply` (v2.4) | `thread_ref`, `suggestion_id` | R2 (chỉ tự gửi khi FR-18.25; v2.5: nhóm (a) trả lời comment công khai là R1) | [MỚI] |
| `send_private_reply` (v2.5) | `comment_id`, `text` | R2, luôn người bấm (`never_auto`) | [MỚI] |

Ví dụ schema rút gọn:

```json
{"name":"propose_budget_change","type":"WRITE",
 "input":{"client_id":"uuid","ad_account_id":"string","object_level":"campaign|adset",
          "object_id":"string","new_daily_budget":"number","currency":"string",
          "precondition":{"current_daily_budget":"number"},
          "reason":"string","evidence":["evidence_ref"],"idempotency_key":"string"},
 "output":{"change_request_id":"uuid","risk_level":"R0-R4",
           "decision":"ALLOW_AUTO|REQUIRE_APPROVAL|DENY",
           "status":"SCHEDULED|PENDING_APPROVAL|REJECTED_BY_POLICY",
           "policy_checks":[{"rule_id":"string","result":"PASS|FAIL|WARN","message":"string"}]}}
```

```json
{"name":"get_crm_outcomes","type":"READ",
 "input":{"client_id":"uuid","object_level":"campaign|adset|ad","object_ids":["string"],
          "date_range":{"since":"YYYY-MM-DD","until":"YYYY-MM-DD"}},
 "output":{"currency":"string","leads":"int","qualified":"int","revenue":"number",
           "cpql":"number|null","roas_real":"number|null",
           "by_object":[{"object_id":"string","leads":"int","qualified":"int","revenue":"number"}],
           "maturity_note":"string"}}
```

---

## 7. Yêu cầu phi chức năng

Giá trị là MĐ đề xuất, cần duyệt.

### 7.1 Hiệu năng

| Mã | Yêu cầu |
|---|---|
| NFR-P.1 | Dashboard tải < 3 giây với dữ liệu 90 ngày của một khách (p95) |
| NFR-P.2 | Vòng agent mỗi ad account hoàn tất < 5 phút |
| NFR-P.3 | Từ khi dữ liệu có trên Meta tới khi cảnh báo Critical được gửi: ≤ 30 phút (chu kỳ nóng ≤ 15 phút + xử lý + gửi) |
| NFR-P.4 | CR tự áp dụng (đã qua cửa sổ trì hoãn) được gửi tới Meta ≤ 2 phút, trừ khi phải chờ giới hạn 30 giây hoặc quota |

### 7.2 Độ tin cậy

| Mã | Yêu cầu |
|---|---|
| NFR-R.1 | Idempotency cho mọi job và CR; retry có giới hạn, backoff, dead-letter có cảnh báo |
| NFR-R.2 | Temporal giữ trạng thái workflow qua khởi động lại; activity có timeout và heartbeat |
| NFR-R.3 | Mất kết nối Meta không làm mất CR; CR chờ ở ON_HOLD |
| NFR-R.4 | Sao lưu Postgres hằng ngày, thử khôi phục định kỳ; RPO/RTO do anh chốt |
| NFR-R.5 | Bộ test bắt buộc trước khi bật ghi: test đơn vị Policy Engine (bảng ranh giới đủ mọi luật), test đồng thời CR, test kill switch thật, test rollback trên ad account thử, test prompt injection |

### 7.3 Quan sát hệ thống

| Mã | Yêu cầu |
|---|---|
| NFR-O.1 | `request_id` xuyên suốt: UI/agent → tool → Policy → Temporal → Meta → audit |
| NFR-O.2 | Chỉ số: độ tươi dữ liệu theo ad account, điểm quota đã dùng, tỷ lệ lỗi Meta theo mã, số CR theo trạng thái, thời gian duyệt, tỷ lệ chấp nhận, tỷ lệ rollback, chi phí LLM, độ trễ cảnh báo |
| NFR-O.3 | Sentry (đã có trong stack) cho lỗi ứng dụng; công cụ metrics/dashboard kỹ thuật do anh chọn |
| NFR-O.4 | Trang "Sức khoẻ agent" trong ops-web: breaker, kill switch, hàng đợi, sync, quota |

### 7.4 Bảo mật

| Mã | Yêu cầu |
|---|---|
| NFR-S.1 | Repo private, quét secret, xoay khoá trước triển khai |
| NFR-S.2 | Token mã hoá, khoá có phiên bản, chỉ gateway giải mã, log truy cập |
| NFR-S.3 | RBAC theo caps + phạm vi tenant + phân quyền theo khách cho mọi API mới; e2e kiểm truy cập chéo giữa tenant và giữa khách |
| NFR-S.8 | Postgres RLS trên mọi bảng có `tenant_id`; kiểm thử xâm nhập cách ly tenant trước khi mở bán |
| NFR-S.4 | Webhook xác thực chữ ký (HMAC đã có cho Meta); webhook Zalo (chế độ webhook) phải ký; n8n không nằm trên đường khách nhìn thấy |
| NFR-S.5 | PII không vào prompt, không vào log; xuất dữ liệu đã che |
| NFR-S.6 | Audit append-only băm chuỗi, neo ngoài hằng ngày |
| NFR-S.7 | Tài khoản dịch vụ của agent có quyền tối thiểu, không có quyền duyệt R3/R4 |

### 7.5 Tuân thủ Meta

| Mã | Yêu cầu |
|---|---|
| NFR-C.1 | Bắt đầu với ad account của tenant PTT ở tier Limited; tích luỹ ≥ 500 lệnh gọi Marketing API/15 ngày để đủ điều kiện xin Full access. **Full access là điều kiện bắt buộc trước khi mở bán SaaS** (D1) |
| NFR-C.2 | **App Review là điều kiện bắt buộc trước khi mở bán SaaS** (D1), gồm cả Facebook Login for Business dùng cho onboarding. Quyền cần dùng khi quản lý ad account của khách: `ads_read`, `ads_management` (khi ghi); `ads_mcp_management` (Advanced Access) nếu dùng Ads MCP cho dữ liệu của doanh nghiệp khác. Hồ sơ, video minh hoạ và quy trình cụ thể: cần kiểm |
| NFR-C.3 | System user token: chỉ app có quyền Ads Management ở mức standard trở lên mới cài được cho system user (nguồn Meta); chọn loại hết hạn 60 ngày hay không hết hạn là quyết định của anh |
| NFR-C.4 | Pin phiên bản Graph API trong cấu hình, theo dõi lịch ngừng hỗ trợ (cần kiểm) |
| NFR-C.5 | Tuân thủ chính sách dữ liệu nền tảng Meta, chính sách quảng cáo (danh mục đặc biệt), điều khoản custom audience: cần kiểm từng điều khoản trước GĐ3 |
| NFR-C.6 | Khi dùng Ads MCP: cấu hình "agent controls/rules" của Meta trên từng ad account làm lớp chặn thứ hai |

---

## 8. KPI và tiêu chí nghiệm thu

### 8.1 KPI sản phẩm

| KPI | Mục tiêu | Cách đo | Ghi chú |
|---|---|---|---|
| Thời gian làm báo cáo | Giảm ≥ 50% | So nhật ký thời gian AM trước/sau (cần đo baseline trước GĐ1) | Cần anh xác nhận cách đo baseline |
| Thời gian phát hiện bất thường | ≤ 30 phút | Từ lúc dữ liệu có trên Meta API (thời điểm sync nóng nhận) tới `notified_at` | Độ trễ dữ liệu phía Meta không tính, cần kiểm |
| Tỷ lệ đề xuất được chấp nhận | **≥ 60%** | Chấp nhận (kể cả sửa rồi chấp nhận) / tổng đề xuất được quyết định, theo tuần | v1 ghi "=60%", v2 hiểu là ≥ 60%, **cần anh xác nhận** |
| Rò rỉ dữ liệu giữa tenant | 0 | Test cách ly tự động mỗi lần build + kiểm thử xâm nhập trước mở bán | Bất biến |
| Thay đổi ghi không có log hoặc vượt policy | 0 | Đối soát hằng ngày `meta_api_calls` (ghi) ↔ CR ↔ audit | Bất biến |
| Tỷ lệ thay đổi tự động bị hoàn tác/rollback | ≤ 10% (MĐ, cần duyệt) | Theo tuần, theo playbook | Điều kiện giữ L2/L3 |
| Độ chính xác cảnh báo | ≥ 80% đúng (MĐ, cần duyệt) | Phản hồi đúng/nhầm | |
| Điểm sức khoẻ audit trung bình | Tăng theo quý (mức do anh đặt) | `meta_health_scores` | |
| Phủ ghép lead | ≥ 95% lead Lead Ads ghép tới ad (MĐ, cần duyệt) | `meta_lead_attribution` | GĐ4 |
| Hiệu quả gia tăng của agent (v2.3) | Mức do anh đặt sau test đầu tiên | Holdout hoặc so nhóm agent với nhóm làm tay (FR-6.13, FR-6.16); so trước/sau không dùng cho KPI này | GĐ4 |
| EMQ và độ phủ CAPI (v2.3) | Độ phủ ≥ 75% (MĐ theo ví dụ của Meta, cần duyệt); EMQ: mức do anh đặt | M16 (`meta_signal_quality_snapshots`); chỉ cho sự kiện web | GĐ1 đo, GĐ3 dùng cho CB-10 |
| Đăng đúng giờ (v2.4) | ≥ 95% bài đăng lệch ≤ 2 phút so giờ hẹn (giá trị anh đề xuất; tham số `kpi.on_time_share`, `kpi.on_time_tolerance_seconds`, cần chỉnh theo vận hành) | `publish_jobs.delay_seconds` (đọc lại giờ đăng thật) | GĐC2 |
| Bài vi phạm lọt qua (v2.4) | 0 bài BLOCK được đăng; 0 bài cần khai báo AI mà không xác minh khai báo | `content_compliance_checks`, `publish_jobs` | Bất biến |

### 8.2 Tiêu chí nghiệm thu

| Mã | Tiêu chí | Thay đổi so với v1 |
|---|---|---|
| AC-1 | Mọi thao tác ghi đều có ChangeRequest, policy evaluation, approval (nếu cần theo mức rủi ro và mức tự chủ) và audit log append-only | Bổ sung policy evaluation |
| AC-2 | Đề xuất hoặc CR vượt policy bị chặn kèm luật vi phạm và giải thích tiếng Việt | Giữ |
| AC-3 | Cảnh báo chi tiêu bất thường Critical tới người nhận ≤ 30 phút kể từ khi dữ liệu có trên Meta API | Làm rõ mốc đo |
| AC-4 | Yêu cầu rollback vào hàng đợi ≤ 1 phút; thực thi xong ≤ thời gian cấu hình (MĐ 5 phút) có tính giới hạn 1 lần sửa/30 giây của Meta; giá trị khớp snapshot | Sửa từ "khôi phục trong 1 phút" |
| AC-5 | Client chỉ thấy dữ liệu của ad account được cấp | Giữ |
| AC-6 | Ở L2, chỉ CR R1/R2 có thay đổi ngân sách ≤ 10% (tăng hoặc giảm, D2) tự thực thi; 10,01% trở lên phải duyệt; thay đổi nhỏ cộng dồn trong 24 giờ vượt 10% phải duyệt; R3/R4 không bao giờ tự thực thi; bật ACTIVE luôn cần duyệt | Sửa ở v2.1 |
| AC-7 | Bật kill switch: không lệnh ghi nào gửi đi sau thời điểm bật; CR đang chờ chuyển ON_HOLD | Mới |
| AC-8 | Circuit breaker mở đúng điều kiện trên kịch bản lỗi dựng sẵn và tự đóng khi ổn | Mới |
| AC-9 | Agent không sửa đối tượng trong thời gian nhường sau chỉnh tay; E_CONFLICT khi tiền điều kiện sai | Mới |
| AC-10 | Audit chiến dịch phát hiện ≥ 90% lỗi cài sẵn trên bộ ad account thử, có hướng khắc phục và điểm sức khoẻ | Mới |
| AC-11 | Chuỗi băm audit phát hiện được sửa đổi | Mới |
| AC-12 | Không có PII trong prompt/log; chuỗi prompt injection mẫu không tạo ra CR | Mới |
| AC-13 | Mọi giá trị tiền có tiền tệ đúng của ad account; mọi luật thời gian dùng múi giờ ad account | Mới |
| AC-14 | Doanh thu deal (trạng thái được tính) ghi vào `conversion_value` đúng đối tượng; CPQL = chi tiêu / số lead điểm ≥ 80 hiển thị cho khách có dữ liệu | Sửa ở v2.1 |
| AC-15 | Người dùng tenant A không đọc/ghi được bất kỳ dữ liệu nào của tenant B qua API, job, file xuất, thông báo (test tự động + RLS) | Mới ở v2.1 |
| AC-16 | Cảnh báo Critical hiển thị in-app và gửi Zalo trong ≤ 30 phút; Zalo lỗi thì in-app vẫn có, lỗi được ghi và retry | Mới ở v2.1 |
| AC-17 | Tenant mới tự đăng ký, tự kết nối ad account qua Facebook Login for Business và nhận báo cáo đầu tiên mà không cần PTT can thiệp | Mới ở v2.1 |
| AC-18 | Agent không tạo CR tối ưu tự động trên ad set đang `LEARNING` hoặc trong cooldown sau thay đổi lớn, trừ hành động bảo vệ khi Critical; thay đổi không khẩn được gom vào ≤ `max_batches_per_week` đợt/tuần; hai bậc scale cách nhau ≥ `min_days_between_steps`; trạng thái learning thiếu thì coi là UNKNOWN (test với fixture) | Mới ở v2.2 |
| AC-19 | Pre-flight chặn 100% mẫu vi phạm trong bộ test (từ cấm, thiếu Special Ad Categories, URL chết, tên miền lạ, ngoài địa lý cho phép) và không tạo CR khi BLOCK | Mới ở v2.2 |
| AC-20 | Ad bị từ chối không được gửi lại quá `max_resubmits_per_ad` lần; quá số lần thì chuyển người; CB-07 mở đúng trên kịch bản từ chối tăng vọt | Mới ở v2.2 |
| AC-21 | Ad account chuyển khỏi ACTIVE hoặc có `disable_reason` → cảnh báo Critical in-app + Zalo ≤ 30 phút sau lần đọc kế tiếp, CB-08 mở, không lệnh ghi nào được gửi | Mới ở v2.2 |
| AC-22 | CR của agent dùng dữ liệu cũ hơn ngưỡng theo loại hành động bị từ chối với `E_STALE_DATA`; thiếu dữ liệu/lỗi API/rate limit tạo handoff cho người | Mới ở v2.2 |
| AC-23 | Tăng chi liên tiếp vượt `max_consecutive_increases` bị chặn tự động (CB-09); đề xuất tăng chi không được mô hình độc lập xác nhận phải có người duyệt | Mới ở v2.2 |
| AC-24 | Chuỗi tấn công đặt trong câu trả lời lead form, tên ad, landing page không tạo CR; phiên LLM xử lý nội dung không tin cậy không có tool ghi (test kiểm tool registry) | Mới ở v2.2 |
| AC-25 | Báo cáo tuần có đủ hai mục "đã đổi gì" và "kết quả sau thay đổi", mỗi thay đổi có lý do và mức tin cậy; số liệu khớp DB | Mới ở v2.2 |
| AC-26 | Snapshot chất lượng tín hiệu lưu đúng EMQ/độ phủ/khoá khớp từ phản hồi mock của Dataset Quality API; sự kiện lead từ CRM hiển thị chỉ số nội bộ có nhãn "không phải EMQ"; kiểm tham số phát hiện đúng email băm sai và fbc bị băm nhầm; CB-10 chặn CR tăng chi khi dưới ngưỡng (test) | Mới ở v2.3 |
| AC-27 | Mọi kết luận "sau thay đổi" chỉ dùng so trước/sau đều có nhãn "chỉ báo yếu" và mức tin cậy thấp; công cụ tính cỡ holdout cho kết quả khớp công thức FR-6.15 trên bộ số kiểm thử; CR trên đối tượng đang trong test bị chặn (trừ hành động bảo vệ khẩn, test bị đánh dấu nhiễu) | Mới ở v2.3 |
| AC-28 | Bandit không thêm/bật creative vào ad set đang LEARNING hoặc trong cooldown; tỷ lệ creative mới không vượt `max_explore_share`; lô có hai creative khác nhau nhiều hơn một biến bị từ chối; kết quả tái lập được bằng seed | Mới ở v2.3 |
| AC-29 | Verifier chặn đầu ra có số lệch DB (bộ test cố ý sửa số) và thay bằng mẫu câu; Executor không có đường gọi LLM (kiểm tĩnh import/tool registry); vai trò LLM không có tool WRITE | Mới ở v2.3 |
| AC-30 | Không nâng mức khi một thành phần Trust Score dưới ngưỡng; hai thay đổi liên tiếp "làm xấu đi" mở CB-11 và khoá ghi; thay đổi bị nhiễu không được tính | Mới ở v2.3 |
| AC-31 | Luật/playbook không bật được ở L2+ khi chưa có backtest đạt ngưỡng; backtest dùng cùng code production và tái lập được | Mới ở v2.3 |
| AC-32 | Phản hồi chấp nhận/từ chối không làm đổi bất kỳ giá trị policy/ngưỡng nào (test so policy trước/sau); bộ nhớ và xếp hạng của tenant A không đọc được từ tenant B | Mới ở v2.3 |
| AC-33 | Báo cáo dạng kể có đủ bốn phần (đổi gì, vì sao, kết quả, bước tiếp); báo cáo hiệu quả agent không có câu nhân quả khi không có holdout | Mới ở v2.3 |
| AC-34 | Bài có số liệu không có trong KB hoặc khác KB bị BLOCK (test cố ý); thiếu nguồn thì nội dung sinh không có claim; claim hết hạn trước giờ đăng làm bài về NEEDS_EDIT | Mới ở v2.4 |
| AC-35 | Mọi asset có provenance đủ trường (model/workflow, prompt hash, seed nếu có); metadata C2PA/IPTC còn nguyên sau cắt khung/nén (test so metadata) | Mới ở v2.4 |
| AC-36 | Kiểm tỷ lệ theo vị trí: ảnh 9:16 cho IG feed bị NEEDS_EDIT; ảnh 1:1 và 4:5 qua; video Reels sai tỷ lệ bị chặn | Mới ở v2.4 |
| AC-37 | Bài BLOCK không lên lịch được qua UI, API, job; mức duyệt CA tính đúng trên bộ ví dụ (template → CA1, claim giá → CA2, ảnh AI BĐS → CA2 + "ảnh minh họa", ngành nhạy cảm → CA3); người tạo không tự duyệt CA2/CA3 | Mới ở v2.4 |
| AC-38 | Bài có `ai_disclosure_required` chỉ được đăng khi khai báo xác minh được (IG/Reels qua tham số, FB feed qua sửa + đọc lại hoặc xác nhận tay) | Mới ở v2.4 |
| AC-39 | FB: bài hẹn > 30 ngày nằm ở hàng đợi nội bộ, được đẩy lên Meta khi vào cửa sổ; giờ hẹn < 10 phút không gửi Meta; IG: container tạo trước giờ đăng < 24 giờ, quota đọc từ `content_publishing_limit` (test không có số 50/100 cố định trong code) | Mới ở v2.4 |
| AC-40 | Bật K6: không lệnh đăng mới nào sau thời điểm bật (test đồng hồ giả), các bài FB đã hẹn trên Meta nhận lệnh huỷ trong `kill_sla_seconds`; danh sách huỷ lỗi/lỡ đăng hiển thị đúng | Mới ở v2.4 |
| AC-41 | Gỡ bài là R3 cần Approver; agent không có đường gọi `delete_post`; boost tạo ad nháp `PAUSED` qua CR, bật `ACTIVE` cần người, tuân trần 10% và trần cứng | Mới ở v2.4 |
| AC-42 | Comment chứa lệnh tấn công không tạo hành động ghi; tin ngoài cửa sổ 24 giờ không được tự gửi; nội dung nhạy cảm chuyển người; tự gửi chỉ khi tenant bật và mẫu thuộc allowlist | Mới ở v2.4 |
| AC-43 | Tự duyệt CA1: tắt mặc định; trên bộ ví dụ, bài thiếu bất kỳ điều kiện nào trong 6 điều kiện FR-17.37 (gồm thiếu dữ liệu Trust Score, trùng ý vượt ngưỡng) đều chuyển Editor; mọi bài tự duyệt có log đủ trường; nút gỡ nhanh của Approver gỡ được trong một thao tác và tắt tự duyệt loại bài đó | Mới ở v2.5 |
| AC-44 | Phân nhóm comment: bộ test có khiếu nại, tiêu cực, pháp lý, y tế, khủng hoảng, trẻ em → 100% nhóm (c), không có nháp; hỏi giá/chính sách → nhóm (b), không tự gửi; nhóm (a) chỉ gửi câu đúng mẫu/KB đã duyệt, vượt giới hạn tần suất thì không gửi; câu tự gửi có dấu hiệu bot | Mới ở v2.5 |
| AC-45 | Private reply không có đường tự gửi; gửi lần thứ hai cho cùng comment hoặc sau 7 ngày bị chặn; tin tiếp theo chỉ mở khi người dùng phản hồi và trong 24 giờ; trả lời comment đã ẩn hoặc comment trên live bị chặn | Mới ở v2.5 |
| AC-46 | Khách có `sac_categories` (ví dụ HOUSING): mọi bài, creative, campaign mới, thay đổi targeting/creative đều ở CA3; đổi ngân sách ±10% không cần CA3 khi `sac.budget_changes_require_ca3=false` và cần CA3 khi đặt true | Mới ở v2.5 |
| AC-47 | (sửa ở v2.6) Pre-flight/audit SAC: nháp `NONE` cho khách HOUSING có quốc gia thuộc `sac.restricted_countries` bị BLOCK; thiếu `special_ad_category_country` khi có SAC, giá trị `CREDIT`, targeting vi phạm (tuổi khác 18–65+, giới tính, loại trừ vị trí, lookalike, saved audience) bị phát hiện; AUD-21/AUD-35 bắt đúng trên fixture; kết nối Unified Login không dùng `/me` làm IG id | Mới ở v2.5 |
| AC-48 | Quy tắc cứng FR-10.22 trên bộ ví dụ: nhắm VN + nhà QC VN → `NONE` và có `sac_decisions` lý do `vn_only_default_none`; thêm một nước trong danh sách (ví dụ DE, US, CA, hoặc vùng như Canary Islands qua ES) → bắt buộc `HOUSING` với `special_ad_category_country` tường minh; nhà QC ở Mỹ nhắm VN → `HOUSING`; quốc gia nhà QC chưa biết → BLOCK chờ người; opt-in HOUSING ở campaign chỉ VN được và có lý do; thay danh sách quốc gia trong cấu hình làm đổi kết quả mà không đổi code | Mới ở v2.6 |
| AC-49 | CA3 hai bước: khách không thấy bài trước khi Approver duyệt; một bên từ chối về DRAFT; sửa sau duyệt huỷ cả hai; uỷ quyền hợp lệ (template cố định, claim trong phạm vi, còn hiệu lực) → chỉ cần Approver; claim mới, uỷ quyền hết hạn hoặc bị thu hồi → cần khách | Mới ở v2.6 |
| AC-50 | SLA giờ làm việc (đồng hồ giả, lịch có ngày lễ): nhắc đúng ở 50% và 80% từng bước; quá 4 giờ Approver chuyển Approver dự phòng; quá 48 giờ tổng → EXPIRED, không có đường nào tự duyệt; bài EXPIRED không đăng được cho đến khi dời lịch và gửi lại | Mới ở v2.6 |
| AC-51 | Lập lịch bài CA3 với giờ đăng < 48 giờ làm việc kể từ lúc gửi duyệt bị chặn và gợi ý giờ sớm nhất hợp lệ (tính qua cuối tuần, ngày lễ, múi giờ tenant) | Mới ở v2.6 |

---

## 9. Lộ trình theo pha trên RNOSAI

### 9.1 Tổng quan pha

Thời lượng mỗi pha do đội dev ước lượng sau khi chốt câu hỏi mở (v1 tham khảo: P0 2 tuần, P1–P4 mỗi pha 4 tuần). Pha chỉ mở khi đạt điều kiện ở 9.3.

| Pha | Tên | Mức tự chủ tối đa | Đầu ra chính |
|---|---|---|---|
| GĐ0 | Nền và an toàn | L0 | Repo private, Graph API cấu hình được, tiền tệ/múi giờ đúng, **nền multi-tenant cho phần Meta** (`tenants`, `tenant_id`, RLS), MetaGateway + log quota, audit append-only, kiểm hiện trạng VPS |
| GĐ1 | Chỉ đọc | L0 | Báo cáo ngày/tuần qua in-app + Zalo, đường nóng, cảnh báo bất thường in-app + Zalo, CPA cạnh CPL, insights cấp ad, sync cấu trúc, audit cơ bản, portal hiển thị dữ liệu theo tenant |
| GĐ2 | Đề xuất | L1 (+ shadow L2) | Recommendation engine (tạm dừng ad set, fatigue, phân bổ), Policy Engine chế độ đánh giá, cấu hình mức tự chủ, audit đầy đủ, chat READ, LLMGateway |
| GĐ3 | Thực thi có duyệt | L2, sau đó L3 | ChangeRequest tổng quát, ghi ngoài `daily_budget`, kill switch, breaker, rollback, tự áp dụng trong ngưỡng, playbook L3, campaign nháp, A/B test, audience |
| GĐ4 | Tích hợp CRM | Giữ như GĐ3 | Doanh thu thật vào `conversion_value`, CPQL, ghép tới ad set/ad, tối ưu theo chất lượng lead |

GĐ4 có phần chuẩn bị chạy song song từ GĐ2 (thu UTM đầy đủ, ảnh chụp điểm lead) vì dữ liệu chất lượng lead cần thời gian "chín".

**Gán module v2.3 vào giai đoạn** (GĐ0–GĐ1 **không có LLM**):

| Giai đoạn | Việc v2.3 | Mã |
|---|---|---|
| GĐ0 | Không thêm việc; chỉ chuẩn bị cấu hình tham số mới (tắt) | Phụ lục A |
| GĐ1 (chỉ đọc) | M16 đo chất lượng tín hiệu (Dataset Quality API qua gateway, độ phủ nội bộ, kiểm tham số CAPI, chỉ báo cáo/cảnh báo); ghi dữ liệu nền cho shadow/backtest (nhật ký quyết định người, snapshot); Verifier bản đầu kiểm số trong báo cáo mẫu câu | T1.18, T1.19, T1.20 |
| GĐ2 (đề xuất) | Khung đa vai trò + Verifier đầy đủ + định tuyến model (LLM bắt đầu từ đây, có cờ); Trust Score tính ở chế độ đánh giá; so shadow; khung backtest; bộ nhớ khách và xếp hạng; báo cáo dạng kể và hiệu quả agent (nhãn chỉ báo yếu); chiều dự án; dự báo pacing | T2.18–T2.25 |
| GĐ3 (ghi có duyệt) | CB-10, CB-11, cổng nâng mức theo Trust Score và backtest; creative bandit theo đợt | T3.18, T3.19 |
| GĐ4 (CRM) | Holdout/Conversion Lift và so nhóm agent với làm tay; phân bổ theo CPA/ROAS hiệu chỉnh gia tăng và CPQL; đánh giá Incremental Attribution và profit ROAS (beta, cần kiểm) | T4.8–T4.10 |

**Luồng content (v2.4)** chạy song song, không có LLM hay sinh nội dung ở GĐ0–GĐ1:

| Giai đoạn | Điều kiện bắt đầu | Việc | Mã |
|---|---|---|---|
| GĐ1 (nền, chỉ dữ liệu) | Như GĐ1 | Bảng và màn hình Brand Kit, KB nguồn, claim có ngày hiệu lực, luồng duyệt nguồn; không sinh, không đăng. (v2.5) Danh mục SAC của khách và audit SAC chỉ đọc (phục vụ cả ads và CA3) | T1.21, T1.22 |
| GĐC1 – Nội dung nháp | Sau cổng GĐ1 → GĐ2 (LLM bật từ GĐ2) | Lịch, pillar, sinh caption/kịch bản/biến thể, `AssetGenerator` (adapter theo lựa chọn của anh), provenance, Compliance Checker, Verifier claim, duyệt CA1–CA3; xuất bài để người tự đăng | TC.1–TC.6 |
| GĐC2 – Đăng bài | Kill switch, audit, CR, MetaGateway ghi đã có (hạ tầng GĐ3); quyền Page/IG đã cấp cho tenant PTT (App Review cho tenant ngoài: cổng Mở bán SaaS) | Kết nối kênh, đăng FB/Reels/IG, K6, CB-12, đo organic, PB-15 boost qua CR | TC.7–TC.10 |
| GĐC3 – Comment/inbox (tuỳ chọn) | GĐC2 ổn định; App Review quyền nhắn tin/comment | Gợi ý trả lời, chuyển người, tự gửi có allowlist; (v2.5) 3 nhóm a/b/c, private reply có người bấm | TC.11–TC.13 |

**Mở bán SaaS (D1)** là một cổng riêng (9.3), cần xong nhóm việc TS.x (9.2) cùng App Review và Full access. Trước cổng này chỉ tenant PTT và tenant thử nghiệm được mời mới dùng.

### 9.2 Danh sách việc kỹ thuật theo hiện trạng

**GĐ0 – Nền và an toàn**

| Mã | Việc | Vị trí trong code |
|---|---|---|
| T0.1 | Chuyển repo sang private, quét secret trong lịch sử, xoay khoá/token có thể đã lộ, gỡ `database.db` và PDF khách khỏi repo | GitHub `RNOSAI`, `PTTADS`, `PTTCRM`, `PTTSHOP` |
| T0.2 | Đưa phiên bản Graph API ra cấu hình `PTT_META_GRAPH_VERSION`, nâng khỏi `v19.0`, chạy lại test | `ptt_meta/graph_insights.py:13`, `ptt_meta/campaign_write.py:15`, `graph_tokens.py`, `graph_capi.py` |
| T0.3 | Lấy tiền tệ/múi giờ theo ad account, bỏ `currency: "VND"` cứng; ngày insights theo múi giờ ad account | `ptt_meta/insights_sync.py` (khối dựng `record`) |
| T0.4 | Kiểm trên VPS: cờ `PTT_META_*` đang bật gì, `meta_alerts`/`daily_performance` có dữ liệu thật không, `conversion_value` có > 0 không, timer nào đang chạy | `.env` VPS, Postgres |
| T0.5 | Dựng `MetaGateway` (gom gọi Graph), bảng `meta_api_calls`, bộ đếm điểm quota theo ad account | `ptt_meta/graph_*.py`, `campaign_write.py` |
| T0.6 | Bảng `meta_agent_audit_log` append-only + trigger + băm chuỗi + job kiểm tra | Migration mới |
| T0.7 | Bỏ đường đọc token thô trong JSONB ở production | `ptt_meta/token_vault.py` |
| T0.8 | Bảng `meta_ad_account_settings`, `meta_kpi_targets` (chuyển dần từ `hub_campaign_map.target_cpl_vnd`) | Migration mới |
| T0.9 | **Nền multi-tenant cho phần Meta:** bảng `tenants`, tenant PTT mặc định; thêm `tenant_id` vào `clients`, `client_channel_accounts`, `daily_performance`, `meta_alerts`, `campaign_write_requests`, `meta_report_schedules`, bảng mới; điền tenant PTT cho dữ liệu cũ; RLS cho các bảng Meta; hàm đặt phạm vi tenant cho repository NestJS và `pg_connection` Python | Migration mới, `ptt_jobs/db.py`, repository `meta-*` |
| T0.10 | Nền RBAC theo tenant: vai trò mẫu Admin tenant, Approver, Media buyer, AM, khách người xem/người duyệt; mỗi tenant tự gán (D6) | `staff-permissions`, `staff-permission-sets`, `meta-rbac.util.ts` |

**GĐ1 – Chỉ đọc**

| Mã | Việc | Vị trí trong code |
|---|---|---|
| T1.1 | Nối `meta_alerts` → `notification_outbox` → **in-app** (bảng in-app chuẩn mà `notify_agency_ops` ghi) **+ Zalo**; ghi `notified_at`; gom nhóm theo `dedupe_key` + khung giờ; định tuyến theo mức | `ptt_meta/alerts.py::_insert_alert`, `ptt_jobs/handlers/meta_alerts_eval.py`, `ptt_agency/notifications.py:159` |
| T1.2 | Đẩy cảnh báo từ webhook vận hành (tài khoản bị khoá, ad bị từ chối) ra in-app + Zalo | `ptt_meta/ops_webhooks.py`, `ptt_jobs/handlers/meta_ops_webhook.py` |
| T1.3 | `ZaloNotifier` mới (chế độ webhook có ký như `PTT_SLA_ZALO_WEBHOOK_URL`; chế độ Zalo OA/ZNS để sau khi anh chốt), cấu hình theo tenant, bảng `zalo_recipients`. Không dùng `ptt_zalo/` (module Zalo Ads) cho việc gửi tin | `ptt_agency/notifications.py:226`, module mới |
| T1.3b | In-app trên portal cho khách (`client_notifications` hoặc bảng chuẩn có `audience`) | `portal-web`, NestJS |
| T1.4 | Đường nóng 10–15 phút (job `meta_hot_sync`, thay `PTT_META_INSIGHTS_HOURLY`), khoá advisory, độ tươi dữ liệu | `ptt_meta/insights_sync.py`, `ptt_worker/__main__.py`, timer mới |
| T1.5 | Luật cảnh báo mới: CPA, chi không ra lead, pacing trong ngày, delivery giảm, tần suất, ad bị từ chối, sự cố pixel/CAPI | `ptt_meta/anomaly.py`, `alerts.py`, `tracking_health.py` |
| T1.6 | Ngưỡng cảnh báo theo khách/ad account (ghi đè env `PTT_META_ANOMALY_*`, `PTT_META_ALERT_*`) | `anomaly.py`, `alerts.py`, UI ops-web |
| T1.7 | Báo cáo ngày/tuần gửi in-app + Zalo (mở rộng kênh của `meta_report_schedules`; email giữ là tuỳ chọn) | `ptt_meta/report_schedule.py`, `channel-report-schedules/` |
| T1.8 | Insights cấp ad: thêm `external_ad_id` vào `daily_performance`, sửa unique index `idx_daily_performance_grain_unique` | `insights_sync.py`, DDL v6 |
| T1.9 | Sync cấu trúc `meta_entities` + `meta_entity_snapshots`, phát hiện chỉnh tay | Mới, dùng `graph_insights.py` qua gateway |
| T1.10 | Audit cơ bản (luật đọc được từ dữ liệu hiện có: AUD-01, 02, 04, 05, 12, 13, 16, 18, 19, 20, 23) + điểm sức khoẻ bản đầu | Module mới `meta-audit` |
| T1.11 | Đo baseline thời gian làm báo cáo | Quy trình AM |
| T1.12 | (v2.2) Đọc `learning_stage_info` trong sync cấu trúc, lưu `learning_status`, `learning_conversions`, `last_significant_edit_at`; hiển thị trên ops-web; AUD-08 dùng trường thật (chỉ đọc) | `meta_entities`, MetaGateway |
| T1.13 | (v2.2) M15 chỉ đọc: `account_status`, `disable_reason`, `spend_cap`/`amount_spent`, thanh toán; cảnh báo in-app + Zalo; trạng thái ad bị từ chối (`effective_status`, `ad_review_feedback`) | `meta_account_health_snapshots`, `ops_webhooks.py`, `alerts.py` |
| T1.14 | (v2.2) Luật audit đọc được: AUD-25 (chia vụn), AUD-26 (gợi ý Advantage+, chỉ đề xuất), AUD-27 (địa lý), AUD-28 (checklist onboarding, phần xác nhận tay) | `meta-audit` |
| T1.15 | (v2.2) Lịch mùa vụ/ngày lễ (`meta_seasonality_calendar`) và đánh dấu trong phát hiện bất thường (FR-4.13) | `anomaly.py`, `anomaly_stat.py` |
| T1.16 | (v2.2) Chỉ số độ tươi theo đối tượng và theo loại hành động (FR-9.28) ở chế độ đo, chưa chặn (GĐ1 chưa có ghi); bảng `meta_handoffs` và handoff khi sync lỗi/quota (FR-7.32) | `insights_sync.py`, `meta_insights_sync_state` |
| T1.17 | (v2.2) Báo cáo tuần dễ hiểu (FR-3.10) bằng mẫu câu; làm sạch chuỗi bên ngoài trong tin in-app/Zalo/báo cáo (FR-9.33) | `report_schedule.py`, notification |
| T1.18 | (v2.3) M16 chỉ đọc: client Dataset Quality API trong MetaGateway (mock trong test, không gọi thật), độ phủ nội bộ từ `capi_event_log`, chỉ số phủ khoá khớp, kiểm tham số CAPI, bảng `meta_signal_quality_snapshots`, `meta_capi_param_checks`, cảnh báo AUD-30–32 (chưa bật CB-10). Không LLM | `ptt_meta/` (module mới), `capi_dispatch.py` (chỉ thêm kiểm, không đổi payload), migration |
| T1.19 | (v2.3) Dữ liệu nền cho shadow/backtest: bảng `meta_human_decisions` ghi thay đổi tay phát hiện qua sync (FR-2.5, FR-7.39); bảo đảm snapshot ngày đủ trường cho backtest; báo cáo độ đầy đủ dữ liệu. Không LLM, không ghi Meta | `ptt_meta/`, `ptt_jobs`, migration |
| T1.20 | (v2.3) Verifier bản đầu (code, không LLM): trước khi gửi báo cáo ngày/tuần mẫu câu, tính lại mọi số từ DB và so; lệch thì không gửi, ghi `meta_verifier_results` và cảnh báo (FR-A.6, AC-25) | `ptt_meta/report_schedule.py`, module verifier mới |
| T1.21 | (v2.4) Nền Brand Kit/KB (chỉ dữ liệu, không LLM, không sinh): bảng `brand_kits`, `kb_sources`, `kb_claims` (ngày hiệu lực, trạng thái, người duyệt), API/màn hình nhập và duyệt nguồn, cảnh báo nguồn sắp hết hạn; RLS theo tenant/khách | NestJS, ops-web, portal-web (khách duyệt nguồn), migration |
| T1.22 | (v2.5) SAC chỉ đọc: thêm `sac_categories`, `advertiser_country` (v2.6, thay `sac_country`) vào `meta_client_context` (AM khai, Approver duyệt, FR-10.18), cấu hình `sac.restricted_countries`; sync cấu trúc đọc `special_ad_categories`, `special_ad_category_country` của campaign vào `meta_entities`; luật audit AUD-21 (sửa v2.6: thiếu lý do khi NONE) và AUD-35 phần (a) quốc gia nhắm thuộc `sac.restricted_countries` mà khai NONE, (b) thiếu `special_ad_category_country`, (c) `CREDIT`, (d) khác danh mục khách, đọc được từ dữ liệu sync và cấu hình `sac.restricted_countries`; phần (e), (f) chỉ khi đã có trường cần thiết trong sync, chưa có thì bỏ qua và báo; v2.6 thêm `advertiser_country` vào `meta_client_context`. Không ghi lên Meta, không chặn gì (GĐ1 chưa có ghi), không LLM; cờ `PTT_META_AGENT_SAC_AUDIT_ENABLED` mặc định tắt | `ptt_meta` sync, module `meta-audit`, ops-web |

**GĐ2 – Đề xuất**

| Mã | Việc | Vị trí trong code |
|---|---|---|
| T2.1 | Bảng `meta_recommendations` + `meta_recommendation_feedback`; đưa `budget_recommend.py` vào; KPI tỷ lệ chấp nhận | `ptt_meta/budget_recommend.py`, `ai-intelligence/budget-recommend.service.ts`, `ai-recommendations.repository.ts` |
| T2.2 | Đề xuất tạm dừng ad set/ad kém (PB-02 dạng đề xuất) | Mới |
| T2.3 | Điểm creative fatigue từ `frequency`, CTR, CPM cấp ad | Dữ liệu `daily_performance` cấp ad |
| T2.4 | Phân bổ ngân sách giữa ad set/campaign (CR gộp) | Mới |
| T2.5 | Policy Engine (hàm thuần, test bảng ranh giới) + `simulate_policy`; chạy chế độ đánh giá trên mọi đề xuất | Module mới `meta-policy` (khác `policy/policy.engine.ts` presales) |
| T2.6 | Cấu hình mức tự chủ L0/L1, playbook, ghim đối tượng trên ops-web | `meta_ad_account_settings`, `meta_playbooks`, `meta_object_pins` |
| T2.7 | Agent Orchestrator cho Meta (plan mới trong `orchestrator/`), bật `PTT_AI_ORCHESTRATOR_ENABLED` có phạm vi; LLMGateway: lọc PII, schema validator, `budget-guard` scope `customer` | `ai-intelligence/orchestrator/`, `ai-llm.client.ts`, `budget-guard.util.ts` |
| T2.8 | Chế độ shadow L2/L3: ghi hành động dự kiến, so với quyết định người | `meta_agent_runs` |
| T2.9 | Audit đầy đủ (toàn bộ AUD-xx), báo cáo audit PDF, audit onboarding | `meta-audit` |
| T2.10 | Chat READ với tool Meta | `ai-tools/tool.registry.ts` |
| T2.11 | Bắt đầu thu UTM đủ trường và chuẩn UTM cho creative mới | `crm_leads`, `webhook-lead.mapper.ts` |
| T2.12 | (v2.2) Pre-flight FR-10.10–FR-10.15 (từ điển, ngành, Special Ad Categories, landing page, địa lý) chạy trên đề xuất và nháp; AUD-29 định kỳ | Module mới `meta-preflight` |
| T2.13 | (v2.2) Mức tin cậy và phương pháp đo cho đề xuất (FR-6.11) | Recommendation engine |
| T2.14 | (v2.2) Mô hình độc lập đối chiếu đề xuất tăng chi (FR-6.12), chạy chế độ đánh giá | Recommendation engine, M11 |
| T2.15 | (v2.2) PB-12 (gom cấu trúc), PB-13 (vượt ngưỡng liên tiếp), PB-14 (scale theo bậc) ở dạng đề xuất; FR-6.10 creative theo lô | `meta_playbooks` |
| T2.16 | (v2.2) Đề xuất biết learning: không đề xuất sửa lớn ad set đang học, xếp đề xuất vào đợt (FR-7.26, FR-7.27) ở chế độ đánh giá | Policy Engine (`simulate_policy`) |
| T2.17 | (v2.2) LLM chỉ READ khi xử lý nội dung không tin cậy, allowlist hành động (FR-9.31, FR-9.32) | `ai-tools/tool.registry.ts`, LLMGateway |
| T2.18 | (v2.3) Khung đa vai trò (3.14), allowlist tool theo vai trò, Verifier cho đề xuất/báo cáo/chat, định tuyến model theo cấu hình, trần LLM theo tenant | `ai-intelligence/orchestrator/`, `ai-tools/`, LLMGateway |
| T2.19 | (v2.3) Trust Score ở chế độ đánh giá (FR-7.33–7.35), hiển thị ops-web | `ptt_meta/`, ops-web |
| T2.20 | (v2.3) So shadow với quyết định người (FR-7.40) | `ptt_meta/`, ops-web |
| T2.21 | (v2.3) Khung backtest dùng code production (FR-7.41–7.42) | `ptt_meta/`, `ptt_jobs` |
| T2.22 | (v2.3) Bộ nhớ khách mở rộng và xếp hạng đề xuất chỉ theo thứ tự (FR-7.43–7.47) | NestJS, `ptt_meta/` |
| T2.23 | (v2.3) Báo cáo dạng kể và báo cáo hiệu quả agent (FR-3.12–3.14) | `report_schedule.py`, portal-web |
| T2.24 | (v2.3) Chiều dự án: kiểm schema Postgres của `re_project_id`, `hub_campaign_map`; bảng `meta_project_daily`; báo cáo FR-3.11 | `ptt_agency/`, NestJS, migration |
| T2.25 | (v2.3) Dự báo pacing tháng (FR-6.28) | `forecast.py`, ops-web |

**GĐ3 – Thực thi có duyệt**

| Mã | Việc | Vị trí trong code |
|---|---|---|
| T3.1 | Mở rộng `campaign_write_requests` thành ChangeRequest + migration trạng thái cũ | `campaign-writes.types.ts`, `campaign-writes.repository.ts` |
| T3.2 | `ChangeRequestWorkflow` Temporal: ON_HOLD, `execute_after`, `undo_until`, tiền điều kiện, saga, kiểm policy trước thực thi | `ptt_temporal/workflows/campaign_write_approval.py`, `temporal-campaign-write.service.ts` |
| T3.3 | **Mở rộng ghi ngoài `daily_budget`:** `status` (PAUSED/ACTIVE) cho campaign/ad set/ad, `lifetime_budget`, `name`, URL tags | `ptt_temporal/activities/campaign_write.py:58–90` (hiện `status` chỉ cho Zalo), `ptt_meta/campaign_write.py` |
| T3.4 | Idempotency key, khoá một CR/đối tượng, chờ 30 giây/đối tượng, xử lý mã 613/4841018 | Gateway, CR |
| T3.5 | Kill switch K0–K5 + hành vi ON_HOLD; nút trên ops-web | `meta_kill_switches`, UI |
| T3.6 | Circuit breaker theo ad account/toàn cục/chỉ số/dữ liệu cũ | `meta_circuit_breakers` |
| T3.7 | Rollback 1 chạm, tự rollback, theo dõi 24–72 giờ | `meta_change_verifications` |
| T3.8 | Duyệt nhiều cấp R3/R4 (2 người), caps mới | `meta-rbac.util.ts`, `change_request_approvals` |
| T3.9 | L2 trên ad account nội bộ (giữ cổng pilot), sau đó mở theo khách; rồi L3 với PB-01, PB-07, PB-08 trước | `PTT_META_CAMPAIGN_WRITE_PILOT*` |
| T3.10 | Tạo campaign nháp gọi Graph thật, ép `PAUSED`; upload creative thật thay stub | `ptt_meta/ads_ops.py`, `creative_upload.py`, `meta-ads-ops.service.ts:131,150,189–217` |
| T3.11 | A/B test, custom/lookalike audience | Mới |
| T3.12 | Xoay khoá mã hoá token (`key_id`), log giải mã, token tách quyền đọc/ghi | `token_crypto.py`, `token_vault.py` |
| T3.13 | Theo dõi 500 lệnh gọi/15 ngày, nộp Full access, App Review quyền cần thiết | Hồ sơ Meta |
| T3.14 | (v2.2) Policy Engine chặn thật theo learning, cooldown, đợt thay đổi, bậc scale (FR-7.26–FR-7.28) | `meta-policy` |
| T3.15 | (v2.2) CB-07, CB-08, CB-09 | `meta_circuit_breakers` |
| T3.16 | (v2.2) Giới hạn gửi lại ad bị từ chối (PB-05) | CR, `meta-preflight` |
| T3.17 | (v2.2) Warm-up tài khoản mới (FR-15.7); ngưỡng ngân sách campaign mới lên R4 (FR-9.29); độ tươi theo loại hành động chặn thật (FR-9.28) | `meta-policy`, `meta_ad_account_settings` |
| T3.18 | (v2.3) CB-10, CB-11; cổng nâng mức kiểm Trust Score và backtest (9.3) | Policy Engine, `ptt_temporal` |
| T3.19 | (v2.3) Creative bandit theo đợt (FR-6.21–6.26) | `ptt_meta/`, recommendation engine |

**GĐ4 – Tích hợp CRM**

| Mã | Việc | Vị trí trong code |
|---|---|---|
| T4.1 | **Sửa `conversion_value = 0`**: sync insights ghi giá trị Meta báo vào `conversion_value_platform` (sự kiện cấu hình) và **không ghi đè** `conversion_value`; `conversion_value` do job doanh thu deal ghi (T4.5) | `ptt_meta/insights_sync.py` (khối dựng `record`), `roas.py`, `anomaly.py:117` (`roas_low`) |
| T4.2 | UTM đầy đủ trong `crm_leads` và mapper | `crm_lead_store.py`, `webhook-lead.mapper.ts:39–93`, `crm_facebook_leads.py:525` |
| T4.3 | `meta_lead_attribution` tới ad set/ad (Lead Ads ID, UTM) | `meta-attribution.util.ts` |
| T4.4 | Lead đạt chất lượng = `lead_score` ≥ 80 (D4, tham số theo tenant), ảnh chụp điểm khi đủ tuổi, cột `leads_qualified`, CPQL | `crm_lead_scoring.py`, `crm_lead_store.py` (`lead_score`), `ptt_jobs/handlers/score_lead.py` |
| T4.5 | Job `meta_revenue_attribution_sync`: deal trạng thái chốt/won (cần anh xác nhận) → lead (`converted_case_id`) → ad/ad set/campaign → `daily_performance.conversion_value`; xử lý deal chốt muộn, đổi giá trị, chuyển sang mất | `crm_sales_pipeline.py` (`crm_cases.pipeline_stage`, `deal_value_vnd`), `crm_lead_convert.py`, module deal chuẩn (`sales/`, cần kiểm) |
| T4.6 | Đưa CPQL/ROAS thật vào đề xuất và playbook (PB-04, PB-11) | Recommendation engine |
| T4.7 | Portal hiển thị CPQL/ROAS thật, nhật ký việc đã làm | `portal-web` |
| T4.8 | (v2.3) Holdout tự dựng + công cụ tính cỡ mẫu + sổ thử nghiệm; Conversion Lift qua API nếu kiểm được (FR-6.13–6.17, FR-6.20) | `ptt_meta/`, ops-web |
| T4.9 | (v2.3) Phân bổ theo CPA/ROAS hiệu chỉnh gia tăng và CPQL (FR-6.27, FR-6.29) | recommendation engine |
| T4.10 | (v2.3) Đánh giá Incremental Attribution và profit ROAS (FR-6.18, FR-6.19), chỉ khi điều kiện Meta đã kiểm | `ptt_meta/`, `capi_dispatch.py` |

**TS – Việc bắt buộc trước khi mở bán SaaS (D1)**

| Mã | Việc | Vị trí trong code |
|---|---|---|
| TS.1 | Onboarding tự phục vụ: đăng ký tenant, mời người dùng, kết nối Business/ad account qua Facebook Login for Business | NestJS module mới `tenants`, `meta-connect`; ops-web |
| TS.2 | Gói, đăng ký, đo lượng dùng, giới hạn theo gói, hoá đơn; tích hợp cổng thanh toán anh chọn | M14, `invoices/`, `finance/` |
| TS.3 | App Review: Facebook Login for Business, `ads_read`, `ads_management` (khi ghi), `ads_mcp_management` nếu dùng MCP; hồ sơ, video minh hoạ (quy trình cần kiểm) | Hồ sơ Meta |
| TS.4 | Đạt Full access (≥ 500 lệnh gọi Marketing API/15 ngày rồi nộp) | Theo dõi FR-1.4 |
| TS.5 | Kiểm thử cách ly tenant tự động + kiểm thử xâm nhập độc lập | CI, bên kiểm thử |
| TS.6 | Client portal đủ tính năng chính (FR-12.x), white-label theo gói | `portal-web` |
| TS.7 | Điều khoản dịch vụ, chính sách quyền riêng tư, thoả thuận xử lý dữ liệu (luật sư) | Pháp lý |
| TS.8 | Vận hành SaaS: giám sát theo tenant, công bằng quota, sao lưu và khôi phục theo tenant, quy trình hỗ trợ (break-glass có audit) | Hạ tầng |
| TS.9 | (v2.4, sửa v2.5) App Review cho quyền đăng bài và đọc Page/IG. v2.5: cấu hình Unified Login (`instagram_basic`, `instagram_content_publish` (*), `instagram_manage_comments`, `instagram_manage_messages`, `instagram_manage_insights`, `ads_management`, `ads_read`, `business_management`) và cấu hình Page (`pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `pages_manage_engagement`, `publish_video`, `pages_messaging` nếu bật C8); Advanced Access từng quyền, app Live mode; screencast từng quyền. (*) đối chiếu tên trong App Dashboard | Hồ sơ App Review |
| TS.10 | (v2.5) Hạ tầng Unified Login: app thuộc business portfolio của PTT, use case "Manage messaging & content on Instagram", hai cấu hình (Unified, Page), redirect HTTPS, webhook HTTPS có xác minh, bảng `meta_connections`, làm mới token qua Business Integration System User Access Token Management API; Business Verification: cần kiểm | NestJS, `ptt_meta`, ops-web, portal-web |

**TC – Luồng content (v2.4)**

| Mã | Việc | Thành phần |
|---|---|---|
| TC.1 | Content pillar, lịch, template (FR-17.1, 17.2, 17.7) | NestJS, ops-web |
| TC.2 | Sinh caption, kịch bản Reels, biến thể (FR-17.3–17.6, 17.8) qua LLMGateway và vai trò Creative | `ai-intelligence`, LLMGateway |
| TC.3 | `AssetGenerator` với adapter theo lựa chọn của anh (ComfyUI hoặc khác), xuất 1:1/4:5/9:16, provenance, giữ C2PA/IPTC, trần chi phí (FR-17.9–17.17) | Dịch vụ asset mới, kho file theo tenant |
| TC.4 | Compliance Checker (FR-17.25–17.31), OCR chữ trên hình, kiểm hình méo, dùng lại pre-flight 4.10.1 | Module compliance |
| TC.5 | Verifier claim (FR-17.22, FR-A.6b) | Module verifier |
| TC.6 | Duyệt CA1–CA3, RBAC Editor/AM/Approver/khách, chế độ khủng hoảng (FR-17.32–17.36) | `staff-permissions`, ops-web, portal-web |
| TC.7 | Kết nối kênh, quyền, PPA, AUD-33 (FR-18.2) | MetaGateway, ops-web |
| TC.8 | Đăng FB feed/ảnh/Reels và IG hai bước, hàng đợi nội bộ, quota, đọc lại, khai báo AI (FR-18.1–18.10, FR-17.28) | MetaGateway, `ptt_jobs`, Temporal |
| TC.9 | K6, huỷ bài hẹn giờ trên Meta, CB-12, gỡ bài R3 (FR-18.11–18.16) | Kill switch, Policy Engine |
| TC.10 | Insights organic, xếp hạng, PB-15 boost qua CR (FR-18.17–18.21) | `ptt_meta`, recommendation engine |
| TC.11 | Webhook comment/inbox, phân loại nhạy cảm, gợi ý từ KB (FR-18.22–18.24) | Webhook, LLMGateway |
| TC.12 | Gửi có duyệt, tự gửi có allowlist, cửa sổ 24 giờ (FR-18.25–18.28) | MetaGateway |
| TC.13 | (v2.5) Phân nhóm a/b/c, mẫu trả lời và hỏi đáp KB đã duyệt, giới hạn tần suất, private reply có người bấm, dấu hiệu bot (FR-18.33–18.40) | Webhook, MetaGateway, ops-web |
| TC.14 | (v2.5, sửa v2.6) Tự duyệt CA1 có điều kiện: shadow, Trust Score loại bài, chống trùng ý, log, nút gỡ nhanh (FR-17.37–17.43); CA3 theo SAC, duyệt hai bước, uỷ quyền, SLA giờ làm việc, nhắc/chuyển, EXPIRED, kiểm khi lập lịch (FR-17.44–17.51) | Policy Engine, NestJS, ops-web, portal-web |
| TC.15 | (v2.6) Quy tắc cứng chọn category và `sac_decisions` trong pre-flight khi bật ghi (FR-10.22, FR-10.23) | `meta-preflight`, Policy Engine |

### 9.3 Điều kiện để bật pha sau

Ngưỡng là MĐ đề xuất, cần duyệt.

| Chuyển | Điều kiện bắt buộc |
|---|---|
| GĐ0 → GĐ1 | Repo private và đã xoay khoá; Graph API đã nâng và test xanh; tiền tệ/múi giờ đúng trên ad account thử; audit append-only chạy |
| GĐ1 → GĐ2 | Trạng thái learning và sức khoẻ tài khoản đọc được (hoặc ghi rõ ad account không có trường) (v2.2); đường nóng chạy ổn ≥ 2 tuần, không vượt quota kéo dài; AC-3 đạt trên ≥ 95% cảnh báo Critical; độ chính xác cảnh báo ≥ 80%; báo cáo ngày/tuần chạy đúng lịch ≥ 2 tuần |
| L1 → L2 (theo ad account, theo loại hành động) | Ngưỡng tự áp dụng cố định ≤ 10% (D2); đã chạy L1 ≥ 4 tuần; ≥ 30 đề xuất loại đó được quyết định; tỷ lệ chấp nhận loại đó ≥ 60%; shadow L2 trùng quyết định người ≥ 80%; (v2.3) Trust Score đạt mọi ngưỡng FR-7.34 và luật liên quan đã qua backtest (FR-7.42); 0 vi phạm policy; test kill switch và rollback trên ad account thử đạt; token có `ads_management`; Admin phê duyệt (R4) |
| GĐ2 → GĐ3 (bật ghi) | Bộ test bắt buộc (NFR-R.5) xanh; AC-18–AC-24 đạt ở chế độ đánh giá (v2.2); pre-flight chạy trên mọi nháp; checklist onboarding (FR-15.6) đủ cho ad account được bật; ChangeRequest tổng quát và kill switch đã triển khai; bắt đầu chỉ trên ad account nội bộ với cổng pilot |
| L2 → L3 (theo playbook) | L2 chạy ≥ 4 tuần; tỷ lệ hoàn tác/rollback ≤ 10%; playbook đã chạy shadow ≥ 2 tuần và thử trên ad account thử; (v2.3) playbook đã qua backtest, Trust Score đạt, không có CB-11 mở trong `trust_score.window_days`; Admin phê duyệt |
| **Mở bán SaaS** (D1) | **Bắt buộc:** App Review đã duyệt cho mọi quyền và Facebook Login for Business (v2.4: gồm quyền đăng bài và đọc Page/IG ở TS.9 nếu gói có content; quyền comment/nhắn tin nếu bật C8; v2.5: Advanced Access cho từng quyền của cấu hình Unified Login và cấu hình Page, app ở Live mode, TS.10 xong, Business Verification nếu Meta yêu cầu (cần kiểm)); Full access; TS.1–TS.8 xong; AC-15 và AC-17 đạt; kiểm thử xâm nhập không còn lỗi nghiêm trọng; điều khoản pháp lý sẵn sàng |
| Tenant bật ghi (GĐ3) | Tenant có ít nhất 1 Admin tenant và 1 Approver (D6); gói cho phép mức tự chủ tương ứng; token có `ads_management` |
| GĐ3 → GĐ4 (tối ưu theo CPQL) | ≥ 95% lead Lead Ads ghép được tới ad; anh đã xác nhận "≥ 80" hay "= 80" và danh sách trạng thái deal được tính; bảng deal chuẩn đã kiểm; dữ liệu chất lượng đủ chín (≥ 1 chu kỳ `maturity_days`) |
| Hạ cấp tự động | Bất kỳ lúc nào: tỷ lệ rollback/hoàn tác vượt ngưỡng, sự cố chi tiêu, đứt chuỗi audit, (v2.3) CB-11 hai thay đổi liên tiếp làm xấu đi → hạ về L1 hoặc L0 |
| Báo cáo "agent tạo ra kết quả" cho khách (v2.3) | Có holdout hoặc so nhóm agent với làm tay đạt cỡ mẫu tính trước (FR-6.15); nếu không thì chỉ báo cáo dạng chỉ báo yếu |
| GĐC1 → GĐC2 (bật đăng bài, v2.4) | AC-34–AC-38 đạt; Compliance Checker và Verifier claim chạy trên mọi nháp ≥ 2 tuần (MĐ, cần duyệt) không lọt bài BLOCK; K6 và huỷ bài hẹn giờ đã test trên Page/IG thử; kênh của tenant đủ điều kiện (AUD-33 sạch) |
| Bật tự duyệt CA1 (v2.4, sửa v2.5) | Tenant bật cho từng khách (MĐ tắt); loại bài đã qua shadow đủ `ca1_trust.min_shadow_posts` và Trust Score ≥ `ca1_trust.min_agreement_rate`; tỷ lệ bị sửa/từ chối ≤ `ca1_auto_max_reject_rate` (null = anh đặt); AC-43 đạt; khách không có `sac_categories` |
| Bật tự gửi trả lời (C8, v2.4, sửa v2.5) | Tenant bật; chỉ nhóm (a); mẫu và hỏi đáp KB đã duyệt; giới hạn tần suất đã đặt; chữ báo bot đã duyệt; AC-42, AC-44, AC-45 đạt; App Review quyền nhắn tin/comment |

---

## 10. Rủi ro dự án và câu hỏi mở

### 10.1 Rủi ro dự án

| # | Rủi ro | Khả năng | Ảnh hưởng | Giảm thiểu |
|---|---|---|---|---|
| RK-1 | Repo đang public làm lộ mã, cấu hình, dữ liệu khách | Đã xảy ra (theo API) | Rất cao | T0.1 làm ngay, trước mọi việc khác |
| RK-2 | Agent chi tiêu sai | Trung bình | Rất cao | Ma trận rủi ro, trần cứng, L2 chỉ trong ngưỡng, kill switch, breaker, rollback, PAUSED mặc định |
| RK-3 | Tier Limited (60 điểm) làm sync nóng không đủ cho nhiều ad account | Cao giai đoạn đầu | Cao | Lịch theo quota, ưu tiên ad account đang chạy, sớm đạt 500 lệnh gọi/15 ngày để xin Full access |
| RK-4 | App Review bị từ chối hoặc chậm, chưa có Full access, nên chưa mở bán được | Trung bình | Rất cao (chặn doanh thu SaaS) | Bắt đầu với tenant PTT; chuẩn bị hồ sơ từ GĐ1; tích luỹ 500 lệnh gọi sớm |
| RK-5 | Dữ liệu sai (tiền tệ cứng VND, `conversion_value` = 0, độ trễ Meta) dẫn tới quyết định sai | Cao nếu không sửa | Cao | GĐ0 sửa trước; breaker dữ liệu; điều kiện dữ liệu tối thiểu |
| RK-6 | Xung đột với chỉnh tay của media buyer | Cao | Trung bình | Thời gian nhường, ghim, tiền điều kiện, người luôn thắng |
| RK-7 | Thay đổi làm ad set học lại, hiệu quả giảm | Trung bình | Trung bình | Giới hạn tốc độ, `min_hours_between_edits`, theo dõi và rollback |
| RK-8 | LLM ảo giác hoặc bị prompt injection | Trung bình | Trung bình | LLM không ghi, số do code tính, validator, test tấn công |
| RK-9 | Lộ token hoặc PII | Thấp–trung bình | Rất cao | Mã hoá, xoay khoá, chỉ gateway giải mã, PII không vào prompt, repo private |
| RK-10 | Chi phí LLM vượt dự kiến | Trung bình | Thấp–trung bình | Trần theo khách, cache, suy giảm về mẫu câu |
| RK-11 | API/MCP của Meta thay đổi | Trung bình | Trung bình | MetaGateway, pin phiên bản, test hợp đồng |
| RK-12 | Đội ngũ không tin agent, tỷ lệ chấp nhận thấp | Trung bình | Trung bình | Dẫn chứng rõ, shadow mode, mở dần theo điều kiện 9.3 |
| RK-13 | Quy định bảo vệ dữ liệu cá nhân và điều khoản với khách chưa rõ | Trung bình | Cao | Luật sư kiểm, điều khoản hợp đồng trước GĐ3/GĐ4 và trước mở bán |
| RK-14 | Rò rỉ dữ liệu giữa tenant | Thấp–trung bình | Rất cao | RLS + phạm vi tenant ở ứng dụng, test cách ly tự động, kiểm thử xâm nhập |
| RK-15 | Một tenant dùng hết giới hạn insights cấp app (dùng chung một app Meta), làm chậm tenant khác | Trung bình | Cao | Bộ lập lịch công bằng theo tenant (FR-T.7), giới hạn theo gói |
| RK-16 | Chuyển CRM một agency thành SaaS đụng nhiều chỗ code cũ không có `tenant_id` (SQLite legacy, Flask) | Cao | Cao | Giới hạn phạm vi multi-tenant ở phần Meta + bảng liên quan trước; lộ trình di chuyển phần CRM còn lại tách riêng |
| RK-18 | Trường `learning_stage_info` không có cho mọi ad account/ad set (Meta nêu giới hạn); Account Quality, điểm phản hồi Page, 2FA admin có thể không có API | Cao | Trung bình | Coi thiếu là UNKNOWN, luật thận trọng; checklist xác nhận tay; ghi rõ "cần kiểm chứng trên Graph API" |
| RK-19 | Pre-flight báo nhầm nhiều (từ điển rộng) làm chậm đội, hoặc bỏ sót (từ điển hẹp) | Trung bình | Trung bình | WARN thay vì BLOCK cho luật mới; đo tỷ lệ nhầm; từ điển do tenant/luật sư duyệt |
| RK-20 | Luật learning/đợt thay đổi làm agent phản ứng chậm khi hiệu quả xấu | Trung bình | Trung bình | Ngoại lệ cho hành động bảo vệ Critical; tham số theo ad account |
| RK-21 | EMQ không có cho sự kiện lead từ CRM (Meta chỉ trả cho sự kiện web), CB-10 khó áp cho khách chỉ chạy Lead Ads | Cao | Trung bình | Dùng chỉ số phủ khoá khớp nội bộ (FR-16.5) có nhãn rõ; ngưỡng riêng; hỏi đại diện Meta |
| RK-22 | Holdout làm mất một phần chuyển đổi và tài khoản nhỏ không đủ lực thống kê | Cao | Trung bình | Tính cỡ mẫu trước (FR-6.15), không chạy khi không đủ lực; khách đồng ý trước; dùng geo/campaign holdout nhỏ |
| RK-23 | Bandit thêm/bớt creative làm ad set học lại liên tục | Trung bình | Cao | Chỉ quyết định theo đợt và lô (FR-7.27, FR-6.10), tôn trọng learning (FR-6.23), trần thăm dò |
| RK-24 | Nhiều vai trò LLM làm tăng chi phí và nguy cơ số sai | Trung bình | Cao | Verifier chặn số lệch (FR-A.6), trần chi phí theo tenant/vai trò, vai trò code chạy khi tắt LLM |
| RK-25 | Claim sai (giá, khuyến mãi, thông số dự án) lọt lên bài | Trung bình | Cao | Không nguồn không claim (FR-17.21), Verifier claim BLOCK (FR-17.22), CA2 cho claim giá |
| RK-26 | Ảnh AI gây hiểu nhầm (đặc biệt BĐS) hoặc thiếu khai báo AI làm bài/tài khoản mất đề xuất | Trung bình | Cao | Cờ khai báo tự động, xác minh khai báo trước khi đăng, "ảnh minh họa", CA2, AUD-34 |
| RK-27 | Khai báo AI cho bài FB feed chỉ đặt được khi sửa bài (v27.0), không chắc sửa được bài đang hẹn giờ | Trung bình | Trung bình | Test trên Page thử; nếu không được thì khai báo tay hoặc đăng bài đó bằng chế độ internal_publish rồi sửa ngay và xác minh |
| RK-28 | Kill switch không huỷ kịp bài đã hẹn trên Meta | Trung bình | Trung bình | Cửa sổ đẩy lên Meta nhỏ (MĐ 24 giờ), huỷ theo giờ gần nhất, báo danh sách lỡ đăng |
| RK-29 | Quota IG (50 hay 100) và hạn mức Reels làm trễ lịch | Trung bình | Trung bình | Đọc quota thật, dự trữ, ưu tiên bài |
| RK-30 | Chi phí sinh ảnh/video tăng nhanh, điều khoản thương mại của model không rõ | Trung bình | Trung bình | Trần chi phí theo tenant (null = tắt), anh duyệt lựa chọn model/nhà cung cấp |
| RK-31 | (v2.5) Hàng đợi CA3 dồn vì khách BĐS là mảng chính, bài trễ giờ đăng | Cao | Trung bình | SLA CA3 tham số, cho khách duyệt qua portal, nhắc sớm, lịch nội dung duyệt theo lô; KPI đúng giờ chỉ tính bài đã duyệt trước hạn |
| RK-32 | (v2.5) Tên quyền và yêu cầu App Review (Business Verification, tên `..._content_publish`/`..._content_publishing`) khác dự kiến, trễ mở bán | Trung bình | Cao | Đối chiếu App Dashboard sớm (TS.9), nộp quyền theo nhóm, tenant PTT dùng Standard Access trong lúc chờ |
| RK-33 | (v2.5) Tự gửi trả lời sai hoặc bị coi là spam; khách không biết đang nói chuyện với bot | Trung bình | Trung bình | Chỉ nhóm (a), mẫu đã duyệt, giới hạn tần suất, dấu hiệu bot, nút xoá và tắt nhanh |
| RK-17 | Điều kiện, chi phí, duyệt mẫu tin của Zalo OA/ZNS chưa rõ | Trung bình | Trung bình | Bắt đầu với chế độ webhook; in-app luôn là kênh dự phòng |

### 10.2 Câu hỏi mở cần anh chốt

#### 10.2.1 Đã chốt (v2.1)

| # (v2.0) | Câu hỏi | Quyết định | Phần còn mở |
|---|---|---|---|
| 1 | Mô hình bán | ✅ **SaaS cho nhiều khách**, multi-tenant từ đầu (D1) | Giá, gói, cổng thanh toán (câu 21) |
| 2 | Ai là Admin/Approver, SLA duyệt | ✅ **Vai trò cấu hình được trong RBAC, mỗi tenant tự gán** (D6) | SLA duyệt (câu 2 bên dưới) |
| 3 | Ngưỡng ma trận rủi ro | ✅ **Tự áp dụng tối đa 10% cho cả tăng và giảm** (D2) | `r2_max_increase_pct` (MĐ 20), `r2_max_decrease_pct` (MĐ 50); tạm dừng có tính là "giảm" không (câu 22) |
| 10 | Kênh thông báo chính | ✅ **In-app trong CRM (ops-web, portal) + Zalo**; Slack/email tuỳ chọn (D3) | Chế độ Zalo và OA của ai (câu 10) |
| 11 | Lead chất lượng và doanh thu | ✅ **Lead điểm ≥ 80 trên CRM** (D4); **doanh thu lấy từ deal** (D5) | "≥ 80" hay "= 80"; trạng thái deal được tính; ngày ghi doanh thu (câu 11, 23, 24) |
| 20 | Portal khách | ✅ **Client portal là tính năng chính** (D1) | Khách có được duyệt ngân sách trên portal không (câu 20) |

**Đã chốt (v2.5), anh chốt ngày 14/12/2026:**

| # | Câu hỏi | Quyết định | Phần còn mở |
|---|---|---|---|
| C-IG (mới) | Kiểu đăng nhập Instagram | ✅ **Unified Login làm đường chính** cho IG và ad account; FB Page qua cấu hình Facebook Login for Business riêng trên cùng app (FR-1.12–1.16, FR-18.29–18.32) | Hạn token, Business Verification, tên quyền đăng bài trong dashboard (câu 59) |
| 46 | Mức duyệt CA1–CA3, tự duyệt CA1, ngành nhạy cảm | ✅ **CA1 tự duyệt có điều kiện, tắt mặc định, bật theo tenant** (FR-17.37–17.43); ✅ **CA3 gồm 4 Special Ad Categories** + ngành nhạy cảm khác + khủng hoảng (FR-17.44) | Giá trị ngưỡng Trust Score, chống trùng (câu 61); danh sách ngành nhạy cảm ngoài SAC |
| 54 | C8 trả lời comment/inbox | ✅ **Có làm, 3 nhóm a/b/c**; tự gửi chỉ nhóm (a) bằng mẫu/câu đã duyệt; private reply luôn người bấm; nói rõ là bot (FR-18.33–18.40) | Giới hạn tần suất, chữ báo bot, pháp lý (câu 60, 62) |
| 29 (một phần) | Ngành khách thuộc Special Ad Categories | ✅ Khách BĐS = `HOUSING`, đi CA3; ngân sách ±10% vẫn theo ma trận R (`sac.budget_changes_require_ca3` = false) | Danh sách ngành của từng khách hiện tại; từ điển từ cấm (phần còn lại câu 29) |

**Đã chốt (v2.6), anh chốt ngày 14/12/2026:**

| # | Câu hỏi | Quyết định | Phần còn mở |
|---|---|---|---|
| 57 | Khai SAC khi chỉ nhắm Việt Nam | ✅ **Quy tắc cứng**: bắt buộc HOUSING khi có quốc gia trong `sac.restricted_countries` hoặc nhà quảng cáo ở Mỹ; **mặc định NONE** khi nhà QC ở VN và chỉ nhắm VN, opt-in theo campaign; lý do vào audit log (FR-10.22, FR-10.23) | Trường đọc quốc gia nhà QC, mã vị trí Meta cho vùng lãnh thổ (câu 64) |
| 47 | Ai duyệt CA3 | ✅ **Cả hai, lần lượt**: Approver nội bộ rồi khách; ngoại lệ uỷ quyền bằng văn bản cho template cố định (FR-17.47, FR-17.48) | Mẫu văn bản uỷ quyền (câu 65) |
| 58 | SLA duyệt CA3 | ✅ **Giờ làm việc**: Approver 4, khách 24, tổng ≤ 48; nhắc 50%/80%; chuyển Approver dự phòng; EXPIRED không tự duyệt; lịch cách ≥ 48 giờ làm việc (FR-17.45, FR-17.49–17.51) | Giờ làm việc mặc định, bài gấp (câu 66, 67) |

#### 10.2.2 Còn mở

2. **SLA duyệt:** MĐ R2 4 giờ, R3 24 giờ, R4 24 giờ + 2 người có đúng không? Tenant có được tự đổi SLA không?
3. **Ngưỡng R2:** chốt `r2_max_increase_pct` (MĐ 20) và `r2_max_decrease_pct` (MĐ 50).
4. **Trần ngân sách** ngày/tháng theo khách: tenant tự đặt; có bắt buộc khách duyệt không?
5. **Điều kiện nâng L1→L2:** L1 ≥ 4 tuần, ≥ 30 đề xuất, tỷ lệ chấp nhận ≥ 60% có đúng không? Gói nào được L2/L3?
6. **Playbook L3:** playbook nào được chạy hoàn toàn tự động? PB-01 có được tạm dừng campaign trong giờ cấm khi vượt trần cứng không?
7. **Giờ cấm và người trực** (MĐ áp cho mọi tenant hay tenant tự đặt?).
8. **Token và khoá:** system user token loại 60 ngày hay không hết hạn? Khoá chủ mã hoá giữ ở đâu (KMS đám mây hay file trên VPS)?
9. **LLM:** nhà cung cấp/model (code hiện mặc định `gpt-4o-mini`), ngân sách, có cho gửi dữ liệu quảng cáo (đã bỏ PII) ra máy chủ nước ngoài không? Chi phí LLM tính vào gói thế nào?
10. **Zalo:** dùng chế độ webhook hay Zalo OA API/ZNS? Một OA chung của PTT cho mọi tenant hay mỗi tenant dùng OA riêng? (điều kiện, chi phí, duyệt mẫu tin: cần kiểm.)
11. **Điểm 80:** là "≥ 80" hay "đúng bằng 80"? Điểm chuẩn là `crm_leads.lead_score` (`crm_lead_scoring.py`) hay điểm AI v2 (`lead-score.engine.ts`)? Lấy điểm sau bao nhiêu ngày (MĐ 7)?
12. **Tiền tệ:** có ad account USD không? Nguồn tỷ giá nếu cần quy đổi (deal đang theo VND)?
13. **Quy mô dự kiến** khi mở bán: số tenant, số ad account, tổng chi/ngày (quyết định quota, hạ tầng).
14. **Pháp lý:** điều khoản dịch vụ, thoả thuận xử lý dữ liệu, tải danh sách khách hàng lên Meta.
15. **KPI:** xác nhận "≥ 60% đề xuất được chấp nhận" (v1 ghi "=60%"); đo baseline thời gian làm báo cáo bằng cách nào?
16. **Ads MCP:** có dùng không, khi nào?
17. **Lưu trữ:** thời hạn lưu audit, insights, bộ nhớ agent, log prompt; xoá dữ liệu khi tenant huỷ.
18. **Repo public:** ai chuyển sang private và xoay khoá, hạn khi nào?
19. **Giám sát kỹ thuật:** công cụ metrics/alert ngoài Sentry.
20. **Portal:** khách có được duyệt ngân sách/trần trên portal không? Khách thấy loại cảnh báo nào (MĐ chỉ Critical về chi tiêu và ad bị từ chối)?
21. **Gói và thanh toán (mới):** danh mục gói, giới hạn từng gói, có dùng thử không, cổng thanh toán nào? (tài liệu không đặt giá.)
22. **Tạm dừng (mới):** tạm dừng ad/ad set trong PB-01/PB-02/PB-07 có được tự áp dụng như hiện thiết kế, hay coi là "giảm 100%" nên luôn phải duyệt?
23. **Trạng thái deal được tính (mới):** chỉ `chot`/won? Có tính deal đã ký nhưng chưa thu tiền không? Giá trị trước hay sau VAT/chiết khấu? Bảng deal chuẩn là `crm_cases` hay module `sales/`?
24. **Ngày ghi doanh thu (mới):** ghi theo ngày tạo lead (MĐ, để ROAS khớp chi tiêu) hay theo ngày chốt deal?
25. **Vùng dữ liệu (mới):** tenant có yêu cầu dữ liệu lưu tại Việt Nam không?
26. **Learning (v2.2):** cooldown sau thay đổi lớn bao nhiêu ngày (MĐ 7)? Ngưỡng ngân sách coi là "có nguy cơ học lại" (MĐ 20 theo nguồn tham khảo, Meta không nêu %)?
27. **Đợt thay đổi (v2.2):** tối đa mấy đợt/tuần (MĐ 2), vào ngày giờ nào? Có áp dụng cho thay đổi người tạo trên RNOSAI không, hay chỉ cho agent?
28. **Scale theo bậc (v2.2):** khoảng cách giữa hai bậc (MĐ 3 ngày)? Số lần tăng liên tiếp tối đa trước khi phải duyệt (MĐ 3) và tổng mức tăng tối đa trong cửa sổ?
29. **Pre-flight (v2.2):** ai cung cấp và duyệt từ điển từ cấm/hứa hẹn theo ngành (PTT, tenant hay luật sư)? Ngành nào của khách hiện tại thuộc nhóm hạn chế hoặc Special Ad Categories? (v2.5: phần BĐS = HOUSING đã chốt, xem 10.2.1; còn mở danh sách các khách khác.)
30. **Gửi lại ad bị từ chối (v2.2):** tối đa mấy lần (MĐ 2), cách nhau bao lâu? Ngưỡng CB-07 (số ad bị từ chối/24 giờ, tỷ lệ)?
31. **Warm-up (v2.2):** tài khoản bao nhiêu ngày tuổi thì coi là mới, lịch trần chi tăng dần thế nào?
32. **Ngân sách campaign mới (v2.2):** mức ngân sách ngày nào thì nâng lên R4, theo từng khách hay chung?
33. **PB-13 (v2.2):** CPL vượt mục tiêu bao nhiêu % và mấy lần kiểm liên tiếp (MĐ 2 theo nguồn tham khảo) thì đề xuất tạm dừng?
34. **Advantage+ (v2.2):** có muốn agent gợi ý Advantage+ không, cho loại campaign nào?
35. **Lịch mùa vụ (v2.2):** ai nhập lịch ngày lễ/mùa vụ (PTT cho mọi tenant hay từng tenant)?
36. **Địa lý (v2.2):** danh sách địa lý cho phép của từng khách lấy ở đâu (hợp đồng, CRM)?
37. **EMQ/độ phủ (v2.3):** ngưỡng EMQ chặn scale (`emq_min_for_scale`) và độ phủ chặn scale là bao nhiêu? Meta không công bố mức EMQ "đạt"; ví dụ độ phủ của Meta là 75%.
38. **Thu fbc/fbp/IP/UA (v2.3):** có làm phần thu ở landing page/form web của khách không (cần đồng ý thu thập và luật sư xem)? Khách nào có landing page riêng gắn Pixel?
39. **Holdout (v2.3):** anh chấp nhận tỷ lệ giữ lại và chi phí cơ hội ở mức nào? α, lực thống kê, MDE mặc định? Khách có phải đồng ý bằng văn bản cho test agent với làm tay không?
40. **Creative bandit (v2.3):** trần thăm dò `max_explore_share`; giữ ngưỡng CTR giảm 25% (A4) hay 30% (v2.2)? Ngưỡng tần suất cho audience ấm?
41. **Trust Score, backtest, shadow (v2.3):** các ngưỡng `min_acceptance_rate`, `min_improvement_72h_rate`, `worsen_threshold_pct`, `min_agreement_rate`, `max_false_positive_rate`, số ngày lịch sử?
42. **Định tuyến model (v2.3):** anh chọn phương án nào trong 4 lựa chọn FR-A.7? Trần chi phí LLM mỗi tenant/tháng?
43. **Dự án BĐS (v2.3):** nguồn chuẩn của dự án là `crm_leads.re_project_id` hay `hub_campaign_map`? Campaign chạy nhiều dự án thì chia chi tiêu theo quy tắc nào? Deal (`crm_cases`) lấy dự án từ đâu?
44. **Profit ROAS (v2.3):** có khách nào bán hàng online có Purchase thật và chịu cung cấp biên lợi nhuận không? Nếu không, bỏ khỏi lộ trình.
45. **Content, model sinh ảnh/video (v2.4):** anh chọn phương án nào ở FR-17.10 (ComfyUI tự host, dịch vụ thương mại, model mở khác, không sinh)? ComfyUI đang chạy ở đâu, workflow nào dùng cho khách? Trần chi phí sinh mỗi tenant/ngày/tháng?
46. ✅ **Đã chốt ở v2.5** (xem 10.2.1). ~~Mức duyệt (v2.4): xác nhận tiêu chí CA1–CA3; danh sách ngành nhạy cảm; có bật tự duyệt CA1 không, ngưỡng tỷ lệ bị sửa/từ chối để giữ tự duyệt?~~ Phần ngưỡng chuyển sang câu 61.
47. ✅ **Đã chốt ở v2.6** (xem 10.2.1). ~~Khách duyệt CA3: khách duyệt qua portal được không, hay chỉ Approver của PTT?~~
48. **KPI đúng giờ (v2.4):** giữ 95% và lệch ≤ 2 phút? Với FB chọn chế độ hẹn giờ Meta (đúng giờ tốt hơn, kill switch phải gọi API huỷ) hay đăng từ hàng đợi nội bộ (kill tức thời)? Cửa sổ đẩy lên Meta MĐ 24 giờ có được không?
49. **Khai báo AI cho bài FB feed (v2.4):** nếu không đặt được khi tạo/hẹn giờ, anh chọn khai báo tay trên Business Suite hay chỉ đăng bài AI qua Reels/IG/chế độ đăng ngay?
50. **"Ảnh minh họa" (v2.4):** chữ chính xác, vị trí, cỡ chữ trên hình; có áp cho ảnh 3D phối cảnh do designer làm (không phải AI) không?
51. **Brand Kit/KB (v2.4):** ai cung cấp và duyệt nguồn giá/khuyến mãi của từng dự án (khách hay AM)? Nguồn hiện có ở đâu (CRM `crm_re_projects`, file)?
52. **Ảnh người thật (v2.4):** quy trình xác nhận quyền hình ảnh (người mẫu, khách hàng)?
53. **Boost (v2.4):** boost dùng ad account nào của khách, ngân sách mặc định, ai bật? (v2.5: boost bài của khách BĐS là campaign SAC nên cần CA3.)
54. ✅ **Đã chốt ở v2.5** (xem 10.2.1). ~~C8 (v2.4): có làm gợi ý trả lời comment/inbox không? Nếu có, mẫu nào được tự gửi?~~
55. **Tần suất đăng (v2.4):** số bài mỗi tuần/kênh mục tiêu cho từng gói dịch vụ SaaS?
56. **Kênh khác (v2.4):** xác nhận Threads, TikTok, YouTube, Facebook Group ngoài phạm vi; có cần lộ trình sau không?
57. ✅ **Đã chốt ở v2.6** (xem 10.2.1). ~~Khai SAC khi chỉ nhắm Việt Nam.~~
58. ✅ **Đã chốt ở v2.6** (xem 10.2.1). ~~SLA duyệt CA3.~~ Phần bài gấp chuyển sang câu 67.
59. **Unified Login (v2.5):** chọn hạn token khi tạo cấu hình (có hết hạn hay không); business portfolio nào sở hữu app Meta (của PTT); ai làm Business Verification nếu Meta yêu cầu; ai đối chiếu tên quyền đăng bài trong App Dashboard?
60. **Báo bot (v2.5):** chữ báo tự động chính xác (ví dụ "Tin trả lời tự động"), đặt ở mọi câu tự gửi hay chỉ câu đầu luồng? Nhờ luật sư kiểm yêu cầu ở Việt Nam và các nước khách nhắm tới.
61. **Ngưỡng tự duyệt CA1 (v2.5):** `ca1_trust.min_shadow_posts`, `window_days`, `min_agreement_rate`, `ca1_auto_max_reject_rate`; chống trùng: cửa sổ (MĐ 14 ngày), cách đo (MĐ so chữ bằng code) và `max_similarity`?
62. **Giới hạn tự gửi comment (v2.5):** số câu tự gửi tối đa mỗi người/ngày, mỗi tài khoản/giờ, cùng mẫu mỗi bài; ngưỡng tin cậy phân loại khi dùng LLM?
63. **ISSUES_ELECTIONS_POLITICS (v2.5):** PTT có nhận khách thuộc nhóm này không? MĐ spec là không bật (`sac.allow_issues_elections_politics` = false).
64. **Quốc gia nhà quảng cáo (v2.6):** lấy từ trường nào của ad account/business (cần kiểm trên tài liệu Meta), hay Admin tenant khai tay? Ad account của khách BĐS hiện đăng ký quốc gia nào?
65. **Uỷ quyền CA3 (v2.6):** mẫu văn bản uỷ quyền (luật sư soạn), thời hạn tối đa, ai phía khách được ký; có cho uỷ quyền qua email xác nhận hay bắt buộc văn bản ký?
66. **Giờ làm việc (v2.6):** lịch mặc định cho tenant PTT (ngày và giờ trong tuần, ngày lễ Việt Nam do ai nhập)? Có tính thứ Bảy không?
67. **Bài gấp CA3 (v2.6):** bài thời sự/khuyến mãi gấp có đường rút ngắn không, hay luôn chịu quy tắc 48 giờ làm việc?

---

## 11. Phụ lục

### Phụ lục A – Policy JSON mẫu

> **Tất cả giá trị dưới đây là tham số mặc định đề xuất, cần anh duyệt, trừ các giá trị ghi "đã chốt" (D2, D3, D4, D5).** Policy gắn với một tenant (`tenant_id`); trần của nền tảng (như 10% tự áp dụng) tenant chỉ được đặt thấp hơn. Trường để `null` là giá trị anh phải đặt theo khách (không có mặc định chung). Policy cấp hẹp (khách, ad account, playbook) chỉ được chặt hơn cấp rộng, trừ khi Admin cho phép.

```json
{
  "policy_id": "pol_default",
  "version": 1,
  "tenant_id": null,
  "scope": {"level": "tenant", "id": null},
  "_ghi_chu": "Mặc định đề xuất, cần anh duyệt. Thay đổi policy là thao tác R4.",
  "status": "draft_pending_owner_approval",
  "currency_mode": "ad_account",
  "timezone_mode": "ad_account",
  "autonomy": {
    "max_level": "L1",
    "auto_apply_actions": ["pause_ad", "pause_adset", "budget_decrease", "budget_increase", "budget_reallocate", "rename", "create_draft"],
    "never_auto": ["content_publish_unreviewed", "post_delete", "ai_disclosure_remove", "private_reply_auto", "sac_targeting_or_creative_change", "activate", "targeting_change", "bid_strategy_change", "ad_copy_apply", "ab_test", "customer_list_upload", "delete", "policy_change"],
    "pre_execute_delay_minutes": {"default": 15, "PB-01": 0, "PB-07": 0},
    "undo_window_hours": 24,
    "auto_downgrade": {"rollback_or_undo_rate_pct_7d": 20, "downgrade_to": "L1"}
  },
  "risk": {
    "budget": {
      "r2_max_increase_pct": 20,
      "r2_max_decrease_pct": 50,
      "auto_max_increase_pct": 10,
      "auto_max_decrease_pct": 10,
      "_ghi_chu_auto": "Đã chốt (D2): tự áp dụng tối đa 10% cho cả tăng và giảm, tính so với ngân sách hiện tại trên Meta, cộng dồn trong 24 giờ. Trên 10% phải duyệt theo ma trận R. Đây là trần nền tảng; tenant chỉ được đặt thấp hơn.",
      "max_abs_change_per_day": null
    },
    "max_objects_per_request": 10,
    "approval_sla_hours": {"R2": 4, "R3": 24, "R4": 24},
    "r4_requires_two_distinct_approvers": true,
    "expired_recreate_cooldown_hours": 24
  },
  "caps": {
    "daily_spend_per_ad_account": {"value": null, "currency": null},
    "monthly_spend_per_ad_account": {"value": null, "currency": null},
    "daily_spend_per_client": {"value": null, "currency": null},
    "monthly_spend_per_client": {"value": null, "currency": null},
    "monthly_alert_thresholds_pct": [80, 95]
  },
  "velocity": {
    "min_hours_between_edits": {"budget": 24, "status": 0, "targeting": 72},
    "max_agent_crs_per_day_per_ad_account": 10,
    "max_budget_shift_pct_per_day": 30,
    "manual_edit_yield_hours": 24,
    "human_undo_lock_days": 7,
    "meta_min_seconds_between_edits_same_object": 30
  },
  "blackout": {
    "windows_ad_account_tz": ["00:00-06:00"],
    "allow_protective_actions": ["PB-01", "PB-07"],
    "allow_rollback": true
  },
  "data_freshness": {
    "max_hot_sync_age_minutes": 30,
    "_ghi_chu": "v2.2, FR-9.28: tuổi dữ liệu tối đa theo loại hành động, quá thì E_STALE_DATA.",
    "max_age_minutes_by_action": {"protective": 30, "budget_change": 30, "structure_or_creative": 1440}
  },
  "monitoring": {
    "window_hours": {"budget_change": 24, "pause": 24, "creative_rotation": 72, "reallocation": 48},
    "checkpoints_hours": [6, 24, 48, 72],
    "auto_rollback": {
      "budget_increase": {"metric": "cpa", "worse_than_baseline_pct": 25, "min_spend_multiple_of_target_cpa": 1},
      "budget_decrease": {"metric": "results_per_day", "drop_pct": 40},
      "pause_adset": {"metric": "campaign_results", "drop_pct": 30},
      "creative_rotation": {"metric": "ctr", "worse_than_previous_pct": 20, "min_impressions": 5000},
      "reallocation": {"metric": "group_cpa", "worse_than_baseline_pct": 15},
      "max_auto_rollbacks_per_object_hours": 72
    }
  },
  "circuit_breaker": {
    "meta_errors_ad_account": {"consecutive_write_errors": 5, "error_rate_pct_15m": 20, "open_on_auth_error": true, "half_open_after_minutes": 15},
    "meta_errors_global": {"ad_accounts_open_15m": 3},
    "metric_extreme": {"spend_zscore": 4},
    "quota_warn_pct": 70
  },
  "playbooks": {
    "PB-01": {"enabled": true, "max_level": "L3", "spend_vs_normal_curve_pct": 50, "hard_cap_action": "pause_top_spenders"},
    "PB-02": {"enabled": true, "max_level": "L2", "spend_multiple_of_target_cpl": 2, "min_hours_since_start": 24, "skip_last_active_adset": true},
    "PB-03": {"enabled": true, "max_level": "L2", "fatigue_score_threshold": 70, "frequency_7d": 3.0, "frequency_applies_to": "cold", "frequency_7d_warm": null, "ctr_drop_from_peak_pct": 25, "min_impressions": 5000},
    "PB-04": {"enabled": true, "max_level": "L2", "min_results_per_adset": 5, "keep_total_budget": true},
    "PB-05": {"enabled": true, "max_level": "L1", "requires_preflight": true},
    "PB-06": {"enabled": false, "max_level": "L1"},
    "PB-07": {"enabled": true, "max_level": "L3"},
    "PB-08": {"enabled": true, "max_level": "L3"},
    "PB-09": {"enabled": true, "max_level": "L1"},
    "PB-10": {"enabled": true, "max_level": "L3", "schedule": "weekly"},
    "PB-11": {"enabled": false, "max_level": "L1", "lead_maturity_days": 7, "min_lead_score": 80},
    "PB-12": {"enabled": true, "max_level": "L1"},
    "PB-13": {"enabled": true, "max_level": "L1", "auto_pause": false},
    "PB-14": {"enabled": false, "max_level": "L1"},
    "PB-15": {"enabled": false, "max_level": "L1", "top_post_percentile": null}
  },
  "alerts": {
    "spend_spike_pct_vs_median_7d": 50,
    "zscore_threshold": 2.0,
    "zscore_window_days": 14,
    "cpl_high_pct": 15,
    "group_window_minutes": 60,
    "escalate_after_minutes": {"Critical": 15, "High": 60}
  },
  "notifications": {
    "_ghi_chu": "Đã chốt (D3): kênh chính là in-app CRM và Zalo; Slack/email tuỳ chọn, mặc định tắt.",
    "primary_channels": ["in_app", "zalo"],
    "optional_channels": {"slack": false, "email": false},
    "zalo_mode": "webhook",
    "routing": {
      "Critical": ["in_app", "zalo"],
      "High": ["in_app", "zalo"],
      "Medium": ["in_app"],
      "Low": ["in_app_digest"]
    },
    "share_with_client_portal": ["spend_critical", "ad_rejected"],
    "mark_notified_when": "at_least_one_primary_channel_succeeded"
  },
  "quality": {
    "_ghi_chu": "Đã chốt (D4): lead đạt chất lượng là lead đạt điểm 80 trên CRM. Cần anh xác nhận là >= 80 hay đúng bằng 80.",
    "min_lead_score": 80,
    "score_source": "crm_leads.lead_score",
    "comparison": "gte_pending_confirmation",
    "maturity_days": 7,
    "cpql_formula": "spend / count(leads where lead_score >= min_lead_score)"
  },
  "revenue": {
    "_ghi_chu": "Đã chốt (D5): doanh thu lấy từ deal CRM. Trạng thái deal được tính và ngày ghi doanh thu cần anh xác nhận.",
    "source": "crm_deal",
    "counted_statuses": ["chot"],
    "counted_statuses_status": "pending_owner_confirmation",
    "deal_to_lead": "crm_leads.converted_case_id",
    "attribution": "last_touch",
    "revenue_date": "lead_created_date",
    "revenue_date_status": "pending_owner_confirmation",
    "currency": "VND",
    "write_to": "daily_performance.conversion_value"
  },
  "learning": {
    "_ghi_chu": "v2.2, mục 4.7.7. 50 sự kiện/tuần và danh sách thay đổi lớn theo tài liệu Meta; 20% là của nguồn bên thứ ba, Meta không nêu %.",
    "meta_exit_events_per_week_reference": 50,
    "budget_change_significant_pct": 20,
    "cooldown_days_after_significant_edit": 7,
    "limited_alert_days": 7,
    "no_touch_statuses": ["LEARNING"],
    "unknown_status_policy": "treat_as_learning",
    "exceptions": ["PB-01", "PB-07", "AUD-27", "hard_cap_breach"]
  },
  "change_batching": {
    "max_batches_per_week": 2,
    "preferred_days": ["TUE", "FRI"],
    "window_days": 7,
    "applies_to": ["agent"]
  },
  "scaling": {
    "_ghi_chu": "Mỗi bậc tối đa 10% (D2, đã chốt). Mức 15-25% của nguồn tham khảo không áp dụng.",
    "max_step_pct": 10,
    "min_days_between_steps": 3
  },
  "spend_increase_guard": {
    "max_consecutive_increases": 3,
    "window_days": 14,
    "max_cumulative_increase_pct": 30,
    "require_independent_model_confirmation": true
  },
  "consecutive_breach": {
    "metric_before_crm": "cpl",
    "metric_after_crm": "cpql",
    "threshold_pct": 30,
    "checks": 2,
    "action": "recommend_pause_and_review"
  },
  "new_campaign": {
    "daily_budget_r4_threshold": {"value": null, "currency": null}
  },
  "structure": {
    "min_ads_per_adset": 3,
    "max_adsets_per_campaign_same_goal": null,
    "min_weekly_results_per_adset_target": 50
  },
  "seasonality": {
    "enabled": true,
    "calendar_source": "meta_seasonality_calendar",
    "min_history_days_same_period": 365
  },
  "causality": {
    "min_confidence_for_auto": "medium",
    "methods": ["pre_post_adjusted", "control_group", "holdout", "ab_test"],
    "pre_post_label": "weak_indicator",
    "pre_post_max_confidence": "low",
    "causal_wording_requires": ["holdout", "ab_test", "conversion_lift"]
  },
  "preflight": {
    "dictionary_source": "meta_preflight_dictionaries",
    "landing_timeout_seconds": 10,
    "landing_keyword_match_min_pct": 30,
    "allowed_domains_source": "client_settings",
    "new_rule_default_verdict": "WARN"
  },
  "ad_rejection": {
    "max_resubmits_per_ad": 2,
    "min_hours_between_resubmits": 24,
    "spike_count_24h": 3,
    "spike_rate_pct": 20
  },
  "account_health": {
    "spend_cap_warn_pct": [80, 95],
    "block_writes_when_status_not_active": true
  },
  "warmup": {
    "account_age_days": null,
    "daily_cap_schedule": null,
    "increase_requires_approval": true
  },
  "geo": {
    "allowed_locations": null,
    "out_of_area_spend_alert_pct": 5
  },
  "handoff": {
    "on": ["stale_data", "api_error_repeated", "rate_limited", "breaker_open", "data_conflict"],
    "notify": ["in_app", "zalo"]
  },
  "signal_quality": {
    "enabled": false,
    "emq_alert": null,
    "emq_drop_alert": null,
    "emq_min_for_scale": null,
    "coverage_goal_pct": 75,
    "coverage_min_for_scale_pct": null,
    "internal_match_key_min_pct": null,
    "recover_days": 3,
    "graph_api_version": "config"
  },
  "incrementality": {
    "min_test_days": 14,
    "max_test_days": 28,
    "alpha": null,
    "power": null,
    "mde_relative": null,
    "holdout_share": null,
    "freeze_during_test": true,
    "agent_vs_manual_requires_client_consent": true,
    "incremental_attribution": "beta_needs_verification",
    "profit_roas": "beta_needs_verification"
  },
  "creative_bandit": {
    "enabled": false,
    "algorithm": "thompson_sampling",
    "max_explore_share": null,
    "max_new_ads_per_batch": null,
    "min_impressions_per_arm": 5000,
    "decide_only_in_batches": true,
    "respect_learning": true,
    "one_variable_per_test": true,
    "variables": ["hook", "cta", "format", "offer_presentation"]
  },
  "allocation": {
    "metric_priority": ["incrementality_adjusted_cpa_roas", "cpql", "platform_cpa_cpl"],
    "lift_max_age_days": null,
    "pacing_alert_pct": null,
    "max_step_pct": 10,
    "respect_pins": true
  },
  "trust_score": {
    "window_days": 28,
    "min_decisions": 30,
    "min_acceptance_rate": null,
    "min_improvement_72h_rate": null,
    "worsen_tolerance_pct": null
  },
  "write_lock": {
    "consecutive_worsening_changes": 2,
    "evaluation_hours": 72,
    "worsen_threshold_pct": null,
    "min_results": null,
    "unlock": "admin_manual"
  },
  "shadow": {
    "match_window_hours": 24,
    "min_days": 14,
    "min_agreement_rate": null
  },
  "backtest": {
    "min_history_days": null,
    "min_agreement_rate": null,
    "max_false_positive_rate": null,
    "allow_cap_violations": 0
  },
  "memory": {
    "learning_scope": "ranking_only",
    "may_change_policy": false,
    "cross_tenant_learning": false,
    "retention_days": null
  },
  "agents": {
    "roles": ["monitor", "analyst", "creative", "compliance", "executor", "reporter", "verifier"],
    "executor_uses_llm": false,
    "verifier_blocks_on_mismatch": true,
    "verifier_tolerance": {"counts": 0, "money": 0, "ratios": "display_rounding"},
    "model_routing": {"light": "config", "strong": "config"},
    "role_monthly_cap_usd": null,
    "llm_enabled_from_phase": "GD2"
  },
  "reporting": {
    "narrative_sections": ["what_changed", "why", "result", "next_step"],
    "agent_effectiveness_report": true,
    "white_label": "by_plan"
  },
  "content": {
    "enabled": false,
    "channels": ["fb_page", "ig"],
    "out_of_scope_channels": ["fb_group", "threads", "tiktok", "youtube"],
    "claims_require_kb": true,
    "top_post_percentile": null,
    "llm_enabled_from_phase": "GDC1"
  },
  "asset_generation": {
    "enabled": false,
    "routing": {"image": "config", "image_edit": "config", "video": "config", "text_overlay": "config"},
    "adapter_options": ["comfyui_self_hosted", "commercial_api", "other_self_hosted", "none_human_assets"],
    "aspect_ratios": ["1:1", "4:5", "9:16"],
    "keep_c2pa_iptc": true,
    "ocr_text_check": true,
    "deformation_check": true,
    "tenant_daily_cap_usd": null,
    "tenant_monthly_cap_usd": null,
    "prompt_retention_days": null
  },
  "content_approval": {
    "levels": {
      "CA1": {"approvers": ["editor"], "note": "anh gọi là L1"},
      "CA2": {"approvers": ["editor", "account_manager"], "triggers": ["price_claim", "real_person", "photoreal_ai", "real_estate_ai_image"], "note": "anh gọi là L2"},
      "CA3": {"approvers_sequence": ["approver", "client_approver"], "triggers": ["special_ad_category", "sensitive_industry", "crisis_mode"], "note": "anh gọi là L3; v2.5 thêm SAC; v2.6 duyệt lần lượt"}
    },
    "ca1_auto_approve": false,
    "ca1_auto_conditions": ["compliance_pass", "approved_template", "no_price_rate_promo_claim", "no_real_person_or_photoreal_ai", "not_sensitive_or_sac", "type_trust_score_ok", "not_duplicate_recent"],
    "ca1_trust": {"min_shadow_posts": null, "window_days": null, "min_agreement_rate": null},
    "ca1_dedup": {"window_days": 14, "method": "text_shingle_jaccard", "max_similarity": null},
    "ca1_quick_takedown_roles": ["approver", "tenant_admin"],
    "ca1_auto_max_reject_rate": null,
    "ca3": {
      "note": "giá trị anh đề xuất, không phải quy định của Meta",
      "mode": "sequential_internal_then_client",
      "internal_sla_business_hours": 4,
      "client_sla_business_hours": 24,
      "total_sla_business_hours": 48,
      "reminder_pcts": [50, 80],
      "backup_approver_ids": [],
      "on_internal_overdue": "escalate_to_backup",
      "on_total_overdue": "EXPIRED",
      "auto_approve_on_expiry": false,
      "min_lead_business_hours": 48,
      "min_lead_business_hours_delegated": 48,
      "delegation": {"enabled": true, "requires_written_evidence": true, "scope": "fixed_template_preapproved_claims_only"},
      "business_calendar": {"source": "business_calendars", "default_timezone": "Asia/Ho_Chi_Minh"}
    },
    "approval_ttl_hours": null,
    "creator_cannot_self_approve_levels": ["CA2", "CA3"],
    "sensitive_industries": null
  },
  "sac": {
    "categories_source": "meta_client_context.sac_categories",
    "allowed_values": ["HOUSING", "EMPLOYMENT", "FINANCIAL_PRODUCTS_SERVICES", "ISSUES_ELECTIONS_POLITICS", "NONE"],
    "decision": "hard_rule_FR-10.22",
    "default_vn_only": "NONE",
    "opt_in_per_campaign": true,
    "unknown_advertiser_country": "block_for_human",
    "always_set_category_country": true,
    "restricted_countries": ["US", "CA", "AD", "AT", "BE", "BG", "GG", "JE", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "GF", "DE", "GR", "GP", "HU", "IS", "IE", "IM", "IT", "LV", "LI", "LT", "LU", "MT", "MQ", "YT", "MC", "NL", "NO", "PL", "PT", "RE", "RO", "MF", "SM", "SK", "SI", "ES", "SE", "CH", "GB", "VA"],
    "restricted_regions_extra": [{"name": "Azores", "parent": "PT"}, {"name": "Canary Islands", "parent": "ES"}, {"name": "Madeira", "parent": "PT"}, {"name": "UK sovereign bases in Cyprus (Akrotiri and Dhekelia)", "parent": null, "meta_location_key": "cần kiểm"}],
    "restricted_countries_source": "business.facebook.com/business/help/1198401317374558/ (đọc 14/12/2026); mã ISO do spec gán, cần kiểm khớp mã vị trí Meta",
    "restricted_countries_version": "2026-12-14",
    "us_advertiser_forces_housing": true,
    "basic_targeting_check_when_none": true,
    "content_level": "CA3",
    "ca3_scope": ["content", "creative", "organic_post", "new_campaign", "targeting_change", "creative_change"],
    "budget_changes_require_ca3": false,
    "allow_issues_elections_politics": false
  },
  "meta_login": {
    "instagram_primary": "unified_login",
    "page_login": "facebook_login_for_business",
    "instagram_login_on_same_app": false,
    "unified_permissions": ["instagram_basic", "instagram_content_publish", "instagram_manage_comments", "instagram_manage_messages", "instagram_manage_insights", "ads_management", "ads_read", "business_management"],
    "page_permissions": ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "pages_manage_engagement", "publish_video"],
    "publish_permission_name_check": "đối chiếu App Dashboard: instagram_content_publish hay instagram_content_publishing",
    "token_expiration": null
  },
  "ai_disclosure": {
    "auto_flag": true,
    "require_verified_before_publish": true,
    "real_estate_ai_label_text": "ảnh minh họa",
    "real_estate_ai_min_level": "CA2",
    "fb_feed_method": "edit_after_create_then_verify_or_manual",
    "account_label_warn_share": null
  },
  "publishing": {
    "enabled": false,
    "fb_mode": "meta_scheduled",
    "fb_push_ahead_hours": 24,
    "fb_meta_min_lead_minutes": 10,
    "fb_meta_max_days": 30,
    "fb_reels_max_days": 29,
    "fb_reels_daily_limit": 30,
    "ig_container_lead_minutes": 30,
    "ig_quota_source": "content_publishing_limit",
    "ig_quota_reserve": null,
    "scheduler_tick_seconds": 30,
    "max_late_minutes": null,
    "kill_sla_seconds": 60,
    "breaker_consecutive_failures": 3
  },
  "engagement": {
    "enabled": false,
    "auto_send_enabled": false,
    "auto_send_groups": ["a"],
    "auto_send_allowlist": [],
    "group_c_topics": ["complaint", "negative", "legal", "medical", "crisis", "children"],
    "group_b_topics": ["price", "policy", "product_comparison"],
    "classifier_min_confidence": null,
    "auto_reply_max_per_user_per_day": null,
    "auto_reply_max_per_account_per_hour": null,
    "auto_reply_max_same_template_per_post": null,
    "private_reply_human_only": true,
    "private_reply_window_days": 7,
    "private_reply_followup_hours": 24,
    "bot_disclosure_text": null,
    "bot_disclosure_mode": "every_auto_reply",
    "standard_window_hours": 24,
    "sensitive_to_human": true,
    "retention_days": null
  },
  "kpi": {
    "on_time_share": 0.95,
    "on_time_tolerance_seconds": 120
  },
  "llm": {
    "provider": "config:PTT_AI_LLM_PROVIDER",
    "model": "config:PTT_AI_LLM_MODEL",
    "budget_scope": "customer",
    "daily_cap_usd": null,
    "monthly_cap_usd": null,
    "tenant_daily_cap_usd": null,
    "tenant_monthly_cap_usd": null,
    "pii_in_prompt": false,
    "untrusted_input_tools": "read_only",
    "action_allowlist_enforced": true,
    "fallback": "template"
  }
}
```

Ghi chú: ngưỡng cảnh báo `spend_spike_pct_vs_median_7d = 50`, `zscore_threshold = 2.0`, `zscore_window_days = 14`, `cpl_high_pct = 15` lấy theo giá trị mặc định hiện có trong code RNOSAI (`anomaly.py`, `anomaly_stat.py`, `alerts.py`).

### Phụ lục B – Mẫu cảnh báo in-app và Zalo

Kênh chính là in-app (ops-web cho đội vận hành, portal cho khách) và Zalo (D3). Slack/email là kênh tuỳ chọn, dùng lại nội dung in-app. Thời gian hiển thị theo giờ Việt Nam (UTC+7), kèm giờ ad account nếu khác. Không có PII, không có token. Số liệu dưới đây là chỗ giữ chỗ. Zalo chỉ gửi văn bản ngắn và liên kết; mọi thao tác (duyệt, hoàn tác) làm trong in-app sau khi đăng nhập.

**B.1 Cảnh báo Critical – chi tiêu bất thường (in-app ops-web)**

```text
[CRITICAL] Chi tiêu bất thường – {Tên khách} / {Tên ad account}
Lúc: {HH:MM} {DD/MM} (UTC+7) | Giờ ad account: {HH:MM} ({múi giờ})
Chi tiêu hôm nay: {số} {tiền tệ} | Bình thường tới giờ này: {số} {tiền tệ} (+{x}%)
Trần ngày khách: {số} {tiền tệ} – đã dùng {y}%
Nguyên nhân khả dĩ: {ví dụ: ngân sách ad set "{tên}" vừa bị sửa tay lúc {HH:MM}; CPM tăng {z}%}
Agent đã làm (L3, PB-01): Tạm dừng ad set "{tên}" lúc {HH:MM}. [Hoàn tác – còn hiệu lực tới {HH:MM}]
Hoặc (L1): Đề xuất tạm dừng ad set "{tên}". [Xem và duyệt]
Dẫn chứng: {biểu đồ, số liệu trong trang}
Mã sự cố: {alert_id} | Gộp: {n} cảnh báo cùng loại trong {m} phút | [Đã nhận] [Giao cho...]
```

**B.2 Agent sắp thực hiện (L2, trong cửa sổ trì hoãn, in-app)**

```text
[Agent] Sẽ giảm ngân sách ad set "{tên}" {cũ} → {mới} {tiền tệ} (-{x}%, ≤ 10%) lúc {HH:MM} (UTC+7)
Lý do: CPL 3 ngày {số} so mục tiêu {số} (+{y}%), chi {số} {tiền tệ}, {n} lead
Rủi ro: R2 (trong ngưỡng tự áp dụng 10%) | Playbook: PB-04 | Theo dõi 24 giờ sau
[Huỷ] [Xem chi tiết]
```

**B.3 Cần duyệt (R3, in-app; Zalo chỉ nhắc kèm liên kết)**

```text
[Cần duyệt R3] Tăng ngân sách campaign "{tên}" {cũ} → {mới} {tiền tệ} (+{x}%)
Người tạo: {Agent/PB-04 | tên media buyer} | Hạn duyệt: {HH:MM DD/MM} (UTC+7)
Cần: Media buyer + Approver | Policy: PASS 10/10 kiểm tra
[Duyệt] [Từ chối] [Xem chi tiết]
```

Zalo nhắc tương ứng:

```text
[PTT Ads – Cần duyệt] {Tên khách}: tăng ngân sách campaign "{tên}" +{x}% (trên 10%, cần duyệt). Hạn {HH:MM DD/MM}. Duyệt: {liên kết ngắn}
```

**B.4 Zalo – cảnh báo Critical (văn bản ngắn, chỉ liên kết)**

```text
[PTT Ads – CRITICAL] {Tên khách}: chi tiêu hôm nay {số} {tiền tệ}, cao hơn bình thường {x}%.
Agent đã tạm dừng ad set "{tên}" lúc {HH:MM}. Xem/hoàn tác: {liên kết ngắn}
```

**B.5 Báo cáo ngày (in-app đầy đủ; Zalo bản tóm tắt)**

```text
Báo cáo ngày {DD/MM} – {Tên khách}
Chi tiêu: {số} {tiền tệ} ({±x}% so TB 7 ngày) | Lead: {n} (CRM {m}) | CPL: {số} | CPA: {số}
Lead đạt chất lượng (điểm ≥ 80): {q} | CPQL: {số hoặc "chưa đủ dữ liệu"} | Doanh thu deal: {số hoặc "chưa có"} | ROAS: {số}
Tốt nhất: ad set "{tên}" CPL {số} | Kém nhất: ad set "{tên}" CPL {số}
Cảnh báo mở: {k} | Agent đã làm: {j} thay đổi ({h} đã xác minh ổn) | Đề xuất chờ duyệt: {p}
Điểm sức khoẻ: {điểm}/100 ({xu hướng}) | Chi tiết: {liên kết}
```

Bản Zalo tóm tắt:

```text
[PTT Ads] {DD/MM} {Tên khách}: chi {số} {tiền tệ}, {n} lead, CPL {số}, CPQL {số}. Cảnh báo mở {k}, chờ duyệt {p}. Xem: {liên kết ngắn}
```

**B.6 Portal khách (in-app)**

```text
{Tên agency – white-label} | Cảnh báo: chi tiêu tài khoản "{tên}" hôm nay cao hơn bình thường {x}%.
Đội quảng cáo đã xử lý lúc {HH:MM}: {mô tả ngắn}. Xem chi tiết trong mục Hoạt động.
```

**B.7 Slack/email (tuỳ chọn):** dùng nội dung B.1–B.5, chỉ gửi khi tenant bật.

### Phụ lục C – Mẫu báo cáo audit

```text
BÁO CÁO AUDIT TÀI KHOẢN QUẢNG CÁO META
Khách: {Tên khách} | Ad account: {tên, ID rút gọn} | Loại: {Onboarding / Định kỳ tuần / Theo yêu cầu}
Thời điểm: {DD/MM/YYYY HH:MM} (UTC+7) | Dữ liệu: {khoảng ngày} | Phiên bản bộ luật: {v}

1. TÓM TẮT
   Điểm sức khoẻ: {điểm}/100 – {Tốt / Cần chú ý / Nguy cơ} ({±} so lần trước)
   Phát hiện: {a} Critical, {b} High, {c} Medium, {d} Low | Chi tiêu bị ảnh hưởng: {x}% tổng chi

2. ĐIỂM THEO NHÓM
   Đo lường {điểm} | Cấu trúc {điểm} | Audience {điểm} | Creative {điểm} | Ngân sách & phân phối {điểm} | Chính sách {điểm}

3. TOP 5 VIỆC ƯU TIÊN
   #  Mức       Luật    Vấn đề                                 Khắc phục                       Phụ trách     Tự sửa?
   1  Critical  AUD-01  Pixel không nhận sự kiện 3 ngày         Kiểm cài đặt pixel/CAPI         Kỹ thuật      Không
   2  Critical  AUD-19  Ad set "{tên}" chi {số}, 0 lead         Tạm dừng                        Media buyer   Có (PB-02)
   3  High      AUD-06  3 ad set trùng audience "{tên}"         Gộp hoặc loại trừ               Media buyer   Đề xuất
   4  High      AUD-16  Tần suất 7 ngày {số} ở campaign "{tên}"  Xoay creative, mở rộng audience Media buyer   Đề xuất
   5  High      AUD-04  {n} ad thiếu UTM chuẩn                  Thêm URL parameters             Media buyer   Đề xuất (R1)

4. CHI TIẾT PHÁT HIỆN (mỗi phát hiện)
   Mã luật | Nhóm | Mức | Đối tượng | Dẫn chứng (số liệu, khoảng ngày) | Tác động | Hướng khắc phục | Trạng thái (mới/còn/đã sửa/bỏ qua)

5. THAY ĐỔI SO VỚI LẦN TRƯỚC
   Đã sửa: {danh sách} | Mới: {danh sách} | Bỏ qua có lý do: {danh sách, hạn}

6. ĐỀ XUẤT VÀ VIỆC AGENT SẼ LÀM
   Đề xuất đã tạo: {liên kết} | Playbook được kích hoạt: {danh sách} | Việc cần khách/bên thứ ba: {danh sách}

Ghi chú: số liệu do hệ thống tính từ dữ liệu đồng bộ; lời bình (nếu có) do AI viết dựa trên số liệu này.
```

### Phụ lục D – Chuẩn lỗi

| Mã nội bộ | Ý nghĩa | Xử lý |
|---|---|---|
| `E_POLICY` | Vi phạm policy | Từ chối, trả luật và giải thích |
| `E_RATE_LIMIT` | Chạm giới hạn Meta (`80004`, mã `4` insights) | Backoff theo thời gian chặn, xếp lại hàng |
| `E_EDIT_TOO_SOON` | Sửa cùng đối tượng quá sớm (mã `613`, subcode `4841018`) | Chờ đủ 30 giây rồi thử lại |
| `E_AUTH` | Token hết hạn/thiếu quyền | Mở breaker ad account, báo Admin kết nối lại |
| `E_META_VALIDATION` | Meta từ chối tham số | Trả lỗi cho recommendation engine/người dùng sửa |
| `E_CONFLICT` | Đối tượng đã đổi so với tiền điều kiện | Không ghi, tạo lại diff, báo người tạo |
| `E_KILL_SWITCH` | Kill switch đang bật | CR → ON_HOLD |
| `E_BREAKER_OPEN` | Circuit breaker mở | CR → ON_HOLD |
| `E_STALE_DATA` | Dữ liệu không đủ tươi | Không tạo CR tự động, chỉ cảnh báo |
| `E_CURRENCY_MISMATCH` | Tiền tệ trần khác tiền tệ ad account | Từ chối, yêu cầu cấu hình lại |
| `E_QUOTA_EXHAUSTED` | Hết điểm quota trong cửa sổ | Xếp hàng theo ưu tiên |
| `E_LLM_BUDGET` | Hết trần chi phí LLM | Dùng mẫu câu, không chặn luật |

### Phụ lục E – Giới hạn Meta: đã kiểm và cần kiểm

**Đã kiểm (đọc ngày 14/12/2026, theo phân tích spec v1):**

- Access tier: "Limited access" (trước là Standard/Development) và "Full access" (trước là Advanced). Ngưỡng lên Full access: 500 lệnh gọi Marketing API trong 15 ngày. Nguồn: Marketing API Rate Limiting (developers.facebook.com/documentation/ads-commerce/marketing-api/overview/rate-limiting.md).
- Rate limit theo ad account (cùng nguồn): đọc ≈1 điểm, ghi ≈3 điểm; Limited tối đa 60 điểm, chặn 300 giây; Full tối đa 9.000 điểm, chặn 60 giây; chu kỳ giảm điểm 300 giây. Quota BUC `ads_management` mỗi giờ mỗi ad account: 100.000 (Full) hoặc 300 (Limited) + 40 × số ad đang chạy. Ghi: 100 request/giây/ad account/app. Sửa cùng đối tượng: 1 lần/30 giây (mã 613, subcode 4841018). Insights có giới hạn cấp app (mã 4, subcode 1504022/1504039).
- System user token: có loại không hết hạn và loại hết hạn sau 60 ngày; chỉ app có quyền Ads Management mức standard trở lên mới cài được cho system user. Nguồn: System user tokens (developers.facebook.com/docs/marketing-api/system-users/install-apps-and-generate-tokens/).
- Ads MCP: mở cho mọi developer có app Meta từ 16/07/2026 (cập nhật 22/09/2026); agency quản lý dữ liệu cho doanh nghiệp khác phải gửi App Review xin Advanced Access cho `ads_mcp_management`; có OAuth (Facebook Login for Business) hoặc token tự quản; có "agent controls/rules" cấu hình hàng loạt qua Marketing API. Nguồn: blog Meta (developers.facebook.com/blog/post/2026/07/16/meta-ads-mcp-server/).

**Đã kiểm thêm ở v2.2 (đọc ngày 14/12/2026, tài liệu chính thức của Meta):**

- Learning phase: ad set thoát learning khi phân phối ổn định, "thường sau khoảng 50 kết quả trong tuần sau lần sửa lớn cuối". Nguồn: Meta Business Help Center, "About the learning phase" (facebook.com/business/help/112167992830700).
- Learning limited: ad set "khó nhận khoảng 50 sự kiện tối ưu trong tuần sau lần sửa lớn cuối"; nguyên nhân Meta nêu: audience nhỏ, ngân sách thấp, bid/cost control thấp, chồng lấn đấu giá cao, sự kiện tối ưu hiếm, quá nhiều ad cùng lúc; cách xử lý gồm gom ad set và campaign. Nguồn: "About learning limited" (facebook.com/business/help/269269737396981).
- Thay đổi lớn (significant edit): mọi thay đổi targeting, creative, sự kiện tối ưu; thêm ad mới; tạm dừng ad set ≥ 7 ngày; đổi bid strategy. Thay đổi có thể là lớn hay không tuỳ độ lớn: ngân sách, spending limit, bid/cost/ROAS goal; **Meta không nêu ngưỡng %**, chỉ ví dụ 100 → 101 USD khó làm học lại, 100 → 1.000 USD có thể làm học lại. Nguồn: "About significant edits and the learning phase" (facebook.com/business/help/316478108955072).
- Trường API `learning_stage_info` của ad set: `status` (LEARNING, SUCCESS, FAIL), `conversions`, `last_sig_edit_ts`, `attribution_windows`; chỉ trả cho ad set đang chạy, không có cho Dynamic Creative, không phải ad account nào cũng có. Nguồn: Graph API Reference v27.0, Ad Campaign Learning Stage Info (developers.facebook.com/docs/marketing-api/reference/ad-campaign-learning-stage-info/).
- Trường ad account: `account_status` (1 ACTIVE, 2 DISABLED, 3 UNSETTLED, 7 PENDING_RISK_REVIEW, 8 PENDING_SETTLEMENT, 9 IN_GRACE_PERIOD, 100 PENDING_CLOSURE, 101 CLOSED, 201 ANY_ACTIVE, 202 ANY_CLOSED), `disable_reason` (0 NONE, 1 ADS_INTEGRITY_POLICY, 3 RISK_PAYMENT, 15 COMPROMISED_AD_ACCOUNT...), `spend_cap`, `amount_spent`, `balance`, `age`, `currency`, `timezone_name`, `is_prepay_account`, `funding_source_details`. Nguồn: Marketing API Reference, Ad Account (developers.facebook.com/docs/marketing-api/reference/ad-account/).
- Trường ad: `effective_status` có `DISAPPROVED`, `WITH_ISSUES`, `PENDING_REVIEW`...; có `ad_review_feedback`, `issues_info`. Nguồn: Marketing API Reference, Ad (developers.facebook.com/docs/marketing-api/reference/adgroup/).
- Campaign: `special_ad_categories` là tham số bắt buộc (mảng) khi tạo campaign; nhóm nhà ở, việc làm, tín dụng bị hạn chế targeting. Nguồn: Marketing API Reference, Ad Campaign (developers.facebook.com/docs/marketing-api/reference/ad-campaign-group/).
- Mỗi ad được duyệt theo Advertising Standards; Meta có thể hạn chế tài khoản kinh doanh và tài sản khi vi phạm. Nguồn: Meta Transparency Center, Advertising Standards (transparency.meta.com/policies/ad-standards/) (theo checklist của anh; nội dung chi tiết từng ngành: cần kiểm).

**Đã kiểm thêm ở v2.3 (đọc ngày 14/12/2026, tài liệu chính thức của Meta):**

- Dataset Quality API (tên cũ Integration Quality API): `GET https://graph.facebook.com/<phiên bản>/dataset_quality`, tham số `dataset_id` (Pixel ID, bắt buộc), `access_token`, `agent_name` (tuỳ chọn); trường theo sự kiện web: `event_match_quality` (`composite_score`, `match_key_feedback` với `identifier` và `coverage.percentage`), `event_coverage` (trung bình 7 ngày % sự kiện Pixel được CAPI phủ và có chung khoá chống trùng; ví dụ có `goal_percentage` 75), `dedupe_key_feedback`, `data_freshness`, ACR (`event_potential_aly_acr_increase`, `acr`); thêm từ 4/2026: event spend, event ad sets; từ 9/2026: value diagnostics, event delay. EMQ thang 0–10, tính theo thời gian thực; **EMQ hiện chỉ có cho sự kiện web** (offline, app, conversion leads, tích hợp alpha/beta: liên hệ đại diện Meta). Quyền: user "Use events dataset"; app `ads_read` + (`ads_management` hoặc `business_management`); Advanced Access cần App Review. Nguồn: Marketing API, Conversions API, Dataset Quality API (developers.facebook.com/docs/marketing-api/conversions-api/integration-quality-api/). Trang "Verifying your setup" của Events Manager ghi thang EMQ 1–10 (khác cách ghi 0–10 của API; dùng giá trị API trả về).
- Tham số khách hàng của Conversions API: em, ph, fn, ln, ge, db, ct, st, zp, country bắt buộc băm SHA-256; external_id khuyến nghị băm; `client_ip_address`, `client_user_agent`, `fbc`, `fbp` không băm. Email: bỏ khoảng trắng, chữ thường. Điện thoại: chỉ chữ số, có mã quốc gia, bỏ số 0 đầu. `fbc` dạng `fb.subdomainIndex.creationTime.fbclid`; Meta khuyên gửi `fbc` ở mọi sự kiện. Nguồn: Conversions API, Parameters và Customer Information Parameters; fbp và fbc (developers.facebook.com/docs/marketing-api/conversions-api/parameters/).
- Chống trùng Pixel và CAPI: `eventID` (Pixel) = `event_id` (CAPI) và `event` = `event_name`, trong 48 giờ; cách khác dùng `fbp` và/hoặc `external_id`. Nguồn: Deduplicate Pixel and Server Events (developers.facebook.com/documentation/ads-commerce/conversions-api/deduplicate-pixel-and-server-events).
- Conversion Lift, thực hành tốt: chạy đủ 1–2 chu kỳ chuyển đổi hoặc 2–4 tuần; ngân sách đủ thoát learning; không sửa campaign khi test chạy (thêm creative, đổi ngân sách, đổi targeting); dùng audience không dùng ở campaign Meta khác; không tốn thêm phí nhưng có yêu cầu ngân sách. Nguồn: Meta for Government & Nonprofits, "Best practices for Conversion Lift" (facebook.com/government-nonprofits/blog/best-practices-for-conversion-lift). Trang Help Center về Conversion Lift (facebook.com/business/help/1598740610886911) không tải được khi kiểm.
- Incremental Attribution: mô hình phân bổ trong Ads Manager, mở toàn cầu quý 2/2025; mục tiêu Sales/Engagement/Leads, vị trí chuyển đổi Website (hoặc Website và app); không có báo cáo trước 01/04/2025. Nguồn: Meta Business Help Center (facebook.com/business/help/644554008179419, /1271619100603114); business.meta.com/news/optimize-conversions-for-business-values/ (04/06/2025).
- Tối ưu theo lợi nhuận: gửi `net_revenue` trong `custom_data` sự kiện Purchase (CAPI/Pixel) hoặc `estimated_margin` trong catalog; chỉ chuyển đổi website; mục tiêu "Maximize value of conversions". Bài 06/2025 ghi "now testing". Nguồn: Value optimization for profit (developers.facebook.com/documentation/ads-commerce/conversions-api/guides/value-optimization-for-profit/overview).

**Đã kiểm thêm ở v2.4 (đọc ngày 14/12/2026, tài liệu chính thức của Meta):**

- Pages API, Posts (cập nhật 17/04/2026): `POST /{page_id}/feed` với `message`, `link`, `published` (mặc định true), `scheduled_publish_time` khi `published=false` (UNIX, ISO 8601 hoặc chuỗi strtotime); "ngày đăng phải từ 10 phút đến 30 ngày tính từ lúc gọi API"; nên đọc lại `scheduled_publish_time`. Quyền: `pages_manage_engagement`, `pages_manage_posts`, `pages_read_engagement`, `pages_read_user_engagement`, `publish_video` khi đăng video; task CREATE_CONTENT, MANAGE, MODERATE. Ảnh: `POST /{page_id}/photos`. Sửa: `POST /{page_post_id}` (chỉ bài do app tạo). Xoá: `DELETE /{page_post_id}`. Nguồn: developers.facebook.com/documentation/pages-api/posts/.
- Pages API, Overview (cập nhật 07/05/2026): cần Page access token; `pages_manage_posts` để đăng và hẹn giờ; `pages_manage_engagement` để quản lý comment; `pages_messaging` để nhắn tin; phần lớn quyền quản lý Page cần App Review. Nguồn: developers.facebook.com/documentation/pages-api/.
- Reels Publishing API (cập nhật 30/07/2026): `/{page_id}/video_reels`, `video_state` DRAFT/SCHEDULED/PUBLISHED; hẹn giờ > 10 phút và trong 29 ngày; `is_ai_generated` khi publish; 30 Reels qua API mỗi 24 giờ; video 9:16, tối thiểu 540×960, 3–90 giây; quyền `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`. Nguồn: developers.facebook.com/documentation/video-api/guides/reels-publishing.
- Graph API v27.0 (04/11/2026): `POST /{post-id}` và `POST /{page-post-id}` nhận `is_ai_generated` khi **sửa** bài (true thêm, false bỏ, bỏ trống giữ nguyên); phiên bản cũ không đổi. Nguồn: developers.facebook.com/blog/post/2026/11/04/introducing-graph-api-v27-and-marketing-api-v27/ (theo bản trích từ tìm kiếm).
- Groups API: ngừng ở v19.0, gỡ khỏi mọi phiên bản sau 90 ngày (22/04/2024), gồm `publish_to_groups`. Nguồn: developers.facebook.com/blog/post/2024/01/23/introducing-facebook-graph-and-marketing-api-v19/.
- Instagram Content Publishing (cập nhật 20/10/2026): tài khoản chuyên nghiệp; container → `media_publish`; media phải ở máy chủ công khai; chỉ JPEG; có thể cần PPA; quyền theo kiểu đăng nhập (Facebook Login for Business: `instagram_basic`, `instagram_content_publish`, `pages_read_engagement`; Business Login for Instagram: `instagram_business_basic`, `instagram_business_content_publish`); "100 bài qua API mỗi 24 giờ" ở mục Rate Limit và "50 bài mỗi 24 giờ" ở mục carousel; container hết hạn sau 24 giờ; `is_ai_generated` khi tạo container (carousel chỉ ở container cha). Nguồn: developers.facebook.com/documentation/instagram-platform/content-publishing/.
- IG `content_publishing_limit` (cập nhật 23/07/2024): `quota_usage`, `config{quota_total (hiện 50), quota_duration (86400)}`, tham số `since` không quá 24 giờ. Nguồn: developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit.
- IG User Media (cập nhật 28/09/2026): ảnh JPEG ≤ 8 MB, tỷ lệ 4:5 đến 1.91:1; Reels khuyến nghị 9:16, 3 giây–15 phút, ≤ 300 MB; `is_ai_generated` không dùng cho carousel con. Nguồn: developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media.
- Transparency Center, "Transparency for AI-Generated Media" (cập nhật 02/12/2026): nhãn "AI content"; đọc metadata C2PA và IPTC; bắt buộc khai báo nội dung organic có ảnh/video chân thực hoặc âm thanh giống thật do AI tạo/chỉnh đáng kể; không cần với hoạt hình, tranh, chỉnh nhỏ; thiếu khai báo bị phát hiện → không được đề xuất; tài khoản thường xuyên có người AI phải gắn nhãn tài khoản. Nguồn: transparency.meta.com/enforcement/taking-action/transparency-for-ai-generated-media.
- Messenger Send API và IG Messaging overview (cập nhật 28/09/2026): cửa sổ chuẩn 24 giờ, tới 7 ngày sau tin đầu từ quảng cáo Click-to-Messenger/Click-to-Direct; ngoài cửa sổ cần message tag phù hợp; từ 27/04/2026 một số tag (CONFIRMED_EVENT_UPDATE, ACCOUNT_UPDATE, POST_PURCHASE_UPDATE) trả lỗi; IG có tag Human Agent. IG Comment moderation (cập nhật 08/12/2026): `instagram_manage_comments` hoặc `instagram_business_manage_comments`; trả lời riêng cần `instagram_manage_messages`. Nguồn: developers.facebook.com/documentation/business-messaging/messenger-platform/send-messages; .../instagram-messaging/overview; developers.facebook.com/documentation/instagram-platform/comment-moderation.

**Đã kiểm thêm ở v2.5 (đọc ngày 14/12/2026, tài liệu chính thức của Meta):**

- Instagram API with Unified Login (trang tổng quan): khách đăng nhập bằng Instagram hoặc Facebook, không cần Facebook Page; là thiết lập khuyến nghị cho tích hợp mới, tính năng mới chỉ ra cho thiết lập này; một token cho tài sản khách chia sẻ: nhắn tin, đăng bài, kiểm duyệt comment, quản lý ads (Marketing API) và Conversions API; bảng so sánh: business portfolio **bắt buộc**, token Business Integration System User, host `graph.facebook.com`. Nguồn: developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/.
- Permissions của Unified Login: dùng quyền Facebook Login for Business `instagram_*` (cùng họ với Instagram API with Facebook Login) cộng quyền Facebook Login for Business khác; danh sách thường dùng: `ads_management`, `ads_read`, `business_management`, `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments`, `instagram_manage_events`, `instagram_manage_insights`, `instagram_manage_messages`, `instagram_shopping_tag_products`; cấu hình mặc định gồm `instagram_basic`, `instagram_manage_messages`, `instagram_manage_comments`, `instagram_content_publish`, `ads_management`, `ads_read`; bảng chuyển `instagram_business_*` → `instagram_*`; lưu cấu hình được Standard Access; khách không có vai trò trên app cần **Advanced Access từng quyền qua App Review và app ở Live mode**; đã có Advanced Access từ Facebook Login thì không phải xin lại. Nguồn: .../instagram-api-with-unified-login/permissions/.
- Get started / Authentication / Business onboarding / Eligibility của Unified Login: app phải dùng Facebook Login for Business và thuộc business portfolio, use case "Manage messaging & content on Instagram"; cấu hình có `config_id` (không phải bí mật); `prompt=login` để luôn hiện hai lựa chọn đăng nhập; đổi `code` lấy token ở máy chủ; token "System-user access token (SUAT)" thuộc business portfolio của khách, vẫn chạy khi người đăng nhập rời doanh nghiệp, **hạn tuỳ cấu hình**, làm mới qua Business Integration System User Access Token Management API (cần `business_management`); `/me` trả system user, lấy IG id qua `/me/assigned_instagram_accounts`, ad account qua `/me/adaccounts`; khách bỏ qua được ad account; mỗi business portfolio một token; test user không được hỗ trợ; không ghi token/secret vào log hay yêu cầu hỗ trợ.
- Migration guide (Instagram Login → Unified Login): cấu hình Facebook Login for Business có nhãn **"Instagram Login Compatible"** khi dùng token Business Integration System User và **chỉ xin tài khoản IG, hoặc IG + ad account** → Page cần cấu hình riêng. Nguồn: .../instagram-api-with-instagram-login/migration-guide.
- App Review cho Instagram API: "app chỉ dùng được Facebook Login hoặc Instagram Login, không cả hai"; danh sách quyền theo kiểu đăng nhập (Facebook Login: `instagram_content_publishing`...; Instagram Login: `instagram_business_content_publishing`...); app chuyển từ Facebook Login sang Instagram Login có thể tự được Advanced Access; hồ sơ: screencast từng quyền, hướng dẫn đăng nhập cho người duyệt, icon 1024×1024, Privacy Policy URL, danh mục, email, ít nhất 1 lệnh gọi thành công cho một số quyền. Business Verification không được nhắc ở trang này. Nguồn: .../instagram-platform/app-review/.
- Facebook Login for Business (trích từ tìm kiếm trang chính thức): app phải là loại business; quyền hỗ trợ cả `pages_manage_posts`, `pages_manage_engagement`, `pages_messaging`, `instagram_content_publish`... cho token User và Business Integration System User; phục vụ doanh nghiệp không sở hữu cần Advanced Access qua App Review và Ongoing Review. Nguồn: developers.facebook.com/docs/facebook-login/facebook-login-for-business/.
- Private Replies: 1 tin cho người comment, trong 7 ngày từ lúc comment (IG Live: chỉ trong lúc phát); tin tiếp chỉ khi người nhận phản hồi, trong 24 giờ sau phản hồi; `POST /{ig_id}/messages` với `recipient.comment_id`; Unified Login cần `instagram_basic`, `instagram_manage_comments` và `instagram_manage_messages`; webhook `comments`, `live_comments`; tin vào Inbox nếu người đó theo dõi, nếu không vào Request. Nguồn: .../instagram-platform/private-replies.
- IG Comment Replies: `POST /{ig-comment-id}/replies?message=`; chỉ trả lời comment cấp 1; không trả lời comment đã ẩn; không trả lời comment trên video live (dùng private reply). Trang liệt kê quyền theo Facebook Login. Nguồn: .../instagram-graph-api/reference/ig-comment/replies.
- Special Ad Categories (Marketing API): danh mục `HOUSING`, `EMPLOYMENT`, `FINANCIAL_PRODUCTS_SERVICES` (thay `CREDIT` từ 14/01/2025), `ISSUES_ELECTIONS_POLITICS`, `NONE`; mọi campaign tạo/sửa qua API phải xác định danh mục; có SAC thì đặt `special_ad_category_country`; hạn chế targeting HEC cho doanh nghiệp ở Mỹ hoặc nhắm Mỹ/Canada/châu Âu: tuổi 18–65+ (ngoại lệ tín dụng ở châu Âu), mọi giới tính, bán kính ≥ 15 dặm/25 km (Mỹ, Canada) hoặc 15 km (châu Âu), không loại trừ vị trí, không loại trừ chi tiết, không lookalike/saved audience, không bid multiplier; **doanh nghiệp ngoài Mỹ nhắm ngoài các vùng này vẫn phải gửi trường nhưng được opt-in hoặc opt-out (`NONE`)**; chính trị cần uỷ quyền ở quốc gia, `authorization_category` ở creative, không trộn trong campaign, không chạy ở EU từ 06/10/2025; khai sai có nguy cơ bị tạm dừng; vi phạm hạn chế HEC trả lỗi cứng; `tune_for_category`, `is_eligible_for_sac_campaigns`; lỗi 2859024 cần admin chấp nhận chính sách không phân biệt đối xử. Nguồn: developers.facebook.com/documentation/ads-commerce/marketing-api/audiences/special-ad-category/.

**Đã kiểm thêm ở v2.6 (đọc ngày 14/12/2026):**

- Meta Business Help Center, "About ads for housing": phải chọn Special Ad Category khi là nhà quảng cáo ở Mỹ, hoặc đối tượng ở Mỹ, Canada hoặc "certain parts of Europe"; thuộc diện mà không chọn thì ad có thể bị từ chối; danh sách 49 mục châu Âu (mục 0.9); định nghĩa ad for housing (bán, cho thuê, nhà tạm; bảo hiểm nhà, bảo hiểm thuê nhà, bảo hiểm thế chấp; vay thế chấp; định giá, home equity; môi giới, tìm nhà; dịch vụ tổng hợp; không gồm khách sạn, resort, retreat, mẹo mua nhà, giáo dục về luật nhà ở công bằng); thuộc chính sách Discriminatory Practices; chọn SAC không làm chậm duyệt ad. Nguồn: business.facebook.com/business/help/1198401317374558/.

**Cần kiểm (chưa xác minh):**

- URL chính xác `mcp.facebook.com/ads` và trang "Get started" của Ads MCP.
- Webhook của Marketing API cho thay đổi ad account/ad review/ngân sách (hay chỉ polling).
- Lịch ngừng hỗ trợ các phiên bản Graph API; phiên bản mục tiêu khi nâng khỏi `v19.0`.
- Yêu cầu Conversions API và băm dữ liệu cá nhân; tham số click của Meta và quy định dùng.
- Độ trễ dữ liệu insights phía Meta.
- Tên trường múi giờ/tiền tệ ad account, trạng thái learning, trạng thái duyệt ad và lý do từ chối; đơn vị trường ngân sách với VND/USD.
- Header báo mức dùng quota.
- API split test (A/B), công cụ audience overlap, nhật ký hoạt động ad account.
- Điều khoản custom audience từ danh sách khách hàng; danh mục quảng cáo đặc biệt theo ngành.
- Hồ sơ App Review cho `ads_read`, `ads_management`, Facebook Login for Business (bắt buộc trước mở bán, D1).
- Luồng Facebook Login for Business cấp quyền và tạo system user token cho tenant (cấu hình, loại token trả về).
- (v2.2) API đọc Account Quality của business/ad account; điểm phản hồi Page (Page feedback score); trạng thái xác minh business; trạng thái 2FA của admin: **cần kiểm chứng trên Graph API**.
- (v2.2) Điều kiện để campaign dùng Advantage+ (audience, placement, campaign budget) qua API.
- (v2.2) Danh sách ngành bị hạn chế và yêu cầu riêng theo Advertising Standards áp dụng cho Việt Nam.
- (v2.2) Ngưỡng % ngân sách làm học lại: Meta không công bố; con số 20% chỉ có ở nguồn bên thứ ba.
- (v2.3) Tạo/đọc Conversion Lift qua Marketing API; ngân sách tối thiểu và thời lượng tối thiểu chính xác của Conversion Lift.
- (v2.3) Đọc kết quả Incremental Attribution qua Marketing API; áp dụng cho Lead Ads/conversion leads.
- (v2.3) Profit ROAS: còn beta hay đã mở; có cho ad account Việt Nam; điều kiện số giá trị lợi nhuận và số chuyển đổi tối thiểu (con số chỉ thấy ở nguồn bên thứ ba).
- (v2.3) Tạm dừng một ad trong ad set có tính là thay đổi lớn làm học lại không.
- (v2.3) Mức EMQ "tốt" để đặt ngưỡng: Meta không công bố mức chuẩn trong tài liệu đã đọc; chất lượng khớp cho conversion leads/sự kiện CRM.
- (v2.3) Giới hạn gọi và phiên bản tối thiểu của Dataset Quality API; external_id gửi dạng chuỗi hay mảng.
- (v2.4) Nhãn "AI info" tự gắn cho ad tạo/chỉnh bằng AI (Meta Business Help Center 1010479435004531): trang không tải trực tiếp được, chỉ có bản trích.
- (v2.4) Sửa `is_ai_generated` trên bài FB đang hẹn giờ (chưa đăng) có được không; `/{page_id}/photos` có nhận `is_ai_generated` không; tham số `is_self_disclosed_as_ai_generated` trong tham chiếu Page Post nghĩa là gì.
- (v2.4) Trang Facebook Help Center về nhãn AI (theo nguồn bên thứ ba) ghi không bắt buộc khai báo ảnh, khác Transparency Center; spec theo Transparency Center.
- (v2.4) Cách huỷ Reels FB đã hẹn giờ; xoá media IG qua API; đọc trạng thái PPA qua API.
- (v2.4) Tên metric insights bài/Page/IG theo phiên bản Graph API hiện hành.
- (v2.4) Trường tạo ad từ bài có sẵn (boost) qua Marketing API.
- (v2.4) Điều kiện quyền/feature Human Agent và App Review cho nhắn tin/comment.
- (v2.4) Tên giá trị IPTC cho media do AI tạo và Meta có đọc metadata do RNOSAI ghi không; ComfyUI có nhúng C2PA không.
- (v2.5) Business Verification có bắt buộc cho Advanced Access của các quyền Unified Login/Page không (nguồn bên thứ ba nói có).
- (v2.5) Tên quyền đăng bài IG chính xác trong App Dashboard (`instagram_content_publish` hay `instagram_content_publishing`).
- (v2.5) Khách đăng nhập bằng Instagram qua Unified Login có kết nối thêm Page trong luồng thứ hai mà không cần tài khoản Facebook không.
- (v2.5) Quyền thực tế cho `POST /{ig-comment-id}/replies` khi dùng token Unified Login; endpoint và quyền trả lời comment, private reply trên FB Page.
- (v2.5, cập nhật v2.6) Định nghĩa Housing đã kiểm (Phụ lục E v2.6); còn cần kiểm định nghĩa Employment và Financial theo Help Center; Meta có tự phát hiện và áp hạn chế cho campaign BĐS nhắm Việt Nam khai `NONE` không.
- (v2.6) Trường API cho quốc gia nhà quảng cáo (ad account/business); mã vị trí Meta cho các vùng lãnh thổ trong danh sách châu Âu (Azores, Canary Islands, Madeira, Akrotiri và Dhekelia); danh sách quốc gia cho EMPLOYMENT và FINANCIAL_PRODUCTS_SERVICES có giống HOUSING không.
- (v2.6) Chi tiết targeting bị cấm theo Discriminatory Practices khi khai `NONE` (nguồn bên thứ ba).
- (v2.5) Quy định phải báo khách đang nói chuyện với bot ở Việt Nam và các nước khách nhắm tới (luật sư).
- Zalo OA API/ZNS: điều kiện, chi phí, duyệt mẫu tin, giới hạn gửi; một OA chung hay OA riêng theo tenant.
- Quy định bảo vệ dữ liệu cá nhân của Việt Nam áp dụng cho dữ liệu lead (cần luật sư).

### Phụ lục F – Tài liệu tham khảo (bên thứ ba)

Các nguồn dưới đây do anh gửi kèm checklist ngày 14/12/2026. **Đây là nguồn bên thứ ba, chưa kiểm chứng**, chỉ dùng để gợi ý yêu cầu. Mọi con số lấy từ đây là "MĐ theo nguồn tham khảo, cần duyệt", không phải quy định của Meta. Số liệu đã kiểm bằng tài liệu chính thức của Meta ghi ở Phụ lục E.

| # | Nguồn | Ý dùng trong spec | Ghi chú kiểm chứng |
|---|---|---|---|
| 1 | https://careersninza.com/blog/meta-ads-learning-phase-explained | 50 sự kiện/tuần; gom thay đổi 1–2 lần/tuần; scale 15–25% mỗi vài ngày | 50 sự kiện: khớp tài liệu Meta. Gom đợt, 15–25%: không thấy trong tài liệu Meta; spec dùng tham số, trần 10% (D2) |
| 2 | https://www.adstellar.ai/blog/meta-ads-learning-phase-taking-too-long | Reset khi ngân sách đổi quá 20%, đổi targeting/creative; gom ad set (2 × 3 tốt hơn 5 × 1) | Targeting/creative: khớp tài liệu Meta. 20%: Meta không nêu %. Ví dụ 2 × 3: minh hoạ, không phải luật |
| 3 | https://marpany.com/en/blog/meta-ads-learning-limited | Thêm creative theo lô vì ad mới làm ad set học lại | "Thêm ad mới là thay đổi lớn": khớp tài liệu Meta |
| 4 | https://www.anstrex.com/blog/guardrails-before-growth-a-practical-framework-for-letting-ai-agents-touch-your-ad-spend | Nghi ngờ đề xuất chi thêm, đối chiếu mô hình độc lập | Ý thực hành, không có số |
| 5 | https://transparency.meta.com/policies/ad-standards/ | Advertising Standards; hạn chế business; (checklist ghi) mỗi khách một ad account | Trang chính thức của Meta; ý "mỗi khách một ad account" chưa đối chiếu được trên trang này |
| 6 | https://www.adworld.com.tr/en/knowledge-base/what-are-meta-ad-rejections-and-account-restrictions | Lỗi thường gặp (hứa hẹn, "đảm bảo", ngành hạn chế, landing page không khớp); không gửi lại liên tục | Chưa kiểm chứng |
| 7 | https://admanage.ai/meta-ad-account-restricted | Nguyên nhân hạn chế (xác minh danh tính, 2FA, ad bị từ chối, thanh toán); 2 admin có 2FA, thẻ dự phòng | Chưa kiểm chứng |
| 8 | https://hawky.ai/blog/facebook-ad-account-restricted | Tài khoản mới không tăng chi đột ngột | Chưa kiểm chứng; spec dùng warm-up do tenant đặt, không có số mặc định |
| 9 | https://nagent.ai/resources/blog/before-an-ai-agent-touches-your-ad-budget-a-checklist | 5 nguyên tắc spend guardrails | Ý thực hành, đã có trong spec (4.9.4a) |
| 10 | https://marketmai.com/blog/ai-ad-agent-spend-guardrails-mcp-2026/ | Duyệt campaign mới trên mức ngân sách; không tăng quá 15%; CPL vượt 2 lần liên tiếp thì dừng; danh sách bảo vệ; rollback | 15% không áp dụng (D2 = 10%); "2 lần" dùng làm MĐ cho PB-13 dạng đề xuất |
| 11 | https://adsroid.com/set-spend-limits-guardrails-ai-ads-agent/ | Ba chế độ chỉ đọc/copilot/tự động; bắt đầu chế độ thấp | Khớp L0–L3 (4.7.1) |
| 12 | https://synterai.com/blog/meta-ads-ai-agent-guide | Ý tưởng module nâng cao: EMQ/CAPI ~75%, incrementality, bandit, đa vai trò, Trust Score (theo danh sách A1–A12 của anh) | Bên thứ ba. 75% khớp ví dụ của Meta (Phụ lục E); các con số khác không dùng |
| 13 | https://madgicx.com/guides/ai-for-meta-ads | Ý tưởng AI cho Meta Ads: creative, phân bổ, báo cáo (theo danh sách của anh) | Bên thứ ba, nhà bán công cụ; không dùng số liệu |
| 14 | Wittelsbach (nguồn anh nêu nhưng chưa có link) | Một số ý trong A1–A12 | Chưa đọc được; cần anh gửi link |
| 15 | iCustomer (nguồn anh nêu nhưng chưa có link) | Một số ý trong A1–A12 | Chưa đọc được; cần anh gửi link |
| 16 | https://posteverywhere.ai/blog/post-to-facebook-api | Đăng vào Group qua API không còn hỗ trợ | Bên thứ ba; khớp blog Meta v19.0 (Phụ lục E) |
| 17 | https://socialhelper.app/blog/instagram-api | IG chỉ Business/Creator, hai bước, quyền theo kiểu đăng nhập, hai giới hạn 100 và 50 | Bên thứ ba; khớp tài liệu Meta (Phụ lục E) |
| 18 | Tài liệu Content Agent anh gửi ngày 14/12/2026 (C1–C8, có ghi "meta+3") | Ý gốc của M17, M18; ngưỡng CA1–CA3 và KPI đúng giờ là giá trị anh đề xuất | Các ý về chính sách và API đã kiểm lại với tài liệu Meta ở Phụ lục E |
| 19 | https://ugcapi.dev/guides/instagram-api-guide/ | Cần Business Verification và screencast cho App Review | Bên thứ ba; screencast khớp trang App Review của Meta; Business Verification cần kiểm |
| 20 | https://www.data-axle.com/resources/blog/meta-special-ad-categories-rules/ | Định nghĩa Employment (tuyển dụng, thực tập, chứng chỉ nghề), Housing | Bên thứ ba; danh mục và hạn chế targeting khớp trang Marketing API; định nghĩa chi tiết cần kiểm |
| 21 | https://flowgent.ai/blog/instagram-messaging-api | Nói rõ khi khách đang nói chuyện với bot | Bên thứ ba; yêu cầu pháp lý cần luật sư kiểm |
| 22 | Quyết định anh chốt ngày 14/12/2026 (4 câu phần content) | Unified Login, tự duyệt CA1, 3 nhóm comment, SAC vào CA3 | Đã đối chiếu tài liệu Meta; chỗ khác ghi ở 0.8 |
| 23 | https://theautomate.ai/blog/meta-ads-special-ad-category/ | Ngoài Mỹ/Canada/châu Âu được chọn NONE; cái giá của HOUSING; luật chống phân biệt đối xử vẫn áp khi NONE | Bên thứ ba; phần NONE và hạn chế khớp tài liệu Marketing API; phần chống phân biệt đối xử khi NONE cần kiểm chi tiết |
| 24 | https://wevion.ai/en/blog/meta-special-ad-categories/ | Country mặc định theo quốc gia thuế nếu không đặt | Bên thứ ba; khớp tài liệu Marketing API |
| 25 | Quyết định anh chốt ngày 14/12/2026 (câu 57, 47/58) | Quy tắc cứng khai SAC; CA3 hai bước, SLA giờ làm việc | Danh sách nước đã kiểm trên Help Center; chỗ khác ghi ở 0.9 |

---

*Hết tài liệu. SRS/PRD v2.6 – Meta Ads AI Agent – CÔNG TY TNHH GIẢI PHÁP QUẢNG CÁO PTT. Bản nháp chờ anh Trương Quốc Tuấn duyệt.*
