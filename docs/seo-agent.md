# SEO/GEO Agent trong CRM

Agent này thay workflow n8n WF01–WF15. Nó **audit, đo, đề xuất và báo cáo**. Nó không sửa website khách. Duyệt một đề xuất chỉ ghi quyết định trong CRM (và có thể xuất file). Không có bước đẩy nội dung lên site.

Worker automation vẫn tắt mặc định (`AUTOMATION_WORKER_ENABLED` không phải `true`).

## Kiến trúc

- Node SEO chạy trong runner của automation engine (`services/ptt-crm-api/src/automation-engine`). Mỗi node có `timeout_ms` và `retry_max` / `retry_base_ms`. Bước lỗi được ghi `automation_execution_steps`.
- Trước mọi lệnh gọi API trả phí, `evaluateBudget` kiểm tra trần theo thứ tự global → customer → project. Chưa cấu hình trần, hoặc `daily_cap_usd` NULL, thì bước dừng ở `waiting_budget`. Không có số tiền mặc định.
- Chi phí ước tính chỉ ghi `automation_cost_ledger` sau khi đã có khóa và trần cho phép. Thiếu khóa thì node dừng với `provider_not_configured`, không ghi nhận thành công và không bịa số liệu.
- Đầu ra nằm ở `seo_agent_items` (pending / approved / rejected / expired), kèm `seo_agent_item_events`. Payload và evidence là JSON. Khi duyệt qua cổng automation, `mirrorSeoItemDecision` cập nhật item nếu payload có `seo_item_id`. Việc đó không gọi HTTP tới site khách.

## Luồng dữ liệu

`SeoAgentNodeRunner.run` tải store → chạy node (hàm thuần, HTTP tiêm vào) → **ghi** bảng dữ liệu trong **cùng một transaction** với `automation_cost_ledger` → **emit** item theo lớp (proposal cần duyệt, alert không duyệt, report cần duyệt trước khi phát; đo thuần không tạo item) → trả output kèm `seo_item_ids`. WF06 không tạo item. Node lỗi hoặc `waiting_budget` không ghi bảng dữ liệu và không ghi ledger. Chạy lại cùng node trong cùng ngày upsert theo khóa của từng bảng (trang theo `(site_id, url)`, GSC theo ngày hoặc query×page, thứ hạng theo `tracked_id + check_date`, từ khoá theo keyword/location/language). Provider miễn phí (PageSpeed, GSC) ghi dòng chi phí 0 khi node trả cost; crawl không trả cost thì không ghi dòng. Alert trùng `(site, workflow, fingerprint)` trong 24 giờ không được tạo lại.

`loadStore` đọc site, seed, prompt đang bật (theo priority), đủ cột entity, trang, mã audit GEO on-site mới nhất, issue kỹ thuật mới nhất, 2 lần đo thứ hạng gần nhất mỗi từ khoá, GEO 7 ngày, GSC 56 ngày, page metrics mới nhất mỗi URL, từ khoá theo dõi, cụm `proposed` chưa có brief, số đề xuất pending, chi tiêu tuần, và tên khách từ `crm_customers`.

Đọc cho UI: `GET /sites/:id/data-status`, `/pages`, `/audits/latest`, `/gsc/daily`, `/rank-history`, `/geo/summary`, `/clusters`, `/rank-keywords`. `PATCH /sites/:id/pages/:pageId` (`is_key`) và `PUT /sites/:id/config` (`max_urls`, `brand_domains`, `competitors`, `url_pattern`) chỉ approver. Site ngoài phạm vi staff trả 404. WF03/WF05/WF11/WF12/WF15 giữ trần từng lượt gọi; model và giá nằm ở `seo-pricing.ts`.
- Hết hạn dùng đúng setting wave 1: `automation_settings.approval_ttl_hours`, sửa tại `/admin/automation/budget`. Khi chưa lưu setting, mã dùng `DEFAULT_APPROVAL_TTL_HOURS` = 48.
- Khách hàng là `crm_customers`. Site nằm ở `seo_agent_sites` (khóa `customer_id`). `client_id` UUID dùng cho `staff-client-scope`: nhân sự bị giới hạn chỉ thấy dòng có `client_id` nằm trong danh sách của họ; dòng `client_id` null bị ẩn.
- Hai id dự án khác nhau. `items.project_id` và `sites.project_id` là UUID phạm vi chi tiêu (spend scope), không khóa ngoại. `sites.seo_project_id` là SERIAL của `seo_aeo.seo_projects` mà picker trên UI gửi lên. `GET /items` lọc UUID bằng `project_id` và lọc SERIAL bằng `seo_project_id`. Không ghi SERIAL vào `items.project_id`.
- `GET /items` trả `kind`, `external_ref`, `summary`, `parent_item_id`, `severity_group` (`critical` / `warning` / `info`). Alert có `kind = alert`, không phải proposal. `GET /items/counts`, `GET /items/:id/events` và `GET /items/:id/links` được khai báo trước `GET /items/:id`. Id không phải UUID trả 400 `invalid_uuid`, không chạy query.
- Template WF01–WF15 nằm trong code (`seo-templates.ts`), không được migration ghi thành workflow active. Bấm khởi tạo hoặc nhập Excel chỉ tạo workflow `status = draft`. Bật workflow vẫn đi qua `isAutomationApprover` (ceo, ceo-*, ceo_*, mkl). `admin`, `super-admin`, `mkt-01` không duyệt và không bật.

