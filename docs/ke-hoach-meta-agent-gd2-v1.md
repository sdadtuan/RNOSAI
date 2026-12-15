# Kế hoạch chi tiết GĐ2 – Đề xuất (Meta Ads AI Agent trên RNOSAI, v1)

| Mục | Nội dung |
|---|---|
| Dự án | Meta Ads AI Agent trong CRM RNOSAI (rs.pttads.vn), bán dạng SaaS nhiều tenant |
| Chủ dự án | Anh Trương Quốc Tuấn – CÔNG TY TNHH GIẢI PHÁP QUẢNG CÁO PTT |
| Giai đoạn | GĐ2 – Đề xuất. Mức tự chủ tối đa L1, có ghi shadow L2 (spec 9.1) |
| Tài liệu nguồn | `SPEC-Meta-Ads-AI-Agent-v2.6.md` (nguồn chuẩn), `ke-hoach-trien-khai-v1.md` (mục 2, 3.3, 5, 8, 10, 11), `prompt-cursor-GD0-GD1.md` (định dạng đợt), `html-templates-rnosai/TICH-HOP.md` (bộ mẫu giao diện) |
| Đầu vào code | 18 draft PR GĐ0–GĐ1 (#20, #21, #23–#38), nhánh cuối `feat/meta-agent-gd0-gd1-uiqa`, chưa deploy |
| File đi kèm | `prompt-cursor-GD2.md` (prompt theo đợt C0–C22 cho cloud agent) |
| Phiên bản | v1 – bản nháp chờ anh duyệt |
| Ngày lập | 15/12/2026 (UTC+7) |
| Trạng thái | Chưa có ngày, chưa có công sức tính bằng ngày người. Mốc ngày để **[chủ dự án điền]** |

## 0. Quy ước

- **Không tự đặt số.** Mọi ngưỡng là tham số. Giá trị chỉ lấy từ spec, ghi mục nguồn. Giá trị spec ghi "MĐ" là mặc định đề xuất, cần anh duyệt. Spec để `null` hoặc không nêu số thì kế hoạch để **chưa đặt** và đưa vào bảng câu hỏi (mục 19). Không ghi giá, chi phí, nhà cung cấp, ngày tháng.
- **Nguồn bên thứ ba** được ghi nhãn "(nguồn bên thứ ba, Phụ lục F)" đúng như spec. Ví dụ `learning.budget_change_significant_pct = 20` và `consecutive_breach.checks = 2`.
- **Không chọn AI.** Kế hoạch không chọn nhà cung cấp hay model văn bản, ảnh, video. Mục 16 chỉ liệt kê phương án spec nêu.
- **GĐ2 không ghi lên Meta.** Không có lệnh ghi nào tới Graph/Marketing API. Không tạo bản ghi nào trong `campaign_write_requests` (lý do ở mục 6.3).
- **LLM chỉ chạy sau cờ, mặc định OFF**, và chỉ khi tenant đã có trần chi phí do anh đặt (spec 3.11: tenant chưa đặt trần thì không bật tác vụ LLM).
- **Mã riêng của kế hoạch:** đợt `C0–C22` (đặt "C" để khỏi trùng B0–B16 của GĐ0–GĐ1 và CA1–CA3 của content), câu hỏi mới `Q-Nx`. Các mã MS-x, G-x, SO-x, RP-x dùng lại từ `ke-hoach-trien-khai-v1.md`.
- Cỡ tương đối S / M / L như kế hoạch tổng. Đội dev ước lượng lại sau khi anh chốt câu hỏi.

## 1. Mục tiêu GĐ2

Theo spec 9.1 và 4.6–4.7, GĐ2 đưa agent từ "chỉ đọc" (L0) lên "đề xuất" (L1):

1. **Đề xuất có cấu trúc, có dẫn chứng** (FR-6.2, FR-6.3): tạm dừng ad set/ad kém, xoay creative mệt, phân bổ ngân sách, các playbook dạng đề xuất. Mỗi đề xuất có phương pháp đo và mức tin cậy (FR-6.11).
2. **Policy Engine chạy chế độ đánh giá** (3.7, 4.9.3, T2.5): mọi đề xuất được chấm ALLOW_AUTO / REQUIRE_APPROVAL / DENY như thể sắp thực thi, nhưng không thực thi.
3. **Đo độ tin cậy của agent trước khi cho ghi:** shadow L2 (FR-7.4, FR-7.40), Trust Score (FR-7.33–7.35), backtest (FR-7.41–7.42). Đây là dữ liệu cho cổng L1 → L2 và GĐ2 → GĐ3 (9.3).
4. **Khung đa vai trò + Verifier đầy đủ + LLMGateway** (3.11, 3.14, FR-A.1–A.10): LLM bắt đầu từ GĐ2, chỉ để diễn giải và viết, sau cờ, có trần chi phí, mọi số qua Verifier.
5. **Chat READ** (M13) và **báo cáo dạng kể, báo cáo hiệu quả agent** (FR-3.12–3.14).
6. **Chuẩn bị GĐ4 sớm:** thu UTM đủ trường (T2.11), kiểm chiều dự án (T2.24).

KPI sản phẩm của GĐ2 (spec 8.1): tỷ lệ đề xuất được chấp nhận **≥ 60%** (spec ghi "cần anh xác nhận", câu 15).

## 2. Phạm vi

### 2.1 Trong phạm vi (T2.1–T2.25, spec 9.2)

| Nhóm | Việc | Mã spec |
|---|---|---|
| Recommendation engine | Bảng đề xuất + phản hồi, đưa `budget_recommend.py` vào, KPI chấp nhận; tạm dừng kém; điểm fatigue; phân bổ; mức tin cậy; mô hình độc lập đối chiếu tăng chi; PB-12/13/14 dạng đề xuất; creative theo lô; dự báo pacing | T2.1–T2.4, T2.13–T2.15, T2.25 |
| Policy Engine | Hàm thuần, `simulate_policy`, chế độ đánh giá, biết learning và đợt thay đổi | T2.5, T2.16 |
| Cấu hình | Mức tự chủ L0/L1, playbook, ghim đối tượng | T2.6 |
| Orchestrator + LLM | Agent Orchestrator cho Meta, LLMGateway (lọc PII, schema validator, budget-guard scope `customer`), LLM chỉ READ với nội dung không tin cậy, khung đa vai trò, Verifier đầy đủ, định tuyến model theo cấu hình, trần LLM theo tenant | T2.7, T2.17, T2.18 |
| Đo độ tin cậy | Shadow L2/L3, so shadow, Trust Score chế độ đánh giá, backtest | T2.8, T2.19–T2.21 |
| Audit và pre-flight | Audit đầy đủ AUD-xx + PDF + audit onboarding; pre-flight FR-10.10–10.15 trên đề xuất và nháp, AUD-29 | T2.9, T2.12 |
| Chat và báo cáo | Chat READ với tool Meta; bộ nhớ khách và xếp hạng; báo cáo dạng kể, báo cáo hiệu quả agent | T2.10, T2.22, T2.23 |
| Chuẩn bị GĐ4 | Thu UTM đủ trường; chiều dự án (kiểm schema, `meta_project_daily`) | T2.11, T2.24 |
| Giao diện | Màn hình ops-web theo bộ mẫu `html-templates-rnosai`; phần tóm tắt trên portal nếu tenant bật | FR-7.38, FR-12.3 |

### 2.2 Ngoài phạm vi GĐ2

- **Mọi lệnh ghi lên Meta:** đổi ngân sách, tạm dừng, bật, tạo nháp trên Meta, upload creative (GĐ3: T3.1–T3.19).
- ChangeRequest tổng quát, Temporal `ChangeRequestWorkflow`, kill switch K0–K5 thật, circuit breaker thật (trừ CB-06 trần LLM), rollback, tự áp dụng L2/L3 (GĐ3).
- CB-10, CB-11 chặn thật, cổng nâng mức tự động (T3.18). GĐ2 chỉ tính và hiển thị.
- Creative bandit (T3.19), holdout/Conversion Lift (T4.8), CPQL và doanh thu deal (T4.1–T4.7).
- Luồng content GĐC1 (TC.1–TC.6) là luồng **song song**, có kế hoạch đợt riêng sau khi anh chốt câu 45, 50, 51, 52, 55, 61 (xem mục 17). Kế hoạch này chỉ làm phần GĐC1 cần dùng chung: LLMGateway, vai trò, Verifier.
- Sinh ảnh/video (TC.3), đăng bài (GĐC2), comment/inbox (GĐC3), Mở bán SaaS (TS.x).
- Merge, deploy, chạy migration trên DB thật, bật cờ trên staging/production: chỉ anh làm, production chỉ sau khi anh gõ đúng "OK deploy".

## 3. Hiện trạng đầu vào (GĐ0–GĐ1, chưa deploy)

| Hạng mục | Đã có trên nhánh `feat/meta-agent-gd0-gd1-uiqa` |
|---|---|
| Nền | Multi-tenant + RLS (`tenant_scope.py`, cờ RLS), RBAC vai trò mẫu theo tenant, audit append-only băm chuỗi (`audit_log.py`), MetaGateway chỉ đọc + `meta_api_calls` + điểm quota (`gateway.py`), locale ad account |
| Dữ liệu | Insights cấp ad, sync bền (durable sync), đường nóng, sync cấu trúc + learning (`entity_sync.py`), sức khoẻ tài khoản, mùa vụ, chất lượng tín hiệu, nhật ký quyết định người (`human_decisions.py`), handoff |
| Báo cáo và cảnh báo | KPI, thông báo in-app + Zalo (outbox), digest ngày/tuần + Verifier code bản đầu (`digest_report.py`), audit AUD-x cơ bản (`audit_rules.py`), SAC chỉ đọc (`sac_audit.py`, `sac_policy.py`), Brand Kit/KB (`brand_kb.py`) |
| Migration | 18 cặp `docs/specs/2026-12-15-meta-agent-*.sql` + `.down.sql`, script `scripts/apply_pg_ddl_meta_agent_*.sh` |
| Cờ | 20 cờ `PTT_META_AGENT_*_ENABLED`, mặc định OFF, danh sách ở `docs/meta-agent-flags.md`. `PTT_META_GRAPH_VERSION` bắt buộc, không có mặc định |
| Giao diện | ops-web `/meta/agent/*`: audit, baseline, brand, digest, health, kpi, notifications, sac, seasonality, signal; `MetaAgentPageShell`, `AgentScreens.tsx`, `meta-agent.css` |
| Code AI có sẵn (sẽ dùng lại) | `ai-intelligence/orchestrator/` (agent.registry, orchestrator.engine, cron, plans), `ai-tools/tool.registry.ts`, `ai-llm.client.ts`, `budget-recommend.service.ts`, `ai-recommendations.repository.ts`, `ptt_meta/budget_recommend.py`, `ptt_meta/forecast.py` |
| Test baseline (main `029221a`) | pytest 82 failed có sẵn; Jest ptt-crm-api 37 failed có sẵn; Vitest ops-web 9 failed có sẵn (`docs/meta-agent-gd0-gd1-baseline.md`). C0 đo lại trên đầu nhánh uiqa |

## 4. Quyết định đã chốt (giữ nguyên trong GĐ2)

| Mã | Quyết định | Áp dụng ở GĐ2 |
|---|---|---|
| D1 | SaaS nhiều tenant | Mọi bảng mới có `tenant_id` + RLS; bộ nhớ, xếp hạng, Trust Score tính riêng theo tenant (FR-7.46) |
| D2 | Tự áp dụng tối đa ±10%, tenant chỉ được đặt thấp hơn | Policy Engine mô phỏng đúng trần này (AC-6 ở chế độ đánh giá). GĐ2 không tự áp dụng gì |
| D3 | Cảnh báo in-app CRM + Zalo | Thông báo đề xuất mới, handoff, CB-06 đi qua outbox có sẵn |
| D4 | Lead đạt chuẩn: điểm 80 trên CRM (còn mở "≥ 80" hay "= 80", câu 11) | GĐ2 chưa dùng CPQL; mô hình độc lập FR-6.12 dùng nhánh "chưa có dữ liệu CRM" |
| D5 | Doanh thu từ deal | GĐ4. GĐ2 không ghi `conversion_value` |
| D6 | Admin và Approver là vai trò mẫu; tenant cần ít nhất 1 Admin + 1 Approver trước khi bật ghi | GĐ2 dùng cho thao tác R4 (đổi policy): Approver + Admin, 2 người khác nhau (4.9.1, 4.9.2) |
| CA1–CA3 | Mức duyệt nội dung; quy tắc SLA CA3 (câu 47, 58) | Chỉ dùng ở GĐC1, không trong chuỗi C0–C22 |
| Câu 54 | Private reply luôn người bấm | Ngoài phạm vi GĐ2 |
| Kiến trúc | Lõi nằm trong RNOSAI; n8n chỉ là lớp thông báo tuỳ chọn, không giữ token ghi | Không có đường nào của GĐ2 đi qua n8n |

## 5. Cổng vào và cổng ra

### 5.1 Cổng vào G2: GĐ1 → GĐ2

Chia hai mức vì code có thể viết trước, còn bật trên production thì phải qua cổng đầy đủ.

**(a) Điều kiện để bắt đầu code C0 (đề xuất, anh quyết):**

| # | Điều kiện | Nguồn |
|---|---|---|
| a1 | Repo RNOSAI đã chuyển private, đã quét secret lịch sử, **đã xoay mọi khoá/token có thể đã lộ**, đã gỡ `database.db` và PDF khách | T0.1, RK-1, NFR-S.1; bài học RP-1 của kế hoạch tổng |
| a2 | 18 draft PR GĐ0–GĐ1 vẫn mở, nhánh `feat/meta-agent-gd0-gd1-uiqa` ổn định (không còn sửa UI-QA) | Kế hoạch này |
| a3 | Anh đồng ý bắt đầu GĐ2 song song với lúc chờ GĐ1 chạy thật | Câu Q-N1 |

**(b) Điều kiện để bật bất kỳ cờ GĐ2 nào trên production (cổng G2 theo spec 9.3 và MS-4):**

| # | Điều kiện | Nguồn |
|---|---|---|
| b1 | Như a1: repo private, khoá đã xoay | 9.3 "GĐ0 → GĐ1", G0 |
| b2 | GĐ0–GĐ1 đã merge và deploy (anh gõ "OK deploy"), `PTT_META_GRAPH_VERSION` hoặc `CRM_FACEBOOK_GRAPH_VERSION` đã đặt trên server, cờ GĐ1 đã bật theo thứ tự 8.2 của kế hoạch tổng | MS-3 |
| b3 | Trạng thái learning và sức khoẻ tài khoản đọc được (hoặc ghi rõ ad account không có trường) | 9.3 |
| b4 | Đường nóng chạy ổn **≥ 2 tuần**, không vượt quota kéo dài | 9.3 (MĐ) |
| b5 | AC-3 đạt trên **≥ 95%** cảnh báo Critical; độ chính xác cảnh báo **≥ 80%** | 9.3 (MĐ), 8.1 |
| b6 | Báo cáo ngày/tuần chạy đúng lịch **≥ 2 tuần** | 9.3 (MĐ) |
| b7 | Baseline thời gian làm báo cáo đã đo (T1.11) | MS-4 của kế hoạch tổng |
| b8 | Trước khi bật **bất kỳ cờ LLM nào**: anh đã chốt câu 9 và 42 (phương án model, có cho gửi dữ liệu đã bỏ PII ra nước ngoài không), câu 25 (vùng dữ liệu) và đã đặt `llm.tenant_daily_cap_usd` / `llm.tenant_monthly_cap_usd` cho tenant | G2 của kế hoạch tổng, 3.11, RP-2 |
| b9 | Phiếu SO-05 đã ký | Kế hoạch tổng 5.2 |

### 5.2 Mốc MS-5: GĐ2 chạy ở chế độ đánh giá (SO-06)

Recommendation engine L1 cho tenant PTT; Policy Engine chạy chế độ đánh giá trên mọi đề xuất; shadow L2 ghi đủ; Trust Score tính được; backtest chạy được bằng code production (AC-31); AC-29, AC-32 đạt (kế hoạch tổng 2.2).

### 5.3 Cổng ra G3: GĐ2 → GĐ3 (bật ghi, spec 9.3)

| # | Điều kiện | Đợt GĐ2 cung cấp bằng chứng |
|---|---|---|
| e1 | Bộ test bắt buộc NFR-R.5 xanh. Phần GĐ2 làm được: Policy Engine bảng ranh giới đủ mọi luật, test prompt injection. Phần còn lại (CR đồng thời, kill switch thật, rollback trên ad account thử) thuộc GĐ3 | C4, C15, C16 |
| e2 | AC-18–AC-24 đạt **ở chế độ đánh giá** (v2.2) | C4, C5, C6, C8, C15 |
| e3 | Pre-flight chạy trên mọi nháp | C8 |
| e4 | Checklist onboarding FR-15.6 đủ cho ad account được bật | GĐ1 (B11) + C9 |
| e5 | ChangeRequest tổng quát và kill switch đã triển khai; chỉ ad account nội bộ với cổng pilot | GĐ3 (không thuộc GĐ2) |
| e6 | Tenant bật ghi có ≥ 1 Admin tenant + ≥ 1 Approver (D6); token có `ads_management` | GĐ0 (B4) + vận hành |
| e7 | Phiếu SO-06 (MS-5) và SO-07 đã ký | Anh |

Cổng **L1 → L2** (theo ad account × loại hành động) cũng dùng dữ liệu GĐ2, nhưng chỉ mở ở GĐ3: L1 ≥ 4 tuần; ≥ 30 đề xuất loại đó được quyết định; tỷ lệ chấp nhận ≥ 60%; shadow L2 trùng quyết định người ≥ 80%; Trust Score đạt mọi ngưỡng FR-7.34; luật liên quan đã qua backtest FR-7.42; 0 vi phạm policy (9.3, MĐ).

## 6. Kiến trúc GĐ2

### 6.1 Luồng một vòng agent ở GĐ2

| Bước (4.7.2) | GĐ2 làm gì | Vai trò (3.14) | LLM? |
|---|---|---|---|
| 1. Quan sát | Kích hoạt sau sync nóng/lạnh hoặc sự kiện; chỉ chạy khi dữ liệu tươi (FR-7.5); ghi `meta_agent_runs` | Monitor | Không |
| 2. Chẩn đoán | Luật + thống kê (`anomaly.py`, `anomaly_stat.py`, `forecast.py`) tạo phát hiện có dẫn chứng (FR-7.6) | Analyst (phần code) | Tuỳ chọn, chỉ diễn giải, sau cờ |
| 3. Đề xuất | Playbook dạng đề xuất tính hành động bằng code, idempotency key (FR-7.7), ghi `meta_recommendations` | Analyst (phần code) | Không |
| 4. Kiểm policy | `simulate_policy` chạy đủ 13 bước 4.9.3, lưu `meta_policy_evaluations` | Policy Engine (code) | Không |
| 4b. Pre-flight | Đề xuất/nháp có nội dung chạy `meta-preflight` (FR-10.10–10.15) | Compliance (luật) | Không |
| 4c. Shadow | Nếu mức "shadow" của ad account là L2/L3: ghi "agent sẽ làm" vào `meta_shadow_actions` (FR-7.4), không thực thi | Orchestrator | Không |
| 5–8. Thực thi, xác minh, theo dõi, rollback | **Không có ở GĐ2.** Người tự làm trên Ads Manager nếu đồng ý; sync phát hiện thay đổi và ghi `meta_human_decisions` (GĐ1) | – | – |
| Diễn giải và báo cáo | Lời đề xuất, báo cáo dạng kể, chat: mẫu câu mặc định; LLM nếu cờ bật và có trần; mọi số qua Verifier (FR-A.6) | Reporter, Verifier | Tuỳ chọn |

### 6.2 Chia việc giữa Python và NestJS (đề xuất kỹ thuật, C0 xác nhận lại trên code)

- **Python `ptt_meta/` + `ptt_jobs`:** mọi phần tính toán tất định gần dữ liệu và job: recommendation engine, Policy Engine (một bản cài đặt duy nhất), pre-flight, audit, shadow, Trust Score, backtest, Verifier tính lại số. Lý do: Verifier, audit, digest, sync, human decisions của GĐ1 đều đã ở Python; backtest phải dùng **cùng code production** (FR-7.41).
- **NestJS `services/ptt-crm-api`:** API cho ops-web/portal, Agent Orchestrator plan Meta trong `ai-intelligence/orchestrator/`, LLMGateway bọc `ai-llm.client.ts`, tool registry (chat READ), budget-guard. NestJS **không viết lại** luật của Python; đọc kết quả từ bảng hoặc gọi job nội bộ.
- **Chạy job:** FR-7.14 cho chọn Temporal hoặc `ptt_jobs`. Đề xuất cho GĐ2: `ptt_jobs` + timer có sẵn (job một bước, không ghi Meta); Temporal giữ cho ChangeRequest ở GĐ3. Đây là đề xuất, anh duyệt (Q-N7).

### 6.3 Vì sao GĐ2 không tạo bản ghi `campaign_write_requests`

Spec 4.7.1 ghi L1 "tạo đề xuất và CR ở trạng thái chờ duyệt", FR-6.6 ghi "chấp nhận thì sinh CR". Nhưng:
- Bảng `campaign_write_requests` hiện có đường ghi thật `daily_budget` qua pilot (`PTT_META_CAMPAIGN_WRITE_PILOT*`, T3.9). Tạo bản ghi ở đây có nguy cơ đi vào workflow ghi hiện có.
- ChangeRequest tổng quát, state machine và kiểm policy trước thực thi là T3.1–T3.2 (GĐ3).

**Đề xuất cho GĐ2:** "Chấp nhận" ghi `meta_recommendation_feedback`, đổi trạng thái đề xuất sang `accepted_manual` và tạo việc cho người phụ trách tự làm trên Ads Manager. Sync phát hiện thay đổi, ghép với đề xuất (để đo FR-6.6 "kết quả sau 24–72 giờ" và Trust Score). Từ GĐ3, đề xuất được chấp nhận mới sinh CR. Anh xác nhận ở câu Q-N2.

### 6.4 Nguyên tắc an toàn xuyên suốt

- Không có tool WRITE nào trong tool registry của vai trò LLM (FR-A.1, AC-29). Executor chưa tồn tại ở GĐ2; C14 thêm kiểm tĩnh "không có đường gọi LLM từ Executor" để GĐ3 kế thừa.
- Nội dung ngoài (tên campaign/ad, nội dung ad, lý do từ chối, câu trả lời lead form, landing page) bọc là dữ liệu không tin cậy; phiên đó chỉ có tool READ, ghi `untrusted_input=true` (FR-9.31).
- Đề xuất của LLM không thành đề xuất trực tiếp: đi qua recommendation engine (code), rồi Policy (4.9.10). ID đối tượng phải thuộc ad account của đúng tenant (FR-9.32).
- PII không vào prompt, không vào log (4.9.11, NFR-S.5). Dữ liệu CRM vào agent chỉ ở dạng tổng hợp.
- LLM lỗi, quá thời gian, hết ngân sách → mẫu câu cố định; luật và playbook vẫn chạy (3.11, FR-A.5).
- Học từ phản hồi chỉ đổi thứ tự hiển thị; không đổi ngưỡng, policy, mức tự chủ (FR-6.8, FR-7.45, AC-32).

## 7. WBS: T2.x ↔ FR/AC ↔ module ↔ đợt

| Mã spec | Việc | FR / mục spec | AC | Module / vị trí code (9.2) | Đợt |
|---|---|---|---|---|---|
| T2.1 | `meta_recommendations` + `meta_recommendation_feedback`; đưa `budget_recommend.py` vào; KPI tỷ lệ chấp nhận | FR-6.1–6.9, 4.6.1, KPI 8.1 | 4.6 nghiệm thu, AC-2 | `ptt_meta/budget_recommend.py`, `budget-recommend.service.ts`, `ai-recommendations.repository.ts` | C1 |
| T2.2 | Đề xuất tạm dừng ad set/ad kém (PB-02 dạng đề xuất) | 4.6.4, PB-02 | – | `ptt_meta` mới | C2 |
| T2.3 | Điểm creative fatigue cấp ad | 4.6.2, PB-03, AUD-14, AUD-16 | – | `daily_performance` cấp ad | C2 |
| T2.4 | Phân bổ ngân sách (đề xuất gộp) | 4.6.3, FR-6.27 (nhánh CPL/CPA), FR-6.29, PB-04 | AC-6 (đánh giá) | `ptt_meta` mới | C3 |
| T2.5 | Policy Engine hàm thuần + `simulate_policy`, chế độ đánh giá | 3.7, 4.9.1–4.9.6, 4.9.3 | AC-2, AC-6 (đánh giá), NFR-R.5 (phần Policy) | Module mới `meta-policy` (khác `policy/policy.engine.ts` presales) | C4 |
| T2.6 | Cấu hình mức tự chủ L0/L1, playbook, ghim | 4.7.1, FR-7.1, FR-7.2, FR-7.20 | AC-9 (phần ghim) | `meta_ad_account_settings`, `meta_playbooks`, `meta_object_pins` | C7 |
| T2.7 | Orchestrator Meta; LLMGateway: lọc PII, schema validator, budget-guard scope `customer` | 3.6, 3.11, 4.9.11 | AC-12 | `ai-intelligence/orchestrator/`, `ai-llm.client.ts`, `budget-guard.util.ts` | C10 (orchestrator, không LLM), C15 (LLM) |
| T2.8 | Shadow L2/L3: ghi hành động dự kiến | FR-7.4 | 4.7.7 nghiệm thu "shadow ghi đủ" | `meta_agent_runs`, `meta_shadow_actions` | C10 |
| T2.9 | Audit đầy đủ AUD-xx, báo cáo audit PDF, audit onboarding | 4.5, Phụ lục C, PB-10 | AC-10 | `meta-audit` (`audit_rules.py`) | C9 |
| T2.10 | Chat READ với tool Meta | 4.13 FR-13.1–13.4, 6.1 | AC-12, AC-24 | `ai-tools/tool.registry.ts` | C16 |
| T2.11 | Thu UTM đủ trường, chuẩn UTM cho creative mới | FR-11.3, FR-11.4 | – | `crm_leads`, `webhook-lead.mapper.ts` | C18 |
| T2.12 | Pre-flight FR-10.10–10.15 trên đề xuất và nháp; AUD-29 định kỳ | 4.10.1 | AC-19 | Module mới `meta-preflight` | C8 |
| T2.13 | Mức tin cậy và phương pháp đo cho đề xuất | FR-6.11, Phụ lục A `causality` | AC-27 (phần nhãn) | Recommendation engine | C1 |
| T2.14 | Mô hình độc lập đối chiếu đề xuất tăng chi | FR-6.12, CB-09 | AC-23 (đánh giá) | Recommendation engine | C6 |
| T2.15 | PB-12, PB-13, PB-14 dạng đề xuất; creative theo lô | 4.6.5, FR-6.10, FR-7.28, FR-7.29 | – | `meta_playbooks` | C5 |
| T2.16 | Đề xuất biết learning, xếp vào đợt (đánh giá) | FR-7.24–7.27, FR-7.30 | AC-18 (đánh giá) | Policy Engine (`simulate_policy`) | C5 |
| T2.17 | LLM chỉ READ với nội dung không tin cậy, allowlist hành động | FR-9.31, FR-9.32, 4.9.10 | AC-12, AC-24 | `tool.registry.ts`, LLMGateway | C15 |
| T2.18 | Khung đa vai trò, allowlist tool theo vai trò, Verifier cho đề xuất/báo cáo/chat, định tuyến model theo cấu hình, trần LLM theo tenant | 3.14, FR-A.1–A.10, CB-06 | AC-29 | `orchestrator/`, `ai-tools/`, LLMGateway | C14 (code), C15 (LLM) |
| T2.19 | Trust Score chế độ đánh giá, hiển thị ops-web | FR-7.33–7.38 | AC-30 (phần tính) | `ptt_meta/`, ops-web | C11 |
| T2.20 | So shadow với quyết định người | FR-7.40 | – (điều kiện cổng L1 → L2) | `ptt_meta/`, ops-web | C10 |
| T2.21 | Khung backtest dùng code production | FR-7.41, FR-7.42 | AC-31 | `ptt_meta/`, `ptt_jobs` | C12 |
| T2.22 | Bộ nhớ khách mở rộng, xếp hạng chỉ theo thứ tự | FR-7.43–7.47 | AC-32 | NestJS, `ptt_meta/` | C13 |
| T2.23 | Báo cáo dạng kể, báo cáo hiệu quả agent | FR-3.12–3.14 | AC-25, AC-33 | `report_schedule.py`, portal-web | C17 |
| T2.24 | Chiều dự án: kiểm schema `re_project_id`, `hub_campaign_map`; `meta_project_daily`; báo cáo FR-3.11 | FR-3.11, FR-11.13–11.15 | – | `ptt_agency/`, NestJS, migration | C18 (bảng chỉ làm khi câu 43 đã chốt) |
| T2.25 | Dự báo pacing tháng | FR-6.28 | – | `forecast.py`, ops-web | C3 |
| (UI) | Màn hình GĐ2 theo bộ mẫu, Playwright | TICH-HOP.md, quy tắc UI-QA | AC-5, AC-15 (giao diện) | ops-web, portal-web | C19–C22 |

## 8. Đợt C0–C22

Mỗi đợt là **một draft PR xếp chồng** lên nhánh đợt trước: C0 tách từ `feat/meta-agent-gd0-gd1-uiqa`, C<n> tách từ nhánh C<n−1>. Tên nhánh `feat/meta-agent-gd2-c<n>`. Không merge, không push lên main, không force-push. Sửa lỗi do anh/Grok Bot review đợt trước nằm ở **commit đầu tiên của đợt sau**. Mỗi đợt mục tiêu ≤ khoảng 600 dòng thay đổi (không tính test/fixture); lớn hơn thì đề xuất tách trước.

### 8.1 Bảng tóm tắt

| Đợt | Tên | Mã spec | Phụ thuộc | Cờ chính | Câu hỏi chặn | Cỡ |
|---|---|---|---|---|---|---|
| C0 | Chuẩn bị GĐ2, baseline, khảo sát code | – | GĐ1 xong | Khai báo tên cờ GĐ2 | – | S |
| C1 | Nền đề xuất: bảng, phản hồi, `budget_recommend.py`, mức tin cậy, KPI chấp nhận | T2.1, T2.13 | C0 | `RECOMMENDATIONS` | Q-N2, Q-N3 (không chặn code) | M |
| C2 | Đề xuất tạm dừng kém (PB-02) và điểm fatigue (PB-03) | T2.2, T2.3 | C1 | `RECOMMENDATIONS` | Q-N4 | M |
| C3 | Phân bổ ngân sách (PB-04) và dự báo pacing tháng | T2.4, T2.25 | C1 | `RECOMMENDATIONS`, `PACING_FORECAST` | Q-N5 (pacing) | M |
| C4 | Policy Engine hàm thuần + `simulate_policy` + `meta_policies` | T2.5 | C1 | `POLICY_SIM` | Câu 2, 3, 22 (không chặn code) | L |
| C5 | Đề xuất biết learning, đợt thay đổi, PB-12/13/14, creative theo lô | T2.16, T2.15 | C4 | `POLICY_SIM`, `RECOMMENDATIONS` | Câu 26, 27, 28, 33 (không chặn code) | M |
| C6 | Mô hình độc lập đối chiếu tăng chi, guard tăng chi (CB-09 đánh giá) | T2.14 | C4 | `POLICY_SIM` | Q-N6 | M |
| C7 | Mức tự chủ L0/L1, cấu hình playbook, ghim; R4 hai người cho đổi policy | T2.6 | C4 | `AUTONOMY_CONFIG` | Câu 5 (không chặn code) | M |
| C8 | Pre-flight trên đề xuất và nháp, AUD-29 | T2.12 | C4 | `PREFLIGHT` | **Câu 29**, 36 (dữ liệu) | L |
| C9 | Audit đầy đủ, báo cáo audit PDF, audit onboarding (PB-10) | T2.9 | C1 | `AUDIT_FULL` | Q-N8 | L |
| C10 | Vòng agent (orchestrator không LLM), shadow L2/L3, so shadow | T2.7 (phần code), T2.8, T2.20 | C4, C7 | `AGENT_LOOP`, `SHADOW` | Câu 41 (ngưỡng đạt) | L |
| C11 | Trust Score chế độ đánh giá, CB-11 chỉ đánh dấu | T2.19 | C10 | `TRUST_SCORE` | **Câu 41** (ngưỡng đạt) | M |
| C12 | Khung backtest dùng code production | T2.21 | C4, C5 | `BACKTEST` | **Câu 41** (ngưỡng, số ngày lịch sử) | L |
| C13 | Bộ nhớ khách, xếp hạng chỉ theo thứ tự | T2.22 | C1 | `CLIENT_MEMORY` | Câu 17 (thời hạn lưu) | M |
| C14 | Khung đa vai trò, allowlist tool theo vai trò, Verifier đầy đủ (code) | T2.18 (phần code) | C10 | `AGENT_ROLES` | – | L |
| C15 | LLMGateway: PII, nội dung không tin cậy, schema, định tuyến model theo cấu hình, trần chi phí, CB-06 (mock) | T2.7 (LLM), T2.17, T2.18 (LLM) | C14 | `LLM` (+ cấu hình tenant) | **Câu 9, 42, 25** chặn **bật**, không chặn code | L |
| C16 | Chat READ với tool Meta | T2.10 | C15 | `CHAT` | Câu 9, 42 (bật) | M |
| C17 | Báo cáo dạng kể, báo cáo hiệu quả agent | T2.23 | C11, C14 | `NARRATIVE_REPORT` | Câu 20 (portal) | M |
| C18 | Thu UTM đủ trường; kiểm chiều dự án (bảng khi câu 43 đã chốt) | T2.11, T2.24 | C0 | `UTM_CAPTURE`, `PROJECT_DIM` | **Câu 43** (phần bảng và báo cáo dự án) | M |
| C19 | Giao diện 1: Đề xuất & hành động, Hàng duyệt | UI | C1–C7 | `NEXT_PUBLIC_…` + cờ backend | Câu 12 của danh sách GĐ1 (route, quyền) | L |
| C20 | Giao diện 2: Cài đặt tenant (tự chủ, playbook, ghim, tham số, vai trò, LLM), pre-flight, audit | UI | C7–C9, C14, C15 | như trên | như trên | L |
| C21 | Giao diện 3: Trust/shadow/backtest, sức khoẻ agent, chat, bộ nhớ, báo cáo, portal tóm tắt | UI | C10–C17 | như trên | Câu 20 | L |
| C22 | UI-QA toàn bộ GĐ2 bằng Playwright, ảnh chụp, đối chiếu RNOSAI | UI-QA | C19–C21 | – | – | M |

Ghi chú: tên cờ đầy đủ có dạng `PTT_META_AGENT_<TÊN>_ENABLED` (mục 10). "Câu n" là câu hỏi mở 10.2.2 của spec; "Q-Nn" là câu mới của kế hoạch này (mục 19).

### 8.2 Chi tiết từng đợt

**C0 – Chuẩn bị (không đổi hành vi)**
- Tạo nhánh `feat/meta-agent-gd2-c0` từ `feat/meta-agent-gd0-gd1-uiqa`. Đo lại baseline trên đầu nhánh uiqa (pytest, Jest, Vitest, tsc) vào `docs/meta-agent-gd2-baseline.md`; xác nhận 82 failed pytest vẫn đúng danh sách cũ.
- Khai báo tên mọi cờ GĐ2 (mục 10) trong module cờ Python và NestJS, mặc định OFF, cập nhật `docs/meta-agent-flags.md` (thêm dòng, không sửa dòng GĐ1).
- Mở rộng tiện ích chặn mạng trong test sang **host LLM** (mọi provider cấu hình được) bên cạnh Meta/Zalo. Thêm LLM giả (mock client) trả phản hồi ghi sẵn.
- Bộ nạp tham số policy từ Phụ lục A: giữ nguyên `null`, không tự điền; kèm nguồn mục spec.
- Khảo sát code và ghi vào baseline: `budget_recommend.py`, `budget-recommend.service.ts`, `ai-recommendations.repository.ts` (có dùng lại bảng cũ được không), `orchestrator/`, `tool.registry.ts`, `ai-llm.client.ts`, `budget-guard.util.ts`, `policy/policy.engine.ts` (presales, không đụng), luật AUD đã có trong `audit_rules.py`, bảng `meta_verifier_results` hiện có. Xác nhận lại chia Python/NestJS ở 6.2 hoặc ghi lý do khác.
- Xong khi: cờ đọc được, mặc định OFF, có test; test cũ không đổi so baseline; draft PR mở.

**C1 – Nền đề xuất (T2.1, T2.13)**
- Migration `gd2-recommendations`: `meta_recommendations` và `meta_recommendation_feedback`. RLS theo tenant. Đưa `budget_recommend.py` (FR-6.1) thành một nguồn, giữ hành vi cũ khi cờ tắt. Điều kiện dữ liệu tối thiểu (FR-6.4) là tham số; spec không nêu số thì chưa đặt (Q-N3). Hết hạn MĐ 24 giờ hoặc khi dữ liệu đổi (FR-6.9). Mức tin cậy (FR-6.11) tính bằng code; so trước/sau luôn "thấp" + nhãn "chỉ báo yếu". Ngưỡng cỡ mẫu chưa đặt thì mọi đề xuất ghi "thấp". "Chấp nhận" chỉ ghi phản hồi và tạo việc làm tay (6.3), không tạo `campaign_write_requests`. KPI tỷ lệ chấp nhận theo tuần, loại, khách, playbook (FR-6.7). API NestJS đọc và phản hồi. Chưa có giao diện (C19).
- Xong khi: test idempotency, hết hạn, "chỉ báo yếu", RLS, không có bản ghi trong `campaign_write_requests`; cờ tắt thì `budget_recommend` cũ y hệt.

**C2 – Tạm dừng kém và fatigue (T2.2, T2.3)**
- PB-02: chi ≥ `PB-02.spend_multiple_of_target_cpl` (MĐ 2) × CPL/CPA mục tiêu, 0 kết quả, qua `min_hours_since_start` (MĐ 24); không đề xuất tạm dừng ad set cuối (`skip_last_active_adset` MĐ true); không đụng đối tượng ghim. Hệ số `m` chưa đặt thì nhánh đó tắt (Q-N4).
- Điểm fatigue 0–100: tần suất 7 ngày > 3,0 audience lạnh; `frequency_7d_warm` chưa đặt; CTR giảm > 25% so đỉnh 3 ngày đầu (nguồn bên thứ ba); tối thiểu 5.000 impressions; ngưỡng điểm 70. Trọng số và "N ngày" chưa đặt thì chỉ dùng tín hiệu có ngưỡng. Quy tắc lạnh/ấm theo tenant. Tạm dừng ad mệt khi ad set còn ≥ 1 ad tốt.
- Xong khi: fixture dương/âm; ad set cuối không bị đề xuất; tham số chưa đặt thì nhánh không chạy.

**C3 – Phân bổ ngân sách và pacing (T2.4, T2.25)**
- PB-04 đề xuất gộp theo nhánh (3) CPL/CPA của FR-6.27. Tổng ngân sách không đổi. Mục > 10%/ngày gắn "cần duyệt" (D2). `min_results_per_adset` MĐ 5; `max_objects_per_request` MĐ 10; `max_budget_shift_pct_per_day` MĐ 30. Bỏ learning, vừa sửa, bị ghim. Không phân bổ giữa ad account khác tiền tệ.
- Pacing FR-6.28 dựa `forecast.py`. `allocation.pacing_alert_pct` chưa đặt thì chỉ hiển thị, không cảnh báo (Q-N5).
- Xong khi: tổng ngân sách bảo toàn; mục > 10% gắn "cần duyệt"; tiền tệ theo ad account (AC-13).

**C4 – Policy Engine (T2.5)**
- Module `meta-policy` Python, hàm thuần. Output ALLOW_AUTO / REQUIRE_APPROVAL(R2|R3|R4) / DENY kèm PASS/FAIL/WARN từng bước 1–13 của 4.9.3. Ma trận R0–R4, trần D2 10% cộng dồn 24 giờ, `never_auto`, hành động ngoài ma trận → DENY. Kill switch, breaker ghi, quota ghi chưa có → WARN "chưa triển khai (GĐ3)", không giả PASS. `autonomy.max_level` = L1 nên không tự áp dụng. Kết quả "nếu là L2" chỉ cho shadow (C10). `meta_policies` và `meta_policy_evaluations` thêm `recommendation_id` nullable và stage `simulate`.
- Xong khi: bảng ranh giới gồm ví dụ 4.9.2 (8% và đúng 10% tự áp dụng được ở L2; 10,01% cần duyệt; tăng 15% R2; tăng 25% R3; giảm 15%/40% R2; giảm 60% R3; cộng dồn vượt 10% cần duyệt; vi phạm trần cứng DENY). Mọi FAIL có giải thích tiếng Việt (AC-2). Tenant đặt trần > 10% bị từ chối.

**C5 – Learning, đợt thay đổi, PB-12/13/14, creative theo lô (T2.16, T2.15)**
- LEARNING hoặc cooldown MĐ 7 ngày thì không đề xuất tối ưu, trừ PB-01, PB-07, AUD-27, vượt trần cứng. UNKNOWN coi như đang học. `learning.budget_change_significant_pct` MĐ 20 (nguồn bên thứ ba). `meta_change_batches` mô phỏng, tối đa MĐ 2 đợt/tuần, ngày ưu tiên MĐ TUE, FRI. PB-12, PB-13 (30% / 2 lần, nguồn bên thứ ba, `auto_pause` false), PB-14 (bậc ≤ 10%, cách ≥ 3 ngày, mặc định tắt), creative theo lô ≤ 1 lô / `window_days` MĐ 7.
- Xong khi: AC-18 ở chế độ đánh giá.

**C6 – Mô hình độc lập và guard tăng chi (T2.14)**
- FR-6.12: tăng chi đối chiếu mô hình độc lập. GĐ2 dùng nhánh CPA so mục tiêu và đường cong lợi suất giảm dần. Phương pháp và mức lệch chưa đặt thì mọi tăng chi "cần người duyệt" (Q-N6). `spend_increase_guard`: 3 lần, 14 ngày, tổng 30%, bắt buộc mô hình độc lập. CB-09 chỉ đánh dấu. Không dùng nguyên đề xuất ngân sách của Meta.
- Xong khi: AC-23 ở chế độ đánh giá.

**C7 – Mức tự chủ, playbook, ghim (T2.6)**
- L0/L1 thật; L2/L3 chỉ là mức shadow. Lên L1 cần KPI, dữ liệu tươi, audit onboarding. Nâng cần Admin. Hạ có hiệu lực ngay. Đổi policy là R4: Approver + Admin, hai người khác nhau. Tenant không đặt được trên 10%.
- Xong khi: hạ mức tức thì; nâng cần Admin; một người không đủ R4; đặt 12% bị từ chối; ghim chặn đề xuất; RLS.

**C8 – Pre-flight (T2.12)**
- FR-10.10–10.15. Từ điển tạo rỗng, không seed. Ngành hạn chế để cấu hình. SAC dùng `sac_policy.py`. Landing: timeout MĐ 10, khớp từ khoá MĐ 30, chỉ HTTPS, chặn IP nội bộ, không theo chuyển hướng lạ (FR-9.34). Luật mới mặc định WARN. AUD-29 định kỳ. BLOCK thì "không được tạo CR"; WARN thì "cần người duyệt".
- Xong khi: AC-19; từ điển rỗng thì "chưa cấu hình"; test chặn IP nội bộ.

**C9 – Audit đầy đủ (T2.9)**
- Luật còn lại: AUD-03, 06, 07, 09, 10, 11, 15, 17, 22. AUD-24 là GĐ4. AUD-33, 34 là content. AUD-29 ở C8. Ngưỡng không có trong Phụ lục A → null, luật báo "chưa cấu hình". PDF theo Phụ lục C bằng `report_export.py`, không PII. PB-10 audit onboarding.
- Xong khi: AC-10; PDF không PII; cờ tắt thì chỉ luật GĐ1.

**C10 – Vòng agent, shadow, so shadow (T2.7 phần code, T2.8, T2.20)**
- `ptt_jobs` + timer trừ khi C0 đề xuất khác và được duyệt. Plan Meta dùng cờ riêng. Chống trùng 3 lớp FR-7.15. Tối đa MĐ 5 phút (FR-7.16). Handoff qua `handoff.py`. `meta_agent_runs`, `meta_playbook_runs`, `meta_shadow_actions`. So shadow trong `match_window_hours` MĐ 24. `min_agreement_rate` null → "chưa có ngưỡng".
- Xong khi: hai vòng đồng thời không trùng; vòng quá hạn bị huỷ; ghép shadow đúng; không có lệnh ghi Meta, không có CR.

**C11 – Trust Score (T2.19)**
- Tính hằng ngày theo ad account × loại hành động (FR-7.33). Cửa sổ MĐ 28 ngày. `min_decisions` MĐ 30. Ngưỡng còn lại null. Thành phần (b) luôn "chỉ báo yếu". CB-11 chỉ đánh dấu. Không nâng mức tự động.
- Xong khi: AC-30 phần tính; ngưỡng null thì "chưa có ngưỡng, không đủ điều kiện nâng".

**C12 – Backtest (T2.21)**
- Chạy bằng cùng hàm production, có seed và `code_version`. `allow_cap_violations` = 0. Ngưỡng null → "không đạt".
- Xong khi: AC-31 hai lần cùng seed giống hệt; import đúng hàm production; luật chưa backtest đạt không được gắn "đủ điều kiện L2+".

**C13 – Bộ nhớ khách và xếp hạng (T2.22)**
- Mở rộng `meta_client_context`. `memory.retention_days` null. Xếp hạng chỉ đổi thứ tự, riêng từng tenant. LLM chỉ đọc.
- Xong khi: AC-32.

**C14 – Khung đa vai trò và Verifier đầy đủ (T2.18 phần code)**
- Bảy vai trò. Allowlist tool. Executor không có tool ở GĐ2. Verifier FR-A.6: số đếm 0, tiền 0, tỷ lệ theo làm tròn hiển thị. Lệch hoặc không truy được nguồn → chặn, mẫu câu.
- Xong khi: AC-29; Executor không gọi LLM; vai trò LLM không có tool WRITE; tắt LLM thì Monitor, Compliance luật, Verifier vẫn chạy.

**C15 – LLMGateway (T2.7 LLM, T2.17, T2.18 LLM)**
- Provider/model chỉ từ cấu hình. Chưa cấu hình → mẫu câu. Không đổi mặc định AI có sẵn. Không bật `PTT_AI_ORCHESTRATOR_ENABLED` toàn cục. Trần null = không gọi. CB-06 khi chạm trần. Test dùng LLM giả.
- Xong khi: AC-12, AC-24; trần mở CB-06; model chưa cấu hình → mẫu câu; không có lời gọi mạng thật.

**C16 – Chat READ (T2.10)**
- Tool READ theo spec 6.1. Phạm vi tenant và client scope. "Chuẩn bị đề xuất" chỉ tạo bản nháp, người xác nhận thì vào engine C1. Không tạo CR.
- Xong khi: khách A không đọc khách B; chuỗi tấn công không tạo đề xuất; cờ tắt thì không có endpoint.

**C17 – Báo cáo dạng kể và hiệu quả agent (T2.23)**
- Bốn phần what_changed, why, result, next_step. Mặc định mẫu câu. Không câu nhân quả khi chưa có holdout. Portal chỉ khi tenant bật.
- Xong khi: AC-33, AC-25.

**C18 – UTM và chiều dự án (T2.11, T2.24)**
- Cột nullable `utm_source`, `utm_medium`, `utm_content`, `utm_term` trên `crm_leads`. Cờ tắt thì mapper y hệt. Chiều dự án chỉ kiểm schema. `meta_project_daily` chỉ khi câu 43 đã chốt.
- Xong khi: cờ tắt mapper không đổi; cột nullable; up → down → up.

**C19 – Giao diện 1**
- `/meta/agent/recommendations` và `/meta/agent/approvals` theo bộ mẫu. Chữ "đề xuất, chưa thực thi". CR/CA trống "Có từ GĐ3/GĐC1".

**C20 – Giao diện 2**
- `/meta/agent/settings` các tab Mức tự chủ, Playbook, Ghim, Tham số, Vai trò, LLM. Không có ô chọn model. `/meta/agent/preflight`. Trang audit GĐ1 thêm luật và nút PDF.

**C21 – Giao diện 3**
- Route đề xuất, cần anh duyệt: `/meta/agent/trust`, `/shadow`, `/backtest`, `/agent-health`, `/chat`, `/memory`; báo cáo và thẻ dashboard; portal tóm tắt khi tenant bật.

**C22 – UI-QA**
- Playwright mọi trang GĐ2 ở 1440 và 390. Ảnh so với trang CRM đã tải xong.

### 8.3 Sơ đồ phụ thuộc

```mermaid
flowchart LR
  C0 --> C1
  C1 --> C2
  C1 --> C3
  C1 --> C4
  C1 --> C9
  C1 --> C13
  C4 --> C5
  C4 --> C6
  C4 --> C7
  C4 --> C8
  C4 --> C10
  C7 --> C10
  C10 --> C11
  C5 --> C12
  C10 --> C14
  C14 --> C15
  C15 --> C16
  C11 --> C17
  C14 --> C17
  C0 --> C18
  C17 --> C19
  C19 --> C20
  C20 --> C21
  C21 --> C22
```

Vì quy tắc "tuần tự, xếp chồng", thứ tự chạy thực tế là C0 → C1 → … → C22. Sơ đồ chỉ cho biết đợt nào có thể đổi chỗ nếu anh muốn.

## 9. Mô hình dữ liệu và migration

Quy ước theo GĐ1: SQL ở `docs/specs/<ngày>-meta-agent-gd2-<tên>.sql` và `.down.sql`, script `scripts/apply_pg_ddl_meta_agent_gd2_<tên>.sh` (có `--down`). Chỉ thêm. Idempotent. Mọi bảng mới có `tenant_id NOT NULL` + RLS + FORCE ROW LEVEL SECURITY. Test up → down → up trên DB test. Không chạy trên DB thật.

| Migration | Đợt | Bảng / cột | Ghi chú |
|---|---|---|---|
| `gd2-recommendations` | C1 | `meta_recommendations`, `meta_recommendation_feedback` | Trạng thái thêm `accepted_manual`. C0: không dùng lại `ai_recommendations` |
| `gd2-policy` | C4 | `meta_policies`, `meta_policy_evaluations` | Thêm `recommendation_id` nullable và stage `simulate` |
| `gd2-learning-batches` | C5 | `meta_change_batches` | GĐ2 dùng `recommendation_ids` và status `simulated` |
| `gd2-autonomy` | C7 | `meta_playbooks`, `meta_object_pins`; cột mức tự chủ | Lịch sử đổi mức qua audit log |
| `gd2-preflight` | C8 | `meta_preflight_checks`, `meta_preflight_dictionaries` | Từ điển rỗng khi tạo |
| `gd2-audit-full` | C9 | Chỉ khi cần | C0 kiểm bảng audit GĐ1 trước |
| `gd2-agent-runs` | C10 | `meta_agent_runs`, `meta_playbook_runs`, `meta_shadow_actions` | `cr_ids` để trống ở GĐ2 |
| `gd2-trust` | C11 | `meta_trust_scores` | Cỡ mẫu từng thành phần và cờ "chỉ báo yếu" |
| `gd2-backtest` | C12 | `meta_backtest_runs` | Thêm seed, code_version |
| `gd2-memory` | C13 | Cột `meta_client_context`; `meta_recommendation_rank_features` | Không PII |
| `gd2-roles` | C14 | `meta_agent_role_runs`; cột `meta_verifier_results` nếu thiếu | Input/output đã che PII |
| `gd2-utm` | C18 | Cột nullable trong `crm_leads` | Chỉ thêm cột nullable |
| `gd2-project-daily` | C18 (sau câu 43) | `meta_project_daily` | `qualified`, `revenue` để trống tới GĐ4 |

Không tạo ở GĐ2: `change_request_items`, `meta_kill_switches`, `meta_circuit_breakers`, `meta_change_verifications`, `meta_experiments` mở rộng, `meta_creative_bandit_state`.

## 10. Cờ (feature flag)

Tất cả mặc định **OFF**, khai ở C0. Không ghi giá trị bật vào `.env` commit.

| Cờ | Đợt | Khi tắt |
|---|---|---|
| `PTT_META_AGENT_RECOMMENDATIONS_ENABLED` | C1–C3, C5 | `budget_recommend` cũ y hệt |
| `PTT_META_AGENT_PACING_FORECAST_ENABLED` | C3 | Không tính |
| `PTT_META_AGENT_POLICY_SIM_ENABLED` | C4–C6 | Đề xuất ghi "chưa đánh giá policy" |
| `PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED` | C7 | Mọi ad account ở L0 |
| `PTT_META_AGENT_PREFLIGHT_ENABLED` | C8 | Không chạy, không tải landing page |
| `PTT_META_AGENT_AUDIT_FULL_ENABLED` | C9 | Chỉ luật GĐ1 |
| `PTT_META_AGENT_AGENT_LOOP_ENABLED` | C10 | Không chạy vòng |
| `PTT_META_AGENT_SHADOW_ENABLED` | C10 | Không ghi |
| `PTT_META_AGENT_TRUST_SCORE_ENABLED` | C11 | Không tính |
| `PTT_META_AGENT_BACKTEST_ENABLED` | C12 | Không chạy |
| `PTT_META_AGENT_CLIENT_MEMORY_ENABLED` | C13 | Thứ tự mặc định theo thời gian |
| `PTT_META_AGENT_AGENT_ROLES_ENABLED` | C14 | Đầu ra GĐ1 giữ Verifier bản đầu |
| `PTT_META_AGENT_LLM_ENABLED` | C15 | Không có lời gọi LLM; dùng mẫu câu |
| `PTT_META_AGENT_CHAT_ENABLED` | C16 | Không có endpoint chat Meta |
| `PTT_META_AGENT_NARRATIVE_REPORT_ENABLED` | C17 | Báo cáo GĐ1 giữ nguyên |
| `PTT_META_AGENT_UTM_CAPTURE_ENABLED` | C18 | Mapper y hệt cũ |
| `PTT_META_AGENT_PROJECT_DIM_ENABLED` | C18 | Không tính |
| `NEXT_PUBLIC_PTT_META_AGENT_ENABLED` (có sẵn) | C19–C21 | Menu ẩn, trang báo "Tính năng đang tắt" |

## 11. Tham số GĐ2

Bảng đầy đủ nằm ở `ptt_meta/policy_params.py` (`load_policy_defaults`). "MĐ" = mặc định đề xuất, cần anh duyệt. "Chưa đặt" = spec để `null` hoặc không nêu số, giá trị trong code là `None`. Trần tự áp dụng 10% là đã chốt (D2). `learning.budget_change_significant_pct = 20` và `consecutive_breach.checks = 2` là nguồn bên thứ ba. `shadow.min_agreement_rate`, `trust_score.min_acceptance_rate`, trần LLM theo USD và model routing để `null` (Q-N9, câu 9, câu 42).

## 12. API (NestJS)

Mọi route mới: tenant từ phiên, cap mới, sau cờ, ghi audit khi thay đổi. Tên cap là đề xuất (Q-N10). Danh sách đường dẫn đề xuất: recommendations, feedback, kpi, policy/simulate, policies, autonomy, playbooks, pins, preflight, audit PDF, runs, shadow, trust-scores, backtests, client-memory, agent-health, chat, reports, portal summary. Chi tiết cột và cap nằm ở lệnh C0, mục 12.

## 13. Màn hình

Mọi trang dùng `MetaAgentPageShell`, `PageToolbar`, `@rnosai/ui`, CSS `maa-`. Route có mẫu: recommendations, approvals, settings, dashboard, reports/client, audit-log, audit. Route mới cần anh duyệt tên: preflight, trust, shadow, backtest, agent-health, chat, memory, portal agent-summary (Q-N10). Không dựng kill-switch, content-calendar, comments trong GĐ2.

## 14. Chiến lược kiểm thử

Đơn vị hàm thuần (pytest, Jest). Tích hợp DB và RLS. Test không ghi Meta và không có bản ghi mới trong `campaign_write_requests`. Net-guard chặn Meta, Zalo và host LLM. LLM giả. Verifier, shadow, backtest, bộ nhớ, hồi quy cờ tắt, Playwright 1440/390 ở C19–C22. Sau mỗi đợt so với baseline C0.

## 15. Rollout theo tenant

Cờ OFF mọi môi trường. Production chỉ khi anh gõ "OK deploy". Thứ tự bật: migration, RECOMMENDATIONS + POLICY_SIM, AUTONOMY_CONFIG lên L1, PREFLIGHT + AUDIT_FULL, AGENT_LOOP + SHADOW, TRUST_SCORE + BACKTEST, CLIENT_MEMORY + AGENT_ROLES + NARRATIVE_REPORT, LLM rồi CHAT, UTM_CAPTURE, PROJECT_DIM sau câu 43. Mỗi bước tắt cờ là cách lùi. Thời gian quan sát: **[chủ dự án điền]**.

## 16. Phương án AI để anh quyết (chỉ liệt kê, không chọn)

### 16.1 Định tuyến model văn bản (FR-A.7, câu 9, 42)

| Phương án | Spec mô tả |
|---|---|
| (1) Một model cho mọi tác vụ | Giữ một model như cấu hình hiện tại (code đang mặc định `gpt-4o-mini`) cho mọi tác vụ |
| (2) Hai hạng model, cùng một nhà cung cấp | Hai hạng model của cùng một nhà cung cấp |
| (3) Nhiều nhà cung cấp qua LLMGateway | Nhiều nhà cung cấp, có model dự phòng |
| (4) Model tự host | Model tự host cho tác vụ nhẹ hoặc dữ liệu nhạy cảm |

Spec không nêu ưu nhược cụ thể. Câu nguyên văn: "Chi phí và chất lượng từng lựa chọn: cần anh/đội đánh giá". C0 không chọn phương án và không thêm model mặc định cho Meta agent.

### 16.2 Sinh ảnh/video (FR-17.10, câu 45)

Không dùng trong C0–C22. Phương án spec nêu: (1) ComfyUI, (2) dịch vụ thương mại, (3) model mở tự host, (4) không sinh. Trần chi phí sinh để null = tắt.

## 17. Luồng content GĐC1

Bắt đầu sau cổng GĐ1 → GĐ2 và sau C14, C15. Việc TC.1–TC.6. Câu chặn 45, 50, 51, 52, 55, 56, 61, 65, 66, 67 và câu 9, 42. Kế hoạch đợt riêng khi anh chốt, không nằm trong C0–C22.

## 18. Rủi ro

RK-1 repo public. RK-8 LLM. RK-9 PII. RK-10/RK-24 chi phí LLM. RK-12 tỷ lệ chấp nhận. RK-14 rò tenant. RK-18 learning stage thiếu. RK-19 pre-flight báo nhầm. RK-20 luật learning làm chậm. RG-1 bản ghi `campaign_write_requests`. RG-2 gọi LLM thật. RG-3 bật `PTT_AI_ORCHESTRATOR_ENABLED` toàn cục. RG-4 mapper UTM. RG-5 SSRF landing page. RG-6 thiếu lịch sử vì GĐ1 chưa chạy. RG-7 người hiểu đề xuất là lệnh. RP-2 câu hỏi chặn cổng. RP-3 code khác spec. RP-4 đợt quá lớn. RP-5 người review nghẽn.

## 19. Câu hỏi cần anh chốt

| # | Câu hỏi | Mức chặn | Đợt |
|---|---|---|---|
| 18 | Ai chuyển repo private và xoay key, hạn khi nào | Chặn bắt đầu (đề xuất) và chặn bật | C0, cổng G2 |
| Q-N1 | Code GĐ2 trước khi GĐ1 chạy đủ 2 tuần không | Chặn bắt đầu | C0 |
| 9, 42, 25 | Model, vùng dữ liệu, trần USD | Chặn bật LLM | C15–C17 |
| 17 | Thời hạn lưu | Tham số null tới khi chốt | C13, C15, C16 |
| 41, Q-N9 | Ngưỡng Trust/shadow/backtest; 80% và 60% của 9.3 hay để null | Chặn kết luận | C10–C12 |
| 29, 36 | Từ điển và địa lý | Chặn dữ liệu | C8 |
| 43 | Nguồn dự án | Chặn bảng dự án | C18 |
| 34 | Advantage+ | Chặn một loại đề xuất | C5, C9 |
| 37 | Ngưỡng EMQ | Không chặn code GĐ2 | C5 |
| 15 | KPI ≥ 60% | Chặn cổng | C1 |
| 22 | Tạm dừng có phải giảm 100% không | Tạm thời luôn "cần duyệt" | C4 |
| 2, 3, 5, 7 | SLA, ngưỡng R2, điều kiện L2, giờ cấm | Dùng MĐ, chặn cổng GĐ3 | C4, C7 |
| 26–28, 33, 40 | Learning, đợt, scale, PB-13, CTR | Dùng MĐ | C2, C5, C6 |
| 12 | Ad account USD | Không phân bổ chéo tiền tệ | C3 |
| 20 | Khách thấy gì trên portal | Chặn portal | C17, C21 |
| 11 | ≥ 80 hay = 80 | Không chặn GĐ2 | C6 |
| Q-N2 | Chấp nhận không tạo CR | Chặn code | C1 |
| Q-N3 | Dữ liệu tối thiểu và cỡ mẫu tin cậy | Chặn mức trên "thấp" | C1 |
| Q-N4 | Trọng số fatigue và hệ số m | Chặn nhánh tương ứng | C2 |
| Q-N5 | pacing_alert_pct | Chặn cảnh báo | C3 |
| Q-N6 | Cách ước đường cong độc lập | Mọi tăng chi "cần duyệt" | C6 |
| Q-N7 | ptt_jobs hay Temporal | Chặn code | C10 |
| Q-N8 | Ngưỡng AUD bổ sung | Luật báo "chưa cấu hình" | C9 |
| Q-N10 | Tên route và cap mới | Làm theo đề xuất, sửa sau | C19–C21 |
| Q-N11 | Có đưa PB-06 và PB-09 vào GĐ2 không | Không chặn | C2, C5 |
| Q-N12 | Ai được chat | Chặn bật chat | C16 |

Anh Tuấn đã yêu cầu bắt đầu code GĐ2 dù T0.1 và deploy GĐ0–GĐ1 chưa xong (Q-N1 được trả lời bằng lệnh bắt đầu C0). C0 không bật cờ và không deploy.

## 20. Chỗ spec chưa rõ hoặc mâu thuẫn

1. Cổng GĐ1 → GĐ2 trong 9.3 không nhắc repo private. Kế hoạch đưa vào cổng 5.1.
2. L1 "tạo CR" trong spec khác hạ tầng CR là GĐ3. Mục 6.3, câu Q-N2.
3. 9.3 có 80% và 60% nhưng Phụ lục A để null. Q-N9. C0 giữ null.
4. FR-A.7 và FR-17.10 không chọn phương án. Mục 16 chỉ liệt kê.
5. Trọng số fatigue, dữ liệu tối thiểu, cỡ mẫu tin cậy, mô hình độc lập không có số. Để null, hướng an toàn.
6. `meta_policy_evaluations` thêm `recommendation_id` và stage `simulate`.
7. Trust Score (b) đo thay đổi người áp dụng theo đề xuất, nhãn "chỉ báo yếu".
8. PB-06, PB-09 không có T2.x. Q-N11.
9. Nhiều luật AUD không có số. Q-N8.
10. Chat FR-13.2 chỉ tạo bản nháp đề xuất.
11. Không bật `PTT_AI_ORCHESTRATOR_ENABLED` toàn cục. Plan Meta dùng cờ riêng (RG-3).
12. Policy Engine một bản Python (6.2). C0 xác nhận ở baseline.
13. Shadow/backtest cần dữ liệu sau khi GĐ1 chạy thật (RG-6).
14. Tên route mới là đề xuất (Q-N10).
15. Trang GĐ1 giữ tên route hiện có.
16. GĐC1 cần C14 và C15, ngoài chuỗi C0–C22.

## Phụ lục – AC GĐ2 và đợt chịu trách nhiệm

| AC | Nội dung rút gọn | Đợt |
|---|---|---|
| AC-2 | Đề xuất vượt policy bị chặn, giải thích tiếng Việt | C4, C19 |
| AC-6 | Trần 10% ở chế độ đánh giá | C4 |
| AC-9 | Không đề xuất trên đối tượng ghim hoặc vừa sửa tay | C4, C7 |
| AC-10 | Audit phát hiện ≥ 90% lỗi cài sẵn | C9 |
| AC-12 | Không PII trong prompt/log | C15, C16 |
| AC-13 | Tiền tệ và múi giờ theo ad account | C3, C19–C21 |
| AC-15 | Cách ly tenant | Mọi đợt |
| AC-18 | Learning, đợt, bậc scale | C5 |
| AC-19 | Pre-flight chặn mẫu vi phạm | C8 |
| AC-22 | Dữ liệu cũ → E_STALE_DATA | C4, C10 |
| AC-23 | Guard tăng chi | C6 |
| AC-24 | Chuỗi tấn công không tạo đề xuất | C15 |
| AC-25 | Báo cáo tuần đủ hai phần | C17 |
| AC-27 | So trước/sau luôn "chỉ báo yếu" | C1, C17 |
| AC-29 | Verifier chặn số lệch | C14 |
| AC-30 | Trust Score không đủ khi một thành phần dưới ngưỡng | C11 |
| AC-31 | Backtest tái lập, dùng code production | C12 |
| AC-32 | Phản hồi không đổi policy | C13 |
| AC-33 | Báo cáo kể đủ bốn phần, không câu nhân quả khi so trước/sau | C17 |





