# Hướng dẫn màn hình báo cáo SEO GĐ1

Các tab dưới đây chỉ hiện khi cờ tương ứng bật. Hiện mọi cờ vẫn TẮT. Chọn khách hàng và kỳ trước khi đọc số. Màn hình đọc CRM, không gọi Google lúc mở trang. Thiếu số thì hiện `Chưa có dữ liệu` kèm lý do, không hiện 0.

Người nhập là Team SEO, khi tài khoản có quyền ghi SEO. Người duyệt số liệu gửi khách là CEO hoặc MKL. Account Manager không duyệt theo quyết định Q12.

## MH03 — Kỹ thuật

- Đường dẫn: `/seo/technical`
- Cờ: `SEO_PSI_DESKTOP_ENABLED`
- Dữ liệu: CWV mobile vẫn hiện như cũ. Khi cờ bật, thêm CWV desktop, CWV field (CrUX) và tỷ lệ HTTPS.
- Ai nhập: không nhập tay trên tab này. Số lab và field đến từ lần đo PSI đã lưu. HTTPS đến từ crawl WF01.
- Ai duyệt: không có bước duyệt riêng.
- Thiếu field: `Chưa có dữ liệu field. Lý do: CrUX chưa đủ lượt truy cập`. Không lấy số lab thay số field.

## MH04 — Lập chỉ mục và sitemap

- Đường dẫn: `/seo/technical?tab=indexing`
- Cờ: `SEO_GSC_INDEX_ENABLED`
- Dữ liệu: số URL sitemap và URL đã gửi lấy từ snapshot Sitemaps API (KPI 11). Số URL đã index là KPI 12. Thêm tiến độ kiểm index, tỷ lệ index, lý do chưa index, diễn biến theo ngày, đối chiếu sitemap.
- Ai nhập: Team SEO có thể lưu file Page indexing vào dữ liệu nhập tay. Dòng đó mang nhãn nhập tay và chờ duyệt.
- Ai duyệt: CEO/MKL, trên MH20. Chỉ dòng đã duyệt mới vào báo cáo.
- Tỷ lệ index hiện trên tab này. Ô Excel KPI 12 vẫn là số trang đã index.

## MH05 — GA4 theo kênh

- Đường dẫn: `/seo/reports`
- Cờ: `SEO_GA4_REPORT_ENABLED`
- Dữ liệu: phiên, phiên tương tác, tỷ lệ tương tác, sự kiện và key event theo kênh; tổng property; tổng kênh; ghi chú đối soát khi hai tổng lệch. `/seo/bi` chỉ thêm liên kết sang `/seo/reports` khi cờ bật.
- Ai nhập: không nhập trên trang này. Số đến từ lần đồng bộ GA4 đã lưu trong CRM.
- Ai duyệt: không có bước duyệt riêng.
- Chưa đồng bộ: `Chưa có dữ liệu. Lý do: GA4 chưa đồng bộ.`

## MH06 — Nội dung và trạng thái index

- Đường dẫn: `/seo/content` và `/seo/content/[id]`
- Cờ: `SEO_CONTENT_AUDIT_DETAIL_ENABLED`
- Dữ liệu: kế hoạch số bài theo kỳ, số bài đã xuất bản, số bài đã index, trạng thái index của từng bài đã xuất bản.
- Ai nhập: Team SEO lưu số bài kế hoạch. Mỗi lần lưu ghi người và thời điểm.
- Ai duyệt: CEO/MKL. Số kế hoạch chỉ vào báo cáo gửi khách khi đã duyệt.
- Bài chưa có kết quả kiểm index: `Chưa có dữ liệu. Lý do: chưa có kết quả kiểm index.`

## MH07 — Audit nội dung

- Đường dẫn: `/seo/content?tab=audit`
- Cờ: `SEO_CONTENT_AUDIT_DETAIL_ENABLED`
- Dữ liệu: H2, ảnh, ảnh thiếu alt, link nội bộ, link ra ngoài, FAQ, độ dài title và meta, số từ, schema, điểm chất lượng. Điểm tính từ số đếm crawl.
- Ai nhập: không nhập tay. Số đến từ crawl WF01 khi cờ bật.
- Ai duyệt: không có bước duyệt riêng.
- Chưa crawl: `Chưa có dữ liệu. Lý do: chưa crawl WF01 với audit nội dung.`

## MH20 — Dữ liệu nhập tay

- Đường dẫn: `/seo/agent/reports/monthly?tab=inputs`. Từ `/seo/agent`, mở `Báo cáo tháng`, rồi `Dữ liệu nhập tay`.
- Cờ: `SEO_REPORT_MANUAL_INPUTS_ENABLED`
- Dữ liệu: từng dòng nhập tay theo khách và kỳ, nhãn `nhập tay`, người nhập, thời điểm nhập, người sửa, thời điểm sửa, trạng thái duyệt, người duyệt, thời điểm duyệt. Kèm trạng thái từng nguồn.
- Ai nhập: Team SEO.
- Ai duyệt: CEO/MKL. Dòng chờ duyệt vẫn hiện trên màn hình. Báo cáo tháng chỉ lấy dòng `approved`.
- Chưa nhập: `Chưa có dữ liệu. Lý do: chưa nhập.`
