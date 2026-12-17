# AI Agent quản lý (orchestrator)

Branch: `feature/ai-agent-orchestrator`. Orchestrates the existing CRM modules after a deal is closed; it does **not** re-implement
quote / contract / marketing plan / content / image / video generation.

## Flow

```
lead → trigger status (default "chot")  ──or──  "Khởi chạy AI Agent" button on the deal page
  brief → solution → quote (ProposalsService.create auto_lines = CRM price list) → contract draft (LeadsContractService.createDraft, standard template)
  → marketing plan draft → AI QA (reality checker) → executive summary
  → [GATE] CEO approval package (/crm/ceo/ai-agent)                       ← approval policy "ceo_only": skips AM / AM Lead / GDKD / marketing leader
  → apply approvals (proposal → sent, contract submit+approve as CEO → lifecycle)
  → official marketing plan (sections filled; ai_auto: submit + CEO approve with the CEO's identity)
  → content (Content OS items + draft jobs) → image jobs → video short job (skipped when PTT_CMKT_VIDEO_GEN is off)
  → [GATE] final review by CEO or Leader → run completed
```

## AI mode (3 levels)

| Mode | Meaning |
|---|---|
| `manual` (Thủ công) | AI does nothing for that stage; the step waits for a human (“Đã xử lý xong” continues). If the **deal** mode is manual, no run is started. |
| `ai_draft` (AI soạn, người duyệt) | AI produces the output, then the step waits for a human to review/edit and press “Đã xử lý xong”. |
| `ai_auto` (AI tự động) | AI produces and advances; stops only at the CEO package gate and the final review gate. |

Effective mode per stage = **deal override (per stage → deal-wide)** ?? **stage switch** ?? **global switch**.
Stages: solution, quote, contract, marketing_plan, content, image, video. Settings: `/crm/ceo/ai-agent/settings` (CEO / super-admin only).
Per-deal override: “AI Agent quản lý” card on the lead page (anyone may switch a deal to Thủ công; only CEO/admin may switch a deal to an AI mode).

## Automatic handoff (“Chờ người xử lý”)

- LLM error / timeout / not configured, or required data missing (no presales, no customer, contract template prerequisites…)
- Quote total above the configurable threshold (`value_threshold_vnd`, default 200,000,000 đ; 0 disables)
- Non-standard pricing: no line could be built from the price list, a line has price 0, a custom line, or the AI flags special pricing
- Non-standard contract terms (AI flags custom clauses)
- AI QA finds blocking issues
- CEO rejects the package / final review rejected (reason required) → back to a human, “Gửi duyệt lại” re-opens the gate

## Setup

1. Migration: `node services/ptt-crm-api/scripts/apply-ai-agent-orchestrator-sql-local.js`
   (or `psql "$DATABASE_URL" -f services/ptt-crm-api/migrations/20261217140000_ai_agent_orchestrator.sql`).
   The API also creates the tables lazily on first use.
2. LLM: the orchestrator calls the same AiLlmClient.completeJson that the marketing AI planner, content-marketing and
   leads-funnel (solution) use, so it reuses the CRM's existing AI config - no new key. Config: AI_LLM_API_KEY
   (fallback PTT_AI_LLM_API_KEY), PTT_AI_LLM_MODEL (default gpt-4o-mini), optional PTT_MKT_AI_MODEL (same override
   the marketing planner honours), optional PTT_AI_LLM_BASE_URL (default OpenAI). On this machine the key is already
   set in services/ptt-crm-api/.env, which _start_with_env.js loads. PTT_AI_ORCH_ALLOW_STUB is NOT needed when the key exists.
3. Optional env:
   - `PTT_AI_ORCH_ENABLED=0` disables the status trigger (manual start still works)
   - `PTT_AI_ORCH_WORKER=0` disables the background poller; `PTT_AI_ORCH_TICK_MS` (default 15000)
   - `PTT_AI_ORCH_ALLOW_STUB=1` lets the flow run with stub AI output when no LLM key is set (local testing only)
   - `PTT_AI_ORCH_LLM_TIMEOUT_MS` (default 120000), `PTT_AI_ORCH_MAX_TOKENS` (3000), `PTT_AI_ORCH_PROMPT_MAX_CHARS` (9000)
   - existing content flags still apply: media/image generation flags, `PTT_CMKT_VIDEO_GEN=1` for video

## Prompts

`services/ptt-crm-api/src/ai-orchestrator/prompts/agency-agents/*.md` — copied from
https://github.com/msitarzewski/agency-agents (MIT). Regenerate the bundled TS after edits:
`node services/ptt-crm-api/scripts/gen-ai-orchestrator-prompts.js`.

## API (`/api/v1/ai-orchestrator`)

GET `settings`, PUT `settings` (CEO) · GET `leads/:id` · PUT `leads/:id/override` · POST `leads/:id/start` ·
GET `runs?status=` · GET `runs/:id` · POST `runs/:id/resume|retry|cancel` · POST `runs/:id/ceo-decision` (CEO) ·
POST `runs/:id/final-decision` (CEO or positions in `final_reviewer_positions`).
