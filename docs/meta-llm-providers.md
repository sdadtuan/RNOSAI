# Nhà cung cấp LLM cho Content Agent

Chỉ Content Agent E3 đi qua lớp này. Các lời gọi `llm_gateway` khác vẫn dùng `default_transport` đóng. Cờ nhà cung cấp mặc định OFF. Không bật cờ và không deploy từ tài liệu này.

## Chọn nhà cung cấp

Thứ tự: tenant + tác vụ, rồi tenant, rồi mặc định hệ thống, rồi policy hiện có (`claude-sonnet-5-5` cho creative). Cache 30 giây, giống cờ.

Tác vụ trước mắt: `content_caption`, `content_reels`, `content_variants`.

Trang: `/crm/ceo/feature-flags/llm`. Ghi cần `admin_tenant` và `ceo_command:configure`, tenant mặc định, lý do, và gõ lại tên tác vụ. Danh sách model chỉ gồm model có trong `llm_model_prices`. Trang chỉ nói key có hay chưa.

## Cờ và key

| Cờ | Key | Process cần key |
|---|---|---|
| `PTT_META_AGENT_LLM_PROVIDER_ANTHROPIC_ENABLED` | `ANTHROPIC_API_KEY` | `ptt_meta.cr_api` để gọi model; `ptt-crm-api` để Nest cho bật cờ |
| `PTT_META_AGENT_LLM_PROVIDER_OPENAI_ENABLED` | `OPENAI_API_KEY` | cùng hai process |
| `PTT_META_AGENT_LLM_PROVIDER_GEMINI_ENABLED` | `GEMINI_API_KEY` | cùng hai process |
| `PTT_META_AGENT_LLM_PROVIDER_XAI_ENABLED` | `XAI_API_KEY` | cùng hai process |

Mỗi cờ chỉ có hiệu lực khi `PTT_META_AGENT_LLM_ENABLED` bật. Content E3 vẫn cần `PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED`.

Ba cờ chung `PTT_META_AGENT_LLM_ENABLED`, `PTT_META_AGENT_CONTENT_GENERATION_ENABLED` và `PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED` qua được bước kiểm tra key `secret:llm` trên trang quản lý cờ khi ít nhất một trong bốn biến `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY` có giá trị khác rỗng sau khi bỏ khoảng trắng đầu cuối. Cả bốn thiếu hoặc rỗng thì vẫn bị chặn với `LLM key chưa có`. Không cần bật cờ hãng trước `PTT_META_AGENT_LLM_ENABLED`. Các điều kiện khác (cờ cha, migration) giữ nguyên.

Mỗi cờ `PTT_META_AGENT_LLM_PROVIDER_*_ENABLED` vẫn cần đúng key của hãng đó và vẫn phụ thuộc `PTT_META_AGENT_LLM_ENABLED`. `PTT_META_AGENT_ASSET_GENERATION_ENABLED` không cần key LLM. Trang quản lý cờ chỉ kiểm tra `PTT_META_ASSET_PROVIDERS_FILE` (biến mà `ptt_meta/asset_generation/providers.py` dùng) có giá trị khác rỗng sau khi bỏ khoảng trắng trong môi trường của `ptt-crm-api`. Nest không mở file và không trả giá trị biến. Điều kiện migration, `PTT_META_ASSET_STORAGE_DIR` và `public_media_base_url` giữ nguyên. Mọi cờ vẫn mặc định OFF.

Có key của một hãng chỉ đủ để bật ba cờ chung. Để sinh nội dung bằng OpenAI, Gemini hoặc xAI, cần bật cờ của hãng đó và lưu lựa chọn cho từng tác vụ `content_caption`, `content_reels`, `content_variants` ở `/crm/ceo/feature-flags/llm`. Tác vụ chưa có lựa chọn, hoặc khi đọc lựa chọn bị lỗi, sẽ dùng policy `claude-sonnet-5-5` và cần cờ cùng key Anthropic.

### Hạ model khi gần chạm trần

Khi chi phí chạm `llm.cap_light_only_ratio` (90% trần), gateway không chuyển sang hãng khác.

- Anthropic vẫn hạ về `claude-haiku-5-5` như trước.
- OpenAI, Gemini và xAI: gateway chọn model rẻ nhất của cùng hãng trong `CATALOG_MODELS`. Model đó không được có giá input hoặc output cao hơn model hiện tại và phải rẻ hơn cho lời gọi này. Bằng giá thì lấy model đứng trước trong catalog. Không có model rẻ hơn thì giữ model hiện tại.
- Giá lấy từ `llm_model_prices`, đọc trong transaction có `app.tenant_id` trước khi khóa sổ chi phí. Đọc lỗi hoặc thiếu bảng thì dùng `SEED_PRICES` trong `ptt_meta/llm_provider_catalog.py`. Bảng giá seed chỉ dùng cho bước hạ model; model được chọn ban đầu vẫn phải có giá trong DB.
- Nếu chi phí ước tính của model ban đầu chạm 100% trần, gateway dừng với `cb-06` trước khi hạ model, giống Anthropic. Cách giữ và nhả chi phí không đổi.
- Dự phòng sang hãng khác khi gặp 429, 5xx, timeout hoặc lỗi mạng là cơ chế riêng và vẫn mặc định tắt.

