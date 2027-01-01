# Màn hình báo cáo SEO GĐ3

Cờ mặc định tắt. Tab MH14 hiện khi `SEO_GSC_AI_ENABLED` hoặc `SEO_AI_OVERVIEW_ENABLED` bật. Khi cả hai tắt, `/seo/aeo` không có thanh tab và `?tab=ai-visibility` không mở nội dung mới.

| Mã | Đường dẫn | Cờ | Dữ liệu | Ai nhập | Ai duyệt | Thiếu dữ liệu |
|---|---|---|---|---|---|---|
| MH14 | `/seo/aeo?tab=ai-visibility` | Ít nhất một trong hai cờ GĐ3 | Ba khối tách riêng: GSC AI, AI Overview, WF05 | Team SEO nhập ảnh chụp AI Overview, ghi người và thời điểm, nhãn nhập tay | CEO/MKL. Account Manager bị từ chối | `Chưa có dữ liệu` kèm lý do. Khối của cờ còn tắt: `Chưa có dữ liệu. Lý do: tắt cờ` |
| MH15 | `/seo/aeo` | Không đổi | AEO Console hiện có | Giữ nguyên | Giữ nguyên | Giữ nguyên |

## Ba nguồn trên MH14

- **GSC AI tạo sinh.** Đọc `seo_gsc_ai_daily`. Tổng site lấy dòng `scope_level = site`. Theo URL lấy dòng `page`. Không cộng số theo URL để thay tổng site. Kỳ trước 18/05/2026: `Chưa có dữ liệu. Lý do: GSC AI chỉ có dữ liệu từ 18/05/2026`. Phản hồi thành công không có dòng: `Chưa có dữ liệu. Lý do: GSC AI không trả dòng nào trong kỳ`.
- **AI Overview.** Đọc `seo_ai_overview_checks`. SERP đã lưu là nguồn chính. Ảnh chụp đã duyệt chỉ hiện khi truy vấn đó chưa có SERP trong kỳ. Mỗi dòng ghi nguồn `serp` hoặc `screenshot`. Dưới 5 truy vấn đã kiểm thì gắn `mẫu nhỏ`. Không có prompt GEO active: `Chưa có dữ liệu. Lý do: chưa cấu hình truy vấn`.
- **WF05.** Chỉ đọc `seo_agent_geo_results` đã lưu theo `openai`, `gemini`, `perplexity` và kỳ. GĐ3 không chạy lại WF05 và không gọi LLM. Màn hình ghi rõ WF05 khác nguồn với GSC AI và AI Overview.

Kỳ mặc định là tháng trước theo Asia/Saigon. Lọc theo khách hàng, kỳ và nền tảng WF05.

Ảnh chụp lưu `input_type = ai_overview_screenshot` trong `seo_report_manual_inputs`, gồm `file_name` và các trường ghi từ ảnh. Không lưu nội dung ảnh. Chỉ bản `approved` được dùng. Duyệt tạo dòng `source = screenshot` ngay. Từ chối xoá dòng dẫn xuất. MH20 không tạo loại này; nếu duyệt từ MH20 thì đi cùng đường tạo snapshot như MH14.

Hàm đọc MH14 và hàm đọc báo cáo dùng chung `readAiVisibilityForReport`. GĐ3 không đổi Excel/PDF báo cáo tháng, báo cáo tuần, hay xuất Excel. Ghép vào mẫu 14 chương thuộc GĐ4.
