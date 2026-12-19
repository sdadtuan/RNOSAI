# Gộp feat/seo-report-xlsx vào main (Q-D2, trước GĐ3 D0)

Ngày: 19/12/2026. Nhánh: `feat/merge-seo-into-main`. Gốc: `origin/main` = `e03bd236` (GĐ2 + C23–C24). Nguồn: `origin/feat/seo-report-xlsx` = `2657a0cb` (đang chạy trên production từ 18/12).

Không đụng server production, không deploy, không chạy migration production.

## Commit được gộp (6)

| SHA | Nội dung |
|---|---|
| 31c55572 | fix(seo-agent): làm tròn ms PageSpeed về INT, GSC không còn bị chặn như SERP, log tick lịch |
| 11c02b7f | fix(seo): COALESCE boolean ở AEO coverage, dashboard dùng allSettled, trả 503 `seo_schema_not_ready` khi gặp 42P01/42703 |
| e2e12e55 | feat(seo): ghi song song kết quả SEO Agent sang `seo_aeo` |
| 8aa3e658 | feat(seo-agent): xuất báo cáo SEO tháng (Excel từ template, PDF khách, nhận xét AI cần duyệt) |
| c7635419 | chore(seo-agent): template có biểu đồ đã sửa (category refs strRef) |
| 2657a0cb | fix(seo-agent): điểm tổng PDF theo Health score Excel; ẩn dòng CWV không dùng (`HIDE_EMPTY_ROWS`) |

Gộp bằng `git merge --no-ff`, merge commit `8b5a4d97`. Tổng cộng 64 file: 54 trong `services/ptt-crm-api` (gồm cả template `seo-report-template.xlsx` và `field-map.json`), 7 trong `services/ops-web`, cộng `deploy/sql`, `docs/automation-engine.md` và `docs/seo-agent.md`.

## Xung đột

Không có xung đột. Không file nào chồng với GĐ2/C23–C24. Đã kiểm chéo: nội dung 64 file SEO trên nhánh gộp trùng từng byte với `2657a0cb`, và nhánh gộp chỉ khác `e03bd236` đúng ở 64 file này.

## Smoke test báo cáo SEO

Nhánh SEO đã có test tự động (Jest, không gọi API ngoài), nên không cần viết thêm:

- `seo-report-xlsx.spec.ts`:
  - template đúng file gốc;
  - giữ nguyên 8 biểu đồ;
  - không ghi đè công thức (vẫn đủ 518 công thức);
  - có `fullCalcOnLoad`, không có `calcChain`;
  - không có dữ liệu thì ghi "Chưa có dữ liệu";
  - **`HIDE_EMPTY_ROWS`**: ẩn các dòng thừa trong vùng B15:I44 của Core Web Vitals; nếu bảng rỗng vẫn giữ dòng 15 và ẩn 16–44;
  - cắt bảng theo `max_rows`;
  - có test xuất file mẫu.
- `seo-monthly-report.service.spec.ts`:
  - Excel nội bộ luôn xuất được;
  - nhận xét chưa duyệt thì ghi "Chưa duyệt";
  - PDF khách bị chặn với 409 `narrative_not_approved` hoặc `snapshot_changed`;
  - nhân viên bị giới hạn khách thì chỉ thấy khách của mình.
- `seo-report-pdf.spec.ts`, `seo-report-narrative.spec.ts`, `seo-monthly-report.util.spec.ts`, `seo-monthly-report.repository.spec.ts`.

Tất cả các suite trên đều PASS.

`seo-monthly-report.pg.spec.ts` bị skip vì cần `SEO_REPORT_TEST_DATABASE_URL` trỏ vào một Postgres tạm đã chạy toàn bộ `deploy/sql`. Lần này không dựng DB đó.

## Kết quả test so với baseline `e03bd236`

Postgres tạm chạy ở cổng 55444 (không dùng 5432/5433), đã tắt sau khi chạy.

| Bộ | `e03bd236` | Nhánh gộp | Lỗi mới |
|---|---|---|---|
| pytest `tests/test_meta_agent*.py` | 7 fail / 230 pass / 1 skip | 7 fail / 230 pass / 1 skip | 0 (cùng 7 test) |
| pytest studio (signature + db) | 49 pass | 49 pass | 0 |
| Jest `src/seo-agent` `src/seo-common` `src/meta-agent` | — | 510 pass, 0 test fail | 0 |
| Jest toàn bộ | 28 suite / 32 test fail, 6093 pass | 28 suite / 32 test fail, **6256 pass** | 0 (danh sách suite fail trùng khớp) |
| Vitest ops-web | 9 fail / 1771 pass | 9 fail / 1771 pass | 0 (cùng file) |
| tsc ops-web | 0 | 0 | 0 |
| tsc portal-web | 0 | 0 | 0 |
| tsc ptt-crm-api | 37 lỗi | 37 lỗi | 0 (trùng từng dòng) |

Ghi chú: 7 suite `seo-agent/*.integration.spec.ts` fail ở cả hai bên vì máy local thiếu gói `@electric-sql/pglite`. Lỗi này đã có trong baseline và không phải do merge.

## Bước tiếp theo (chỉ sau khi anh Tuấn gõ "OK merge SEO")

1. Đưa `main` lên nhánh này bằng fast-forward, không force-push.
2. `git tag -a prod-2026-12-19 -m "Production baseline: GĐ2+C23-C24 + feat/seo-report-xlsx"`.
3. Push `main` và tag, rồi xác nhận `rev-parse prod-2026-12-19` trùng `origin/main`.
