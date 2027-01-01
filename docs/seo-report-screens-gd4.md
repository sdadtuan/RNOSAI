# Màn hình báo cáo SEO GĐ4

Cờ `SEO_REPORT_FULL_ENABLED` và `NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED` mặc định TẮT. Khi tắt, MH01 giữ nguyên, MH02 và API GĐ4 trả trạng thái tắt, không ghi bảng GĐ4.

## MH02 — Xem trước báo cáo tháng

- Route: `/seo/agent/reports/monthly/preview`
- Trang riêng ngoài menu. Mở từ nút **Xem trước** trên MH01 khi cờ bật.
- Quyền xem theo `canViewSeoHub` và scope khách.
- Chọn khách và kỳ. Kỳ mặc định là tháng trước theo Asia/Saigon.
- Hiện danh sách phiên bản, từng chương như sẽ in, trạng thái đủ / thiếu / chưa có dữ liệu, kỳ dữ liệu thực tế từng nguồn, và bảng đối soát CL1–CL16.
- Mỗi số có liên kết mở màn hình nguồn.
- Team SEO có quyền ghi SEO được chốt số liệu và trình duyệt.
- Chỉ CEO/MKL được duyệt, từ chối, rút duyệt. Account Manager bị từ chối.
- PDF nháp có dấu **BẢN NHÁP**. PDF chính thức chỉ xuất khi phiên bản `approved` và hash còn khớp.

## MH01 — Báo cáo tháng

- Route: `/seo/agent/reports/monthly`
- Khi cờ bật, thêm nút **Xem trước**. Phần còn lại, kể cả Excel và PDF tóm tắt, giữ nguyên.

## MH04 — Index

- Route: `/seo/technical?tab=indexing`
- Thêm dòng **Tỷ lệ index báo cáo** cạnh tỷ lệ hiện có.
- Khi đã kiểm đủ URL sitemap: số URL đã index / KPI 11.
- Khi chưa kiểm đủ: số URL đã index / số URL đã inspect, kèm nhãn `đã kiểm X/Y URL sitemap`.
- KPI 12 vẫn là số trang đã index.
- Dòng mới đi theo cờ MH04 hiện có `SEO_GSC_INDEX_ENABLED`.

## MH07 — Checklist nghiệm thu trang mẫu

- Route: `/seo/content?tab=audit`
- Khi `SEO_REPORT_FULL_ENABLED` bật, tab audit hiện checklist: URL, mục kiểm, đạt/không đạt, ghi chú, người kiểm, thời điểm, trạng thái duyệt.
- Team SEO nhập. CEO/MKL duyệt. Chỉ bản đã duyệt vào snapshot.
- Điểm chất lượng nội dung là trung bình `quality_score` của các trang đã crawl audit trong kỳ.
- Điểm sức khoẻ tổng = 70% điểm PDF tóm tắt + 30% điểm chất lượng nội dung. Nếu thiếu một phần thì hiện phần còn lại kèm ghi chú, không thay bằng 0.
