# Cờ báo cáo SEO

Mỗi cờ mặc định **TẮT**. Chỉ giá trị `1` hoặc `true` mới bật. Khi tắt, màn hình và báo cáo hiện tại giữ nguyên.

CEO bật/tắt các cờ này trên `/crm/ceo/feature-flags?tab=seo`. ops-web đọc cờ lúc chạy từ API, nên các biến `NEXT_PUBLIC_SEO_*_ENABLED` trong tài liệu này không còn được dùng. Xem `docs/seo-flags-admin-ui.md`.

| Cờ backend | Cờ frontend (không còn dùng) | Mặc định | Đã nối vào luồng? |
|---|---|---|---|
| `SEO_REPORT_MANUAL_INPUTS_ENABLED` | `NEXT_PUBLIC_SEO_REPORT_MANUAL_INPUTS_ENABLED` | TẮT | Có, từ GĐ1-A. Tab MH20 và API nhập tay |
| `SEO_GSC_INDEX_ENABLED` | `NEXT_PUBLIC_SEO_GSC_INDEX_ENABLED` | TẮT | Có, từ GĐ1-B. WF16, tab MH04 và KPI 11–12. KPI 11 chỉ lấy số URL đã gửi từ snapshot Sitemaps API. Khi tắt, `/seo/technical` giữ nguyên và KPI 11–12 vẫn "Chưa có dữ liệu" |
| `SEO_GA4_REPORT_ENABLED` | `NEXT_PUBLIC_SEO_GA4_REPORT_ENABLED` | TẮT | Có, từ GĐ1-C. GA4 theo kênh, tổng property, đối soát, MH05 trên `/seo/reports`. Khi tắt, khối Organic attribution hiện có giữ nguyên |
| `SEO_PSI_DESKTOP_ENABLED` | `NEXT_PUBLIC_SEO_PSI_DESKTOP_ENABLED` | TẮT | Có, từ GĐ1-D. WF02 gọi PSI desktop, lưu CWV theo thiết bị, MH03 trên `/seo/technical`. Khi tắt, WF02 chỉ gọi mobile và `/seo/technical` giữ khối CWV hiện tại |
| `SEO_CONTENT_AUDIT_DETAIL_ENABLED` | `NEXT_PUBLIC_SEO_CONTENT_AUDIT_DETAIL_ENABLED` | TẮT | Có, từ GĐ1-E. Parser crawl lưu audit nội dung, tab MH07 trên `/seo/content`, kế hoạch bài và trạng thái index trên MH06. Khi tắt, `/seo/content` và `/seo/content/[id]` giữ nguyên |
| `SEO_COMPETITOR_ENABLED` | `NEXT_PUBLIC_SEO_COMPETITOR_ENABLED` | TẮT | Có, từ GĐ2-A/B. MH12 hồ sơ và backlink, MH13 snapshot tháng, WF17. Khi tắt, trang Authority giữ nguyên |
| `SEO_KEYWORD_MAPPING_ENABLED` | `NEXT_PUBLIC_SEO_KEYWORD_MAPPING_ENABLED` | TẮT | Có, từ GĐ2-D. MH08 nguồn volume/KD và tab MH09. Khi tắt, 7 tab cũ của `/seo/research` giữ nguyên |
| `SEO_TRENDS_ENABLED` | `NEXT_PUBLIC_SEO_TRENDS_ENABLED` | TẮT | Có, từ GĐ2-E. WF20 và tab MH10. Khi tắt, `/seo/research` không có tab Xu hướng |
| `SEO_RANK_DEPTH_100_ENABLED` | `NEXT_PUBLIC_SEO_RANK_DEPTH_100_ENABLED` | TẮT | Có, từ GĐ2-F. WF15 gửi depth 100 cho tối đa 20 từ khoá và MH11 hiện Top 100. Khi tắt, depth đã lưu giữ nguyên và không ghi `depth_used` |
| `SEO_GSC_AI_ENABLED` | `NEXT_PUBLIC_SEO_GSC_AI_ENABLED` | TẮT | Có, từ GĐ3-B/D. WF21, hàm đọc GSC AI và khối GSC AI trên MH14. Khi tắt, không gọi GSC generative AI và không ghi `seo_gsc_ai_daily`. Tab MH14 vẫn hiện nếu cờ AI Overview bật |
| `SEO_AI_OVERVIEW_ENABLED` | `NEXT_PUBLIC_SEO_AI_OVERVIEW_ENABLED` | TẮT | Có, từ GĐ3-C/D. WF18, hàm đọc AI Overview, nhập ảnh chụp và khối AI Overview trên MH14. Khi tắt, không gọi SERP AI Overview và không ghi `seo_ai_overview_checks`. Tab MH14 vẫn hiện nếu cờ GSC AI bật |
| `SEO_REPORT_FULL_ENABLED` | `NEXT_PUBLIC_SEO_REPORT_FULL_ENABLED` | TẮT | Có, từ GĐ4-A. Khi tắt: không có nút Xem trước, MH02 và API báo cáo đầy đủ trả trạng thái tắt, không ghi bảng GĐ4. Báo cáo tháng Excel/PDF tóm tắt giữ nguyên |

Cờ SEO cũ trong `services/ops-web/src/lib/seo/flags.ts` mặc định BẬT (`?? '1'`). Các cờ báo cáo ở trên không dùng quy ước đó.

Không bật cờ trên staging hoặc production trong các đợt GĐ0/GĐ1/GĐ2/GĐ3/GĐ4.

GĐ1-F và GĐ2-G chưa bật cờ. Thứ tự bật đề xuất của GĐ2, chỉ sau khi owner duyệt: mapping, đối thủ/backlink, Trends, depth 100. Chi tiết nằm trong `docs/seo-report-deploy-gd2.md`.

GĐ3-B đã nối `SEO_GSC_AI_ENABLED` vào WF21 và hàm đọc GSC AI. Tab MH14 sẽ hiện khi ít nhất một trong hai cờ bật. Thứ tự bật đề xuất của GĐ3, chỉ sau khi owner duyệt: `SEO_GSC_AI_ENABLED`, rồi `SEO_AI_OVERVIEW_ENABLED`.
