# Quyết định đã chốt cho báo cáo SEO tháng

Nguồn: prompt GĐ0+GĐ1 theo kế hoạch v2.2. File kế hoạch đầy đủ không nằm trong repo. Q1, Q6 và Q7 được ghi theo mô tả trong prompt: backlink, Trends, độ sâu thứ hạng. Ba quyết định đó thuộc GĐ2.

| # | Quyết định | Phạm vi |
|---|---|---|
| Q1 | Backlink thuộc GĐ2. GĐ0/GĐ1 không làm. | GĐ2 |
| Q2 | PDF 16:9 như mẫu trước. PPTX làm sau, ngoài phạm vi prompt này. | GĐ0–GĐ1 |
| Q3 | Báo cáo hằng tháng, tự tạo bản nháp trong 3 ngày làm việc đầu của tháng sau, giờ Việt Nam (UTC+7), và cho chạy tay. Lịch này thuộc GĐ4. GĐ1 không làm lịch, chỉ không cản trở. | GĐ4 |
| Q4 | CEO/MKL duyệt báo cáo gửi khách. | GĐ0–GĐ1 |
| Q5 | Kỳ báo cáo là tháng dương lịch. Kỳ tuỳ chỉnh chỉ cho khách thử nghiệm. | GĐ0–GĐ1 |
| Q6 | Google Trends thuộc GĐ2. GĐ0/GĐ1 không làm. | GĐ2 |
| Q7 | Độ sâu thứ hạng thuộc GĐ2. GĐ0/GĐ1 không làm. | GĐ2 |
| Q8 | Go-live với PTT Store trước, chạy song song với báo cáo làm tay 1 kỳ, rồi mới mở rộng. | Sau GĐ1 |
| Q9 | Hợp nhất `fix/seo-uat-consolidated` vào `main` trước GĐ1 bằng git merge thật. Giữ nguyên màn hình Meta Agent content của `main`. | GĐ0-A, đã vào `main` tại `47dcdd36` |
| Q10 | Mục tiêu KPI tối đa +30%/tháng so với baseline. % thay đổi hoặc nhãn tăng trưởng chỉ tính khi cả hai kỳ có ít nhất 100 hiển thị GSC hoặc 30 phiên GA4. Nếu không thì hiện "chưa đủ mẫu". Không có kỳ trước thì không gắn nhãn tăng trưởng. | Chủ yếu GĐ5. GĐ1 áp dụng nếu màn hình hiện % thay đổi |
| Q11 | Ưu tiên tab trên màn hình đã có khi cùng miền dữ liệu. MH04 là tab trên `/seo/technical`, MH07 tab trên `/seo/content`, MH20 tab trên `/seo/agent/reports/monthly`. Dữ liệu GA4 của MH05 đặt ở `/seo/reports`. Không thêm mục menu SEO, không tạo route mới trong GĐ1. | GĐ1, bản sửa v2.2 |
| Q12 | Team SEO nhập/sửa dữ liệu tay, mapping, hồ sơ đối thủ. CEO/MKL duyệt mọi dữ liệu đi vào số liệu gửi khách. Mỗi lần nhập tay ghi người và thời điểm. Account Manager không phải người duyệt theo Q12. | GĐ1 |

Nguyên tắc CRM-first đi kèm: mỗi chỉ số có màn hình CRM, báo cáo chỉ đọc DB, thiếu dữ liệu thì hiện "Chưa có dữ liệu" kèm lý do, không thay bằng 0.

## GĐ1-B2, duyệt ngày 31/12/2026

Ô Excel KPI 12 giữ nguyên nghĩa là **số trang đã index**. Field `f_kpi_indexed_pages` không đổi thành tỷ lệ.

Tỷ lệ index là chỉ số riêng cho báo cáo tháng GĐ4, không thay KPI 12:

- Khi đã kiểm đủ URL sitemap: tỷ lệ = số URL đã index / KPI 11.
- Khi chưa kiểm đủ URL sitemap: tỷ lệ = số URL đã index / số URL đã inspect, kèm nhãn `đã kiểm X/Y URL sitemap`.

## GĐ1-C, duyệt ngày 31/12/2026

GĐ1-C được duyệt. Đầu GĐ1-D, hash trang `/seo/reports` và `/seo/bi` được thay bằng test render khi cờ GA4 tắt. Cấu trúc khối, tiêu đề, bảng và hàm API phải khớp bản trước GĐ1-C (`10000447`). Hash vẫn giữ cho các trang không sửa.

## GĐ1-D

PSI desktop lưu riêng theo `device`. Dữ liệu cũ mặc định `mobile`. CWV field (CrUX) lưu tách khỏi số lab. HTTPS đếm từ crawl WF01. Cờ `SEO_PSI_DESKTOP_ENABLED` mặc định TẮT. MH03 mở rộng trên `/seo/technical`, không thêm route.