Nếu dùng selection `scope = system`, process `ptt_meta.cr_api` cần `PTT_META_AGENT_DEFAULT_TENANT_ID`. Thiếu biến này thì bước mặc định hệ thống bị bỏ qua và chọn theo policy.

## Dự phòng

Mặc định tắt. Khi bật, chỉ chuyển nhà cung cấp nếu lỗi 429, 5xx, timeout hoặc mạng. Không chuyển khi 400, 401, phản hồi bị cắt, hoặc bị chặn nội dung. Sổ `meta_llm_spend.provider` và `content_generation_costs.provider` ghi hãng thực tế.

Model không có giá thì bị từ chối. Gateway giữ chi phí theo giá model được chọn.

## Tài liệu API

- Anthropic Messages: https://platform.claude.com/docs/en/api/messages
- Anthropic thinking: https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
- Claude Sonnet 5.5: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-5
- OpenAI Chat Completions: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/
- OpenAI reasoning: https://developers.openai.com/api/docs/guides/reasoning
- OpenAI models: https://developers.openai.com/api/docs/models
- OpenAI pricing: https://developers.openai.com/api/docs/pricing
- Gemini generateContent: https://aistudio.google.com/api-reference/generate-content/generate-content
- Gemini auth: https://aistudio.google.com/api-reference
- Gemini models: https://aistudio.google.com/docs/models
- Gemini thinking: https://aistudio.google.com/docs/thinking
- Gemini pricing: https://aistudio.google.com/docs/pricing
- xAI base URL: https://docs.grok.com/developers/rest-api-reference/inference
- xAI Responses: https://docs.grok.com/developers/rest-api-reference/inference/responses
- xAI reasoning: https://docs.grok.com/developers/model-capabilities/text/reasoning
- xAI models: https://docs.grok.com/developers/models
- xAI pricing: https://docs.grok.com/developers/pricing

Claude Sonnet 5.5 gửi `thinking.type=between_tools` và `output_config.effort=low`. OpenAI gửi `reasoning_effort=low` và `max_completion_tokens`. Gemini gửi `thinkingConfig.thinkingLevel=LOW` và `maxOutputTokens`. xAI gọi `POST https://api.grok.com/v1/responses` với `reasoning.effort=low`, `max_output_tokens`, và `store=false`.

Phản hồi bị cắt: Anthropic `stop_reason=max_tokens`, OpenAI `finish_reason=length`, Gemini `MAX_TOKENS` hoặc `CONTINUATION`, xAI `status=incomplete`. xAI `incomplete_details.reason=content_filter` trả `content_blocked`, không chuyển dự phòng.

## Thêm một hãng

1. Thêm transport trả đúng `ok`, `text`, `input_tokens`, `output_tokens`, `reason`.
2. Thêm tên vào `ptt_meta/llm_provider_catalog.py` và constraint SQL.
3. Thêm cờ mặc định OFF, phụ thuộc `PTT_META_AGENT_LLM_ENABLED`, vào Python, catalog TS, và `docs/meta-agent-flags.md`.
4. Thêm key vào `LLM_PROVIDER_KEYS` để Nest kiểm tra đúng key của hãng đó khi bật cờ. Key trong bảng này cũng tự được tính cho ba cờ chung.
5. Thêm giá model kèm `effective_on` và link trang giá chính thức. Không đoán tên model. Chép cùng giá vào `SEED_PRICES` trong `ptt_meta/llm_provider_catalog.py`.
6. Thêm host vào `tests/meta_agent_net_guard.py`.
7. Test mock: request, parse, cắt, 401, 429, 5xx, thiếu key.

## Quyền `rnosai_meta_app`

Migration không GRANT. Nếu role không phải owner:

```sql
GRANT SELECT, INSERT, UPDATE ON llm_provider_selections TO rnosai_meta_app;
GRANT SELECT, INSERT ON llm_provider_audit_log TO rnosai_meta_app;
GRANT SELECT ON llm_model_prices TO rnosai_meta_app;

SELECT has_table_privilege('rnosai_meta_app', 'llm_provider_selections', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'llm_provider_selections', 'INSERT');
SELECT has_table_privilege('rnosai_meta_app', 'llm_provider_selections', 'UPDATE');
SELECT has_table_privilege('rnosai_meta_app', 'llm_provider_audit_log', 'SELECT');
SELECT has_table_privilege('rnosai_meta_app', 'llm_provider_audit_log', 'INSERT');
SELECT has_table_privilege('rnosai_meta_app', 'llm_model_prices', 'SELECT');
```

Áp `docs/specs/2027-01-01-meta-llm-providers.sql`. Gỡ bằng file `.down.sql` cùng tên.