## Node

| Mã | node_type | Việc làm | Provider |
|---|---|---|---|
| WF01 | `seo_site_crawl` | Sitemap, status, title, meta, canonical, noindex, robots, hreflang, redirect thủ công, trang mồ côi. Lô 5 URL, nghỉ 1 giây. Timeout bước = ceil(max_urls / 5) × 4 giây + 20 giây. Mỗi URL timeout 20 giây. | Không (HTTP site của khách) |
| WF02 | `seo_pagespeed` | PageSpeed mobile cho trang chủ và trang is_key, tối đa 60, nghỉ 2 giây. Đọc CrUX p75 khi có. | PageSpeed (miễn phí, không cần trần) |
| WF03 | `seo_onpage_audit` | Đề xuất on-page, trạng thái proposed | OpenAI |
| WF04 | `seo_gsc_pull` | Search Analytics theo ngày (35 ngày, kết thúc hôm nay − 3) và query×page 7 ngày. Đăng nhập service account. | GSC (miễn phí, không cần trần) |
| WF05 | `seo_geo_visibility` | Hỏi prompt GEO, dò nhắc thương hiệu và trích dẫn | OpenAI, Gemini, Perplexity |
| WF06 | `seo_geo_onsite` | Organization, sameAs, FAQ, robots bot AI | Không |
| WF07 | điều phối | Trigger thủ công, không gọi API trả phí | Không |
| WF08 | `seo_weekly_report` | Báo cáo từ dữ liệu đã lưu | Không |
| WF09 | cổng ngân sách | BudgetGuard của engine | Không |
| WF10 | `approval` | CEO / MKL ghi nhận | Không |
| WF11 | `seo_content_brief` | Brief + bản nháp, link nội bộ chỉ từ trang thật, có `[CẦN XÁC MINH]` | DataForSEO + OpenAI |
| WF12 | `seo_keyword_research` | Search volume + embedding 256 chiều, cosine 0,78; thiếu embedding thì Jaccard | DataForSEO, OpenAI nếu có khóa |
| WF13 | `seo_schema_proposal` | JSON-LD chỉ từ `entity_profiles` | Không |
| WF14 | `seo_internal_links` | 3–5 trang nguồn cho trang mồ côi | Không |
| WF15 | `seo_rank_tracking` | DataForSEO, location 2704, ngôn ngữ vi, desktop, depth 30 | DataForSEO |

Không cào Google SERP, Shopee, Lazada, TikTok Shop, Tiki. Host trả phí nằm trong allowlist (`api.dataforseo.com`, `api.openai.com`, `generativelanguage.googleapis.com`, `api.perplexity.ai`, `www.googleapis.com`, `searchconsole.googleapis.com`).

Crawl chỉ tải host của `base_url`. `owner_authorized = false` và robots `Disallow: /` thì không tải trang.

Cột `cron` của template (WF01 `0 1 * * 1`, WF02 `0 6 * * *`, WF04 `30 7 * * *`, …) là **giờ Việt Nam (ICT, UTC+7)**, không phải UTC. WF02 chạy 06:00 ICT = 23:00 UTC ngày hôm trước, WF04 chạy 07:30 ICT = 00:30 UTC. Chi tiết cơ chế lịch ở `docs/automation-engine.md`.

## Biến môi trường

Chỉ tên. Không có giá trị mặc định. Thêm trong `services/ptt-crm-api/.env.example`.