Khi PSI không trả `loadingExperience` lẫn `originLoadingExperience`, CWV field để null. MH03 và ghi chú báo cáo tháng hiện `Chưa có dữ liệu field. Lý do: CrUX chưa đủ lượt truy cập`. Không lấy số lab thay cho số field.

## GĐ1-E

Cờ `SEO_CONTENT_AUDIT_DETAIL_ENABLED` mặc định TẮT. Audit on-page chỉ ghi khi cờ bật. Điểm chất lượng tính từ số đếm crawl, không lấy số do LLM đưa ra.

URL bài để nối với kết quả kiểm index của MH04 (`seo_gsc_url_inspections`): dùng `seo_aeo.seo_content.published_url` nếu có; nếu trống và `slug` đã là URL thì dùng `slug`; nếu không thì ghép `base_url` của site với `slug`.

Kế hoạch số bài là dữ liệu nhập tay. Chỉ số kế hoạch đi vào số liệu gửi khách khi `approval_status = approved` bởi CEO/MKL.

## GĐ2

| # | Quyết định |
|---|---|
| D1 | 4 cờ mặc định tắt: `SEO_COMPETITOR_ENABLED`, `SEO_KEYWORD_MAPPING_ENABLED`, `SEO_TRENDS_ENABLED`, `SEO_RANK_DEPTH_100_ENABLED`, mỗi cờ có bản `NEXT_PUBLIC_` |
| D2 | Migration tách `seo-report-gd2a.sql` đến `seo-report-gd2e.sql`, mỗi file có rollback |
| D3 | Chu kỳ up, up lại, rollback ngược, up lại |
| D4 | Mã mới nằm trong `services/ptt-crm-api/src/seo-agent/` |
| D5 | WF20 Xu hướng tìm kiếm, bản nháp |
| D6 | WF17 Đối thủ và liên kết, bản nháp, lịch `0 6 2 * *` |
| D7 | 4 nhóm đối thủ. Nút lấy từ cấu hình site tạo hồ sơ `pending` và không ghi đè hồ sơ đã có |
| D8 | Không dùng LLM cho mô tả đối thủ |
| D9 | Keyword gap tính từ `top10` đã lưu |
| D10 | Lưu lượng ước tính là `organic.etv` của DataForSEO Labs |
| D11 | Domain Rank lấy trường `rank` của Backlinks summary |
| D12 | Depth 100 chỉ khi cờ bật, tối đa 20 từ khoá, không sửa `depth` đã lưu |
| D13 | Top 100 chỉ đếm khi depth đã dùng từ 100 |
| D14 | Thêm trạng thái nguồn `vượt ngân sách` |
| D15 | CSV GĐ2 lưu `seo_report_manual_inputs`. API CSV GĐ2 không phụ thuộc cờ MH20 |
| D16 | Mapping gắn kỳ. Sao chép kỳ trước thành `pending` |
| D17 | Trends bắt buộc có kỳ so sánh. Mặc định cùng tháng năm trước |
| D18 | Thứ tự bật đề xuất: mapping, đối thủ, Trends, depth 100 |
| D19 | Cờ tắt thì không ghi bảng/cột mới |
| D20 | GĐ2 không đổi Excel/PDF báo cáo tháng, báo cáo tuần, xuất Excel |

## GĐ3

