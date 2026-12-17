# AI Agent quản lý — system prompts

The files in `agency-agents/` are copied verbatim from
[msitarzewski/agency-agents](https://github.com/msitarzewski/agency-agents) (MIT License, see `agency-agents/LICENSE`).
Copyright (c) the agency-agents contributors.

They are used as **system prompts** for each orchestrated step (see `../ai-orchestrator.prompts.ts`).
At runtime the YAML front-matter is stripped, the body is capped (PTT_AI_ORCH_PROMPT_MAX_CHARS, default 9000)
and a PTT adapter is appended that forces Vietnamese output, JSON-only responses and the
"never invent prices" rule.

After editing a .md file run:

    node scripts/gen-ai-orchestrator-prompts.js

which regenerates `../agency-prompts.generated.ts` (bundled into dist so no asset copy is needed).

| Step | Prompt file(s) |
|---|---|
| brief | sales-deal-strategist.md |
| solution | business-strategist.md |
| quote | sales-proposal-strategist.md + specialized-pricing-analyst.md |
| contract | specialized-document-generator.md + legal-document-review.md |
| marketing_plan_draft | marketing-social-media-strategist.md |
| qa_check | testing-reality-checker.md |
| exec_summary | support-executive-summary-generator.md |
| orchestration notes / final review | agents-orchestrator.md, project-management-project-shepherd.md |