- `SEO_OPENAI_API_KEY`
- `SEO_GEMINI_API_KEY`
- `SEO_PERPLEXITY_API_KEY`
- `SEO_DATAFORSEO_LOGIN`
- `SEO_DATAFORSEO_PASSWORD`
- `SEO_PAGESPEED_API_KEY`
- `SEO_GSC_SERVICE_ACCOUNT_JSON`

`SEO_GSC_SERVICE_ACCOUNT_JSON` là JSON của service account Google (cần `client_email` và `private_key`). Agent ký JWT RS256, scope `https://www.googleapis.com/auth/webmasters.readonly`, và đổi token qua `https://oauth2.googleapis.com/token`. Token được giữ trong bộ nhớ đến khoảng 5 phút trước khi hết hạn. Email của service account phải được thêm vào từng property GSC. Không dùng access token tĩnh. PageSpeed dùng API key của Google PageSpeed Insights. PageSpeed và GSC không cần trần ngân sách.

`AUTOMATION_WORKER_ENABLED` vẫn mặc định tắt.

## Cấu hình một khách

1. Vào **SEO → SEO Agent → Khởi tạo triển khai**.
2. Chọn `crm_customers`, nhập domain, `base_url`, sitemap, GSC property, ngành, thương hiệu, sameAs, FAQ, từ khoá gốc, từ khoá theo dõi (location 2704), đối thủ.
3. Nếu nhân sự bị giới hạn client, bắt buộc `client_id` UUID nằm trong phạm vi.
4. Chọn workflow. “Bật” trong form hoặc Excel nghĩa là **tạo bản nháp**, không kích hoạt.
5. Có thể tải mẫu Excel, xem lỗi (preview), rồi mới commit.
6. Prompt GEO mẫu (62 câu trong catalog) chỉ được copy khi người dùng bấm nạp theo ngành. Migration không chèn prompt.
7. CEO/MKL đặt trần tại `/admin/automation/budget` trước khi chạy node trả phí. Sửa hạn duyệt (giờ) ở cùng màn hình.

Màn hình:

- `/seo/agent` danh sách đề xuất
- `/seo/agent/items/:id` schema, bản nháp, link nội bộ hoặc payload khác
- `/seo/agent/onboarding` khởi tạo
- `/seo/agent/export` xuất Excel
- `/seo/agent/reports` và `/seo/agent/reports/:id` báo cáo tuần, PDF và PPTX

## Thứ tự deploy

1. `pg_dump` database `rnosaidb` (Postgres 15, cổng host 5433). Không đụng Postgres 18 cổng 5432.
2. Áp `deploy/sql/automation-engine-w1.sql` nếu chưa áp.
3. Áp `deploy/sql/seo-agent.sql`.
4. Build và chạy API, rồi ops-web.
5. Giữ worker tắt. Chỉ khi chủ hệ thống muốn chạy job mới đặt `AUTOMATION_WORKER_ENABLED=true` và start `ptt-automation-worker`.

Không chạy migration này trên production từ máy build.

## Rollback

`deploy/sql/seo-agent-rollback.sql` xóa các bảng `seo_agent_*` và trả CHECK `node_type` cùng CHECK provider về danh sách trước đợt này (không còn `gsc` và các node `seo_*`). Không đụng dòng `automation_workflows` đang có.

## Ánh xạ test

| Yêu cầu | Test |
|---|---|
| WF01 crawl, happy path | `seo_site_crawl happy path scores a real page and does not publish` |
| WF02 PageSpeed, happy path | `seo_pagespeed happy path reads lighthouse fields` |
| WF04 GSC, happy path | `seo_gsc_pull happy path returns rows from Search Console` |
| WF05 GEO, happy path | `seo_geo_visibility happy path detects a brand mention and citation` |
| WF03 on-page, happy path | `seo_onpage_audit happy path keeps the LLM output as a proposal` |
| WF06 GEO on-site, happy path | `seo_geo_onsite happy path flags a missing organization schema` |
| WF12 cụm từ khoá, happy path | `seo_keyword_research happy path clusters with embeddings` |
| WF11 brief, happy path | `seo_content_brief happy path keeps the draft unpublished and marked for review` |
| WF13 schema, happy path | `seo_schema_proposal happy path builds JSON-LD only from the entity profile` |
| WF14 link nội bộ, happy path | `seo_internal_links happy path suggests a source for an orphan` |
| WF15 thứ hạng, happy path | `seo_rank_tracking happy path reads DataForSEO and not Google` |
| WF08 báo cáo, happy path | `seo_weekly_report happy path summarizes stored CRM data` |
| Mỗi node thiếu khóa | `%s returns provider_not_configured and does not call HTTP when the key is missing` |
| Mỗi node bị chặn ngân sách | `%s budget block stops before any paid call` |
| Không cào SERP / sàn | `refuses Google SERP and marketplace hosts` |
| Duyệt: không phải approver thì 403 | `returns 403 when a non-approver decides an agent item` |
| CEO duyệt, không sửa site; hết hạn | `lets a CEO approve without mutating the site and expires past the configured TTL` |
| Template khởi tạo vẫn draft | `keeps every WF01–WF15 instantiation as draft` |
| staff-client-scope | `hides other clients and rows with no client_id when scope is restricted` |
| Excel sai thì báo lỗi | `reports validation errors and does not return a bundle` |
| PDF và PPTX | `renders a PDF and a PPTX from the weekly report model` |
| Migration chỉ thêm | `is additive, transactional, and does not activate workflows` |

