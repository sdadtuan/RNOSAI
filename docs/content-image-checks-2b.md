# Content Agent Đợt 2B: OCR ảnh và kiểm tra trước migration

Cờ `PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED` mặc định OFF. Chỉ chạy khi `PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED` cũng bật. Đối chiếu claim trên ảnh cần thêm `PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED`; tắt thì trả `NEEDS_EDIT`.

## Cài Tesseract và dữ liệu ngôn ngữ

Chỉ tài liệu. Đợt này không đổi server.

macOS (Homebrew):

```
brew install tesseract tesseract-lang
tesseract --list-langs
```

Cần thấy cả `vie` và `eng`. Nếu `vie` chưa có:

```
brew install tesseract-lang
```

Debian/Ubuntu:

```
sudo apt-get update
sudo apt-get install -y tesseract-ocr tesseract-ocr-vie tesseract-ocr-eng
tesseract --list-langs
```

Thiếu binary, thiếu `vie` hoặc thiếu `eng` thì kiểm tra ảnh dừng, không chuyển sang chỉ `eng`, không tự tải dữ liệu.

## Ngưỡng đề xuất cho pilot

- Timeout OCR: 15 giây mỗi ảnh (`PTT_META_CONTENT_IMAGE_OCR_TIMEOUT_SEC`).
- Số liệu, giá, phần trăm, ngày, diện tích hoặc nhãn bắt buộc có độ tin cậy dưới 70: `NEEDS_EDIT` (`PTT_META_CONTENT_IMAGE_OCR_MIN_FACT_CONF`).
- Chữ phát hiện được nhưng độ tin cậy chung dưới 60: `NEEDS_EDIT` (`PTT_META_CONTENT_IMAGE_OCR_MIN_OVERALL_CONF`).
- Cấu hình sai thì fail-closed.
- OCR không thấy chữ không chứng minh ảnh không có chữ.

## Giới hạn

- Kiểm tra cục bộ không nhận diện tay, mặt biến dạng hoặc logo sai. Ảnh `ai_generated` / `ai_edited` cần `asset_reviews` đạt cho đúng `content_sha256`.
- Repo chưa có bộ chính tả tiếng Việt. Ảnh có chữ cần `asset_reviews.text_ok` cho đúng hash; chưa có thì `NEEDS_EDIT`.
- Đợt này không OCR khung video. Bài có video khi bật 2B hoặc khi đăng thật bị `NEEDS_EDIT` / chặn đăng thật.
- Không gửi ảnh khách hàng ra dịch vụ ngoài.

## Script preflight

`scripts/check_content_migration_preflight.py` chỉ đọc, transaction `READ ONLY`, rollback khi xong.

```
python3 scripts/check_content_migration_preflight.py --dsn "$DATABASE_URL" --group all --mode pre
python3 scripts/check_content_migration_preflight.py --dsn "$DATABASE_URL" --group content --mode post --app-role APP_ROLE
```

Không truyền `--dsn` thì đọc `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`. Script không đọc `.env*` và không in chuỗi kết nối.

Ở chế độ `--mode pre`, migration cùng nhóm chưa áp dụng không bị coi là thiếu điều kiện nếu bước đứng trước trong cùng lần kiểm tra sẽ tạo ra nó. Script vẫn in `planned_prereq` cho các bước đó. Thiếu điều kiện nền ngoài nhóm (`B3`, `B4`, `B15`, `B16`, `c18-utm`) vẫn FAIL. Migration đã áp dụng mà thiếu điều kiện cũng FAIL. Chế độ `--mode post` giữ nguyên: thiếu migration là lỗi.

Khi bật 2B, fingerprint gồm `review_text_ok` của lần duyệt mới nhất cho đúng hash. Ảnh designer có chữ mà lần duyệt sau đổi `text_ok` thành false thì kết quả cũ thành stale; cổng đăng thật chặn và kiểm tra lại trả `NEEDS_EDIT`. Cờ 2B tắt và bài không có ảnh giữ fingerprint cũ.

Nếu `schema_migrations.version` còn `VARCHAR(32)` và có version dài hơn 32, vận hành nới cột lên `VARCHAR(64)` sau khi được duyệt. Script không tự `ALTER`. Nếu role ứng dụng thiếu `EXECUTE` trên `public.ptt_meta_k0_active()`, vận hành `GRANT` sau khi được duyệt. Script không tự `GRANT`.
