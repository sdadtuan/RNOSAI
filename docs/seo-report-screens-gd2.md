# Màn hình báo cáo SEO GĐ2

Cờ mặc định tắt. Khi tắt, `/seo/research`, `/seo/ranks` và `/seo/authority` giữ giao diện cũ.

| Mã | Đường dẫn | Cờ | Dữ liệu | Ai nhập | Ai duyệt | Thiếu dữ liệu |
|---|---|---|---|---|---|---|
| MH08 | `/seo/research` | `SEO_KEYWORD_MAPPING_ENABLED` | Nguồn volume/KD và thời điểm lấy từ `seo_agent_keyword_metrics` | Hệ thống lấy từ dữ liệu đã lưu | Không cần duyệt để xem | `Chưa có dữ liệu` |
| MH09 | `/seo/research?tab=mapping` | `SEO_KEYWORD_MAPPING_ENABLED` | `seo_keyword_url_map` theo khách và kỳ | Team SEO xác nhận URL, ghi người và thời điểm | CEO/MKL. Account Manager bị từ chối | `Chưa có dữ liệu. Lý do: chưa có mapping trong kỳ` |
| MH10 | `/seo/research?tab=trends` | `SEO_TRENDS_ENABLED` | `seo_trends_snapshots`, CSV `trends_csv` đã duyệt | Team SEO nhập CSV, ghi người và thời điểm | CEO/MKL | `Chưa có dữ liệu` kèm lý do. Luôn hiện kỳ so sánh khi có snapshot |
| MH11 | `/seo/ranks` | `SEO_RANK_DEPTH_100_ENABLED` cho Top 100; `SEO_COMPETITOR_ENABLED` cho đối thủ trong top 10 | WF15 `seo_agent_rank_history`. Bảng cũ vẫn đọc `seo_aeo.seo_rank_snapshots` | Workflow hoặc CSV hạng cũ | Không duyệt số hạng | Top 100: `Chưa có dữ liệu. Lý do: độ sâu kiểm tra chưa đủ 100` |
| MH12 | `/seo/authority?tab=competitors` | `SEO_COMPETITOR_ENABLED` | Hồ sơ, backlink, keyword gap, lưu lượng ước tính | Team SEO | CEO/MKL. Chỉ hồ sơ `approved` dùng để so sánh | `Chưa có dữ liệu` kèm lý do |
| MH13 | `/seo/authority` | `SEO_COMPETITOR_ENABLED` | Snapshot backlink theo tháng, CSV đối thủ, CSV Ahrefs | Team SEO, nhãn nhập tay | CEO/MKL | `Chưa có dữ liệu. Lý do: vượt ngân sách` khi hết ngân sách |

Nhãn DataForSEO luôn là `Domain Rank (DataForSEO)`. CSV Ahrefs ghi `DR (Ahrefs, nhập CSV)`. Lưu lượng ghi `Lưu lượng ước tính (DataForSEO Labs)`, không phải phiên GA4.

Hàm đọc màn hình và hàm đọc báo cáo dùng chung. GĐ2 không đổi Excel/PDF báo cáo tháng, báo cáo tuần, hay xuất Excel.
