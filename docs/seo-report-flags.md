# Cờ báo cáo SEO

Mỗi cờ mặc định **TẮT**. Chỉ giá trị `1` hoặc `true` mới bật. Khi tắt, màn hình và báo cáo hiện tại giữ nguyên.

| Cờ backend | Cờ frontend | Mặc định | Đã nối vào luồng? |
|---|---|---|---|
| `SEO_REPORT_MANUAL_INPUTS_ENABLED` | `NEXT_PUBLIC_SEO_REPORT_MANUAL_INPUTS_ENABLED` | TẮT | Có, từ GĐ1-A. Tab MH20 và API nhập tay |
| `SEO_GSC_INDEX_ENABLED` | `NEXT_PUBLIC_SEO_GSC_INDEX_ENABLED` | TẮT | Có, từ GĐ1-B. WF16, tab MH04 và KPI 11–12. KPI 11 chỉ lấy số URL đã gửi từ snapshot Sitemaps API. Khi tắt, `/seo/technical` giữ nguyên và KPI 11–12 vẫn "Chưa có dữ liệu" |
| `SEO_GA4_REPORT_ENABLED` | `NEXT_PUBLIC_SEO_GA4_REPORT_ENABLED` | TẮT | Có, từ GĐ1-C. GA4 theo kênh, tổng property, đối soát, MH05 trên `/seo/reports`. Khi tắt, khối Organic attribution hiện có giữ nguyên |
| `SEO_PSI_DESKTOP_ENABLED` | `NEXT_PUBLIC_SEO_PSI_DESKTOP_ENABLED` | TẮT | Có, từ GĐ1-D. WF02 gọi PSI desktop, lưu CWV theo thiết bị, MH03 trên `/seo/technical`. Khi tắt, WF02 chỉ gọi mobile và `/seo/technical` giữ khối CWV hiện tại |
| `SEO_CONTENT_AUDIT_DETAIL_ENABLED` | `NEXT_PUBLIC_SEO_CONTENT_AUDIT_DETAIL_ENABLED` | TẮT | Có, từ GĐ1-E. Parser crawl lưu audit nội dung, tab MH07 trên `/seo/content`, kế hoạch bài và trạng thái index trên MH06. Khi tắt, `/seo/content` và `/seo/content/[id]` giữ nguyên |
| `SEO_COMPETITOR_ENABLED` | `NEXT_PUBLIC_SEO_COMPETITOR_ENABLED` | TẮT | Có, từ GĐ2-A/B. MH12 hồ sơ và backlink, MH13 snapshot tháng, WF17. Khi tắt, trang Authority giữ nguyên |
| `SEO_KEYWORD_MAPPING_ENABLED` | `NEXT_PUBLIC_SEO_KEYWORD_MAPPING_ENABLED` | TẮT | Chưa nối luồng ở GĐ2-A. MH08 và MH09 |
| `SEO_TRENDS_ENABLED` | `NEXT_PUBLIC_SEO_TRENDS_ENABLED` | TẮT | Chưa nối luồng ở GĐ2-A. MH10 |
| `SEO_RANK_DEPTH_100_ENABLED` | `NEXT_PUBLIC_SEO_RANK_DEPTH_100_ENABLED` | TẮT | Chưa nối luồng ở GĐ2-A. MH11 Top 100 |

Cờ SEO cũ trong `services/ops-web/src/lib/seo/flags.ts` mặc định BẬT (`?? '1'`). Các cờ báo cáo ở trên không dùng quy ước đó.

Không bật cờ trên staging hoặc production trong các đợt GĐ0/GĐ1/GĐ2.

GĐ1-F chưa bật cờ. Thứ tự bật đề xuất, chỉ sau khi owner duyệt, nằm trong `docs/seo-report-deploy-gd1.md`.