Chạy: `npx jest src/seo-agent/seo-agent.spec.ts src/automation-engine --watchman=false` trong `services/ptt-crm-api`.

## Mirror sang `seo_aeo` (Batch 3, phương án B)

Các trang `/seo/technical` và `/seo/reports` đọc `seo_aeo.*`, còn workflow ghi `public.seo_agent_*`. Sau mỗi `persist()` thành công phần ghi agent, `seo-aeo-mirror.util.ts` sao chép sang `seo_aeo` trong CÙNG transaction, bên trong SAVEPOINT riêng:

| Nguồn | Đích | Ghi chú |
| --- | --- | --- |
| `page_metrics` (chỉ `mobile`) | `seo_cwv_snapshots` | `source='pagespeed'`, `cwv_rating` từ `cwvRating()`, không ghi trùng `(customer_id, url, checked_at)` |
| `gsc` daily | `seo_gsc_daily_stats` | `query=''`, `page=''`, UPSERT theo UNIQUE `(customer_id, stat_date, query, page)`. KHÔNG mirror `gsc_queries` |
| issue `category='technical'` | `seo_technical_issues` | `open→detected`, `info→low`, chống trùng bằng cột `fingerprint` |

- Chỉ mirror khi `seo_agent_sites.customer_id` khác NULL.
- Mirror lỗi thì `ROLLBACK TO SAVEPOINT`, ghi log warn (chỉ loại dữ liệu và mã lỗi Postgres) và phần ghi chính vẫn COMMIT.
- Cần áp `deploy/sql/seo_aeo_agent_mirror.sql` (thêm cột `fingerprint` và unique index một phần, idempotent) TRƯỚC khi deploy mã. Chưa áp thì mirror issue bị bỏ qua kèm cảnh báo `pg_code=42703`, các mirror khác vẫn chạy.
- Backfill dữ liệu cũ: `DATABASE_URL=... npx ts-node --transpile-only scripts/backfill-seo-aeo-mirror.ts --dry-run` (mặc định, chạy trong transaction READ ONLY, chỉ in số dòng) rồi `--apply` khi đã được duyệt. Idempotent.
- `runGsc` gửi `dataState: 'all'` cho request theo ngày để lấy cả dữ liệu mới chưa chốt.

**Cảnh báo đếm đôi:** báo cáo cộng `SUM(clicks)` trên `seo_gsc_daily_stats`. Nếu connector Python (`ptt_seo/connectors/gsc_sync.py`) sau này ghi từng query vào bảng này, phải TẮT mirror GSC (bỏ nhánh `gsc` trong `mirrorPayloadToSeoAeo`) trước, nếu không mỗi click bị đếm hai lần.

## Giới hạn đã biết

- GSC dùng service account trong `SEO_GSC_SERVICE_ACCOUNT_JSON`. Email đó phải được thêm vào từng property.
- Embedding lưu JSONB, không bắt buộc pgvector.
- WF07 không tự gọi 14 workflow kia trong một lần chạy. Người dùng chạy từng template.
- WF12 thiếu khóa embedding thì gom cụm bằng Jaccard và ghi `method = lexical`. Khóa DataForSEO vẫn bắt buộc. Không bịa vector.
- Excel cột “Bật” không kích hoạt workflow.
- Chín suite Jest lỗi sẵn từ `8c67c289` không nằm trong đợt này.