| # | Quyết định |
|---|---|
| E1 | 5 đợt: A nền, B GSC AI, C AI Overview + WF18, D ảnh chụp + WF05 + MH14, E kiểm thử tổng hợp và tài liệu |
| E2 | 2 cờ mặc định tắt: `SEO_GSC_AI_ENABLED`, `SEO_AI_OVERVIEW_ENABLED`, mỗi cờ có bản `NEXT_PUBLIC_`. Tab MH14 hiện khi ít nhất một cờ bật |
| E3 | Migration `seo-report-gd3a.sql` và `seo-report-gd3b.sql`, mỗi file có rollback. Chu kỳ up → up lại → rollback ngược → up lại |
| E4 | WF21 GSC AI tạo sinh, nháp, lịch `30 6 * * *`. WF18 AI Overview, nháp, lịch `0 4 * * 3`. Không sửa WF04. WF19 dành cho GĐ5 |
| E5 | Mỗi lần đồng bộ GSC AI gọi `dimensions: ['date']` và `dimensions: ['date','page']`. Không cộng số theo trang để thay tổng site |
| E6 | Phản hồi thành công không có dòng thì không ghi 0. Kỳ trước 18/05/2026 thì chưa có dữ liệu |
| E7 | AI Overview dùng prompt GEO active, tối đa 20 truy vấn theo `priority`. Không tạo bảng cấu hình mới |
| E8 | SERP Google organic, location 2704, ngôn ngữ `vi`, desktop, `load_async_ai_overview: true` |
| E9 | Nhận diện thương hiệu và đối thủ tất định bằng `hostMatchesBrand` và `normalizeDomain`. Chỉ đối thủ `approved` khi bảng hồ sơ có |
| E10 | Không có AI Overview vẫn lưu `has_ai_overview = false` |
| E11 | Ảnh chụp là `ai_overview_screenshot`. Không lưu nội dung ảnh. Duyệt tạo dòng `source = screenshot` |
| E12 | Cùng truy vấn và kỳ: SERP là nguồn chính, ảnh chụp đã duyệt là dự phòng. Không trộn hai nguồn thành một số |
| E13 | Dưới 5 truy vấn đã kiểm thì cảnh báo mẫu nhỏ. Không tính tỷ lệ khi chưa kiểm truy vấn nào |
| E14 | WF05 chỉ đọc `seo_agent_geo_results` đã lưu. Không chạy lại WF05, không gọi LLM |
| E15 | Kỳ mặc định là tháng trước theo Asia/Saigon |
| E16 | Thứ tự bật đề xuất: `SEO_GSC_AI_ENABLED`, rồi `SEO_AI_OVERVIEW_ENABLED` |
| E17 | GĐ3 thêm hàm đọc dùng chung với MH14. Không đổi Excel/PDF báo cáo tháng, báo cáo tuần, xuất Excel |

## GĐ4

| # | Quyết định |
|---|---|
| F1 | 7 đợt: A nền; B snapshot; C report model 01–09; D đối soát; E PDF; F MH02 + duyệt + phiên bản; G lịch nháp + kiểm thử + tài liệu |
| F2 | Cờ `SEO_REPORT_FULL_ENABLED` và `NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED`, mặc định TẮT, chỉ qua env |
| F3 | Migration `seo-report-gd4a.sql` đến `seo-report-gd4d.sql`, mỗi file có rollback. Chu kỳ up → up lại → rollback ngược → up lại |
| F4 | PDF dùng pdfkit, trang `[1280, 720]`, font Be Vietnam Pro. Không dùng Chromium |
| F5 | Cùng snapshot cho ra cùng nội dung PDF. Ngày tạo metadata lấy từ thời điểm chốt snapshot |
| F6 | Lịch nháp là endpoint nội bộ `POST api/v1/seo-agent/reports/full/schedule/drafts`, guard cron SEO hiện có. Không thêm node workflow. Không tạo timer |
| F7 | GĐ4 chỉ hỗ trợ kỳ tháng `YYYY-MM`. `seo_report_periods.period_kind` mặc định `month` |
| F8 | Kỳ mặc định là tháng trước theo Asia/Saigon, dùng `previousSeoReportPeriod()` |
| F9 | Phiên bản và duyệt nằm trên `seo_report_period_snapshots`. Duyệt chỉ CEO/MKL qua `assertAutomationApprover` |
| F10 | Bản `approved` không bị sửa. Chốt lại tạo phiên bản `draft` mới. Hash lệch thì MH02 báo dữ liệu đã thay đổi |
| F11 | CEO/MKL rút bản đã duyệt: chuyển `superseded`, ghi người, thời điểm, lý do |
| F12 | PDF chính thức chỉ khi bản `approved` và hash còn khớp. Bản chưa duyệt có dấu BẢN NHÁP |
| F13 | GĐ4 không gọi LLM. Nhận xét tháng chỉ vào chương 01 khi đã duyệt và mọi số thuộc snapshot |
| F14 | Chương 10–14 hiện chỗ với lý do phần tư vấn thuộc GĐ5 |
| F15 | Phần định tính chương 07 để GĐ5. Phần số lấy từ reader GĐ2/GĐ3 |
| F16 | Tỷ lệ index theo GĐ1-B2, dùng chung cho MH04 và báo cáo. KPI 12 không đổi |
| F17 | Điểm chất lượng nội dung là trung bình `quality_score` trong kỳ. Điểm sức khoẻ tổng = 70% điểm PDF tóm tắt + 30% điểm chất lượng. Thiếu một phần thì hiện phần còn lại kèm ghi chú |
| F18 | Checklist nghiệm thu trang mẫu lưu `seo_content_acceptance_checks`. Team SEO nhập trên MH07, CEO/MKL duyệt |
| F19 | Cảnh báo đối soát không chặn duyệt nhưng hiện trên MH02 và PDF. Lỗi mức chặn thì không cho trình duyệt |
| F20 | Báo cáo tháng Excel/PDF tóm tắt, báo cáo tuần PDF/PPTX, xuất Excel SEO Agent không đổi |

