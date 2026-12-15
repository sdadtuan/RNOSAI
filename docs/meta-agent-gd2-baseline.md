# Baseline GĐ2 (đợt C0)

Đo trên đầu `feat/meta-agent-gd0-gd1-uiqa` `5168f8a786529a4520fec200ecb9312d17880425`, rồi chạy lại sau khi C0 thêm test. Không có Postgres test riêng cho Jest/Vitest. Pytest dùng `--continue-on-collection-errors`.

## So với baseline GĐ1

Baseline GĐ1 (`docs/meta-agent-gd0-gd1-baseline.md`, main `029221a`): pytest 82 failed, Jest 37 failed, Vitest ops-web 9 failed.

| Suite | Đầu nhánh uiqa / sau C0 | Failed so với GĐ1 |
|---|---|---|
| pytest `tests/` | Trước test C0: 82 failed, 1467 passed, 39 skipped, 7 errors. Sau test C0: 82 failed, 1470 passed, 39 skipped, 7 errors. 7 error lúc collect vẫn là 4 file thiếu `temporalio` và 3 file thiếu `crm_hdsd_docs` / `crm_hdsd_excel` / `crm_test_cases_workbook` | 89 dòng FAILED/ERROR giống hệt trước khi thêm test C0. Không có tên FAILED mới |
| Jest `services/ptt-crm-api` | 37 failed, 52 skipped, 5874 passed (24 suite failed, 9 suite skipped, 1107 suite passed). Lần đầu bị SIGTERM nên không dùng. Lần chạy lại sau C0 vẫn 37 failed | Vẫn 37 failed |
| Vitest ops-web | 9 failed, 1725 passed (6 file failed, 320 file passed) | Đúng 9 failed của GĐ1 |
| Vitest portal-web | 92 passed, 0 failed | GĐ1 ghi 78 passed và 2 file thiếu `react`. Trên đầu uiqa, `npm run test:unit` xanh |
| `tsc --noEmit` ptt-crm-api | exit 2, 3 lỗi có sẵn: `ops-presales-autofill.service.spec.ts`, `agent.registry.spec.ts`, `staff-msos.guard.spec.ts` | Không có lỗi ở file C0 |
| `tsc --noEmit` ops-web | exit 2, 13 lỗi: 8 file `packages/rnosai-ui` thiếu kiểu `react`, 4 chỗ `csd/tickets/page.tsx`, 1 chỗ `AgentScreens.tsx` | Có sẵn trên uiqa, không do C0 |
| `tsc --noEmit` portal-web | exit 0 | Không lỗi |

C0 không tắt, skip hay xoá test cũ.

## Khảo sát code (mục 6.2)

Chia việc trong kế hoạch mục 6.2 khớp code hiện tại. C0 không đổi cách chia.

| Chỗ | Kết luận |
|---|---|
| `ptt_meta/budget_recommend.py` | Heuristic chỉ đọc. Bật bằng `PTT_META_ROAS_ENABLED` hoặc `PTT_META_ANOMALY_ENABLED`, không phải cờ agent. C1 có thể gọi làm một nguồn khi `PTT_META_AGENT_RECOMMENDATIONS_ENABLED` bật. Cờ đó tắt thì không được đổi kết quả hàm này |
| `budget-recommend.service.ts` | API đọc, trả `read_only: true`, kiểm cap `crm_meta_ads.view` và client scope. Dùng lại được cho màn đọc. Không ghi Meta |
| `ai-recommendations.repository.ts` | Ghi bảng `ai_recommendations` của CRM (lead/NBA), không có schema FR-6.3 và không phải RLS của meta agent. **Không dùng lại** cho đề xuất Meta. C1 tạo `meta_recommendations` |
| `ai-intelligence/orchestrator/` | Plan tĩnh: lead intake, retain health, CPL tuần. Không có plan Meta. Cron chỉ chạy khi `PTT_AI_ORCHESTRATOR_ENABLED` bật. Plan Meta sau này phải dùng cờ `PTT_META_AGENT_AGENT_LOOP_ENABLED`, không bật cờ toàn cục |
| `ai-intelligence/ai-tools/tool.registry.ts` | Tool CRM (lead, forecast, strategy, draft). Chưa có tool Meta READ. C16 thêm, không thêm tool WRITE cho vai trò LLM |
| `ai-llm.client.ts` | Client OpenAI hiện có của CRM, mặc định model nằm ở cấu hình AI cũ. C0 không thêm model mặc định cho Meta agent và không gọi file này |
| `automation-engine/budget-guard.util.ts` | Trần `global` / `customer` / `project`, cap USD có thể null. C15 dùng scope `customer`. Null nghĩa là chưa cấu hình, không tự điền số |
| `policy/policy.engine.ts` | Policy presales (bàn giao solution). **Không đụng.** Policy Meta là module Python mới ở C4 |
| `ptt_meta/audit_rules.py` | Đã có AUD-01, 02, 04, 05, 08, 12, 13, 16, 18, 19, 20, 23, 25, 26, 27, 28. Chưa có AUD-03, 06, 07, 09, 10, 11, 15, 17, 22 (C9), AUD-29 (C8). AUD-24 là GĐ4. AUD-33, 34 là content |
| `meta_verifier_results` | Bảng digest B9: `id`, `tenant_id` (nullable trong SQL hiện tại), `report_kind`, `ok`, `mismatches`, `created_at`. Chưa có model, token, chi phí, vai trò. C14 thêm cột nếu thiếu. C0 không sửa bảng |

`ptt_jobs` đã có worker và handler Meta. Đề xuất mục 6.2 dùng `ptt_jobs` + timer cho vòng GĐ2, Temporal để GĐ3, vẫn là câu Q-N7. C0 không chọn khác đề xuất đó.
