# Triển Khai Flow B/C/D — Phase 0 Inspection & Implementation Plan

**Date:** 2026-11-23  
**Scope:** Replace legacy Triển Khai phase-1 (quote-row auto-assign + `crm_svc_tasks` seed) with Target Flow B→C→D from business PDFs (22.11.2026). Contract approval moves **GĐKD → CEO**. No old-data migration.  
**Constraints (from QA124 prompt):** Keep lead-page UI patterns; global rules only; salary/cost/margin CEO + Super-Admin only; export **Kế hoạch Marketing** XLSX without cost columns.

### Tu decisions (2026-11-23, Phase 1)

- **198 h/tháng** chuẩn làm việc **không** hardcode trong app: lưu tại `crm_impl_config.standard_monthly_hours` (mặc định **198**). Dùng cho capacity nhân sự và `real_hourly = salary / standard_monthly_hours`. **Không** đổi `crm_quote_pricing_config` / productive **140h** của thư viện báo giá.
- **Lương tháng** theo từng NV: `crm_staff.monthly_salary_vnd` — chỉ CEO & SUPER-ADMIN xem/sửa API; fallback costing = `crm_quote_roles.applied_hourly` khi lương trống.
- Hợp đồng: duyệt **CEO** (+ SUPER-ADMIN), không còn GDKD approver; promote tạo `crm_impl_projects` (`CHO_TRIEN_KHAI`); **tắt** `seedQuoteDeliveryTasks` mặc định (opt-in `PTT_CONTRACT_PROMOTE_SEED_QUOTE_DELIVERY=true`).

---

## 1. Source documents (read-only extract)

### 1.1 Excel — `Ke hoach Marketing` template (`114e83a…xlsx`)

| Property | Value |
|----------|--------|
| Sheets | 1 × `KE HOACH MARKETING` |
| Layout columns (A–G) | `STT`, `ĐẦU CÔNG VIỆC`, `SỐ LƯỢNG`, `NGƯỜI THỰC HIỆN`, `DEADLINE`, `NGHIỆM THU`, `GHI CHÚ` |
| Header block | Row 1 title merged `A1:G2`; row 3 meta merged `A3:G3` (`PROJECT … \| MARKETING LEADER … \| PHIÊN BẢN … \| trạng thái duyệt`) |
| Group rows | e.g. `01 / CONTENT MARKETING` merged `A7:G7` (pattern: `NN / GROUP LABEL`) |
| Data rows | STT in A; task title B; qty C; assignee label D; date E; acceptance criteria F; notes G |
| Footer row 18 | `TỔNG SỐ ĐẦU CÔNG VIỆC` + `=COUNTA(...)` in C; `TỔNG SỐ LƯỢNG` + `=SUM(...)` in F; merges `A18:B18`, `D18:E18` |
| Cost columns | **None** (export spec must not add labor/cost/margin) |

**Gap vs target UI:** Template shows marketing-facing group names (`CONTENT MARKETING`, `GRAPHIC DESIGN`, …). Library uses 12 prefixes (`BOT`, `DSH`, `BI`, `CRM`, `CS`, `EM`, `MAU`, `ADS`, `SEO`, `TM`, `WEB`, `ZOA` per `catalog-library-xlsx.ts`). Export needs a **display group name map** (library prefix → template section title).

**Missing for planning columns (target design):** Planned hours, role code, deliverable version fields — these live in CRM only until export; optional hidden sheet or omitted from customer-facing file.

### 1.2 PDF flowcharts (`b0bda1d0…pdf`, `73cfee94…pdf`)

Both align on post-contract **Flow B** (RR Marketing Leader 15′, CEO assign 2h forced accept), **Flow C** (4h plan SLA, CEO approve/return 2h, version lock, activate tasks, CEO CR for post-approval changes), **Flow D** (15′ task accept warn-only, actual hours, deliverable version, Leader review 2h, COMPLETED on acceptance).

Key business rules repeated in PDFs:

- **CEO** approves contract (step 17) and all marketing plan versions — **not GĐKD** in target state.
- Task library: **364 tasks / 12 groups** as reference; plan rows prefilled from **ticked quote lines**.
- Working calendar: Mon–Fri 08:30–12:00, 13:00–18:30, `Asia/Ho_Chi_Minh` (reuse `crm_lead_sla_settings` / `lead-sla-working-hours.util`).
- `Submitted At` ≠ `Accepted At`; review delay is Leader SLA, not assignee penalty.

---

## 2. Current codebase vs target (gap matrix)

| Area | Exists today | Target (B/C/D) | Gap |
|------|----------------|----------------|-----|
| Contract → Triển Khai | `LeadsContractPgRepository.approveAndPromote` → `ContractPromotePgUtil` sets `crm_leads.status=trien_khai`, `implementation_status=trien_khai`, lifecycle promote | Same trigger, plus **Project** entity `CHO TRIEN KHAI` | No 1:1 **lead/contract → delivery project** auto-create; `crm_delivery_projects` is separate wizard (24 rows, no `lead_id`) |
| Flow B — Leader RR | `ensureImplementationHandoffOnTrienKhai` + `notifyMarketingLeadersImplementationHandoff` (position `MKL/mkt-01` only), `ImplementationHandoffCard`, `claim-implementation` | Pool = `can_receive_project` (new), RR 15′, CEO forced assign + 4h plan SLA from accept | No `can_receive_project`; no RR queue table; no CEO assign; pool tied to **position code** not HR tick |
| Flow C — Marketing plan | `GET implementation-plan` = `implementationPlanFromSheet` (read-only quote groups); presales `crm_marketing_plans` (56 rows) = **preliminary** KH MKT | Versioned plan editor, CEO approve, margin/cost (CEO only), XLSX export on approve | No post-contract plan versions, no CEO plan workflow, no XLSX export tied to project |
| Flow D — Task execution | `crm_svc_tasks` via `seedQuoteDeliveryTasks` on contract approve (5× `quote_item` locally) | Leader-activated tasks from approved plan; accept/log/submit/review | **Replace** `seedQuoteDeliveryTasks` path; new task state machine |
| Phase-1 auto-assign | `quote-delivery-tasks-pg.util.ts` copies quote staff_id → `crm_svc_tasks.assignee` | **Remove** on new path | Must gate behind feature flag then delete call from `contract-promote-pg.util.ts` |
| Quote delivery KPI | `crm_quote_delivery_alloc` + `syncQuoteDeliveryKpi` (monthly target on approved quote staff) | Capacity = monthly hours − committed on **active projects** | KPI sync is quote-centric, not plan/actual hours |
| Contract approval | `ContractsApprovalController` + `StaffLeadsGdkdGuard`; notify `gdkdAuthUserIds`; UI “Gửi GĐKD duyệt” | CEO + Super-Admin | Guard, notifications, copy, pending list caps |
| Client gates / lifecycle | `crm_service_lifecycle`, `client_gates_json`, `service-lifecycle.controller` | Keep; link Project ↔ lifecycle | Wiring only |
| Staff ticks | `can_receive_leads`, `can_receive_solution` on `crm_staff` + `UserIdentityCard` | + `can_receive_project` | Column + UI + pool queries |
| Salary / hours | `crm_position_rates` (6 positions, 176 h/mo); `crm_quote_roles.productive_hours` default **140**; `applied_hourly` on roles; payroll tables empty locally | `real_cost = planned_h × (salary / standard_hours)`; assignee dropdown **free hours** | No per-staff salary; **176 vs 140** mismatch; no staff↔`quote_role_id` map (15/19 roles lack `position_code`) |
| Task library | 364 items w/ `quote_role_id`; 12 group prefixes in DB | Prefill plan from included quote lines + library picker | Data OK; need plan line `item_code` FK |
| Permissions | `crm_delivery_projects`, `crm_payroll_salary`, Super-Admin bypass | CEO plan approve; cost fields gated | Extend guards |

---

## 3. Staff (Nhân sự) — tables, UI, role mapping

### 3.1 `crm_staff` (local DB columns)

`id`, identity/contact, `position_id`, `department_id`, `reports_to_id`, `job_function_primary`, `active`, **`can_receive_leads`**, **`can_receive_solution`**, employment dates.  
**Missing:** `can_receive_project`, `quote_role_id` (or junction), `monthly_productive_hours` override, `standard_hours_per_month` override.

**UI today:** `UserIdentityCard.tsx`, admin user create — ticks for Lead/Solution only.

**Payroll / salary sources:**

| Source | Purpose | Local state |
|--------|---------|-------------|
| `crm_position_rates` | `monthly_salary_vnd`, `hours_per_month` | 6 rows; **176** h/mo |
| `crm_payroll_line.base_salary_vnd` | Actual payroll runs | **0** lines |
| `crm_quote_roles.applied_hourly` | Quote/pricing library | Populated for many roles |
| `hr_labor_contracts.salary_gross` | HR file | Not probed (table may exist) |

**Recommendation:** For implementation costing, use **`crm_staff_quote_comp`** (staff_id, quote_role_id, monthly_salary_vnd, productive_hours default from role/config) populated from HR/payroll import; fall back to role `applied_hourly` × productive_hours when staff row missing. CEO-only API returns cost fields.

### 3.2 Mapping staff positions → 19 `crm_quote_roles`

DB (2026-11-23): **19 roles**; `position_code` set only for **AE, ACM→AM, CEO, MKL** (4 roles); **15 roles** have `position_code = null`.

Quote sheet staff picker (`leads-funnel-pg.repository.ts`) only loads positions `AE, GDKD, MKL, ACM, KD-01` with `crm_position_rates` — **not** the 19 library roles.

**Mapping strategy (implement):**

1. Add `crm_staff.quote_role_id` (nullable FK → `crm_quote_roles.role_id`) — primary assignee eligibility for Flow C/D dropdowns.
2. Seed defaults: `crm_positions.code` → role where `crm_quote_roles.position_code` matches; job_function or catalog rules for specialists (CC, GD, ADS, …).
3. Admin UI on staff profile: pick **Quote role** + ticks (Lead / Solution / **Project**).
4. Runtime: task line `quote_role_id` filters assignees `WHERE quote_role_id = $role AND active AND can_receive_project` (leaders may also assign self).
5. Document unmapped staff as **not assignable** until HR sets `quote_role_id`.

### 3.3 Capacity / workload (missing)

No query today for “140 − committed hours on active projects”.  
**Plan:** `crm_project_plan_lines` (approved plans, `status IN ('active','in_progress')`) sum `planned_hours`; Flow D `actual_hours` on submissions adds to committed; optional reuse `crm_quote_delivery_alloc` pattern but scoped to **project plan**, not quote approve month.

---

## 4. Triển Khai / delivery — current technical surface

### 4.1 Tables (relevant)

- **Funnel:** `crm_lead_presales` (`implementation_status`, `implementation_handoff_*`, `quote_sheet` JSON)
- **Contract:** `crm_contracts`, `crm_contract_approvals`, `crm_contract_events`
- **Lifecycle:** `crm_service_lifecycle`, `crm_svc_tasks`, `client_gates_json`, `campaign_kpi_json`
- **KPI sidecar:** `crm_quote_delivery_alloc` (exists)
- **Delivery module:** `crm_delivery_projects`, `crm_delivery_tasks`, milestones, budget, change_requests (24 projects — **B2B/ingest**, not lead-linked)
- **Marketing plans (presales):** `crm_marketing_plans` (+ AI planner tables)
- **Library:** `crm_service_items` (364 w/ `quote_role_id`), `crm_quote_roles`, `crm_quote_pricing_config`

### 4.2 API & UI (ops-web only; no portal-web)

| Feature | API | UI |
|---------|-----|-----|
| Implementation handoff | `GET presales/implementation-queue`, `POST …/claim-implementation` | `ImplementationHandoffCard`, lead page |
| Implementation plan preview | `GET …/implementation-plan` | Lead page (read-only groups) |
| Presales marketing plan | `GET/PATCH …/presales/marketing-plan` | Lead presales (not post-contract CEO plan) |
| Contract GDKD | `GET /api/v1/contracts/approvals/pending`, `POST …/approve` | `LeadDealFilesCard`, `QuoteCasePanel` |
| Service lifecycle tasks | service-lifecycle routes | CRM lifecycle views |
| Delivery projects wizard | `/api/crm/delivery-projects/*` | Separate CRM section |

**Workers:** `implementation-handoff` is inline on contract promote (no RR worker). Lead SLA workers exist for sales/solution; **no** marketing-leader RR worker for projects yet.

### 4.3 Phase-1 auto-assign (to retire)

On contract approval, `optionalPromoteStep(..., 'quote_delivery_tasks', () => seedQuoteDeliveryTasks(...))` inserts `crm_svc_tasks` per included quote line with assignee from quote row / AM for client-only.  
**Target:** Skip when `feature.trienkhai_bcd_v1` (or env) enabled; eventually remove step.

---

## 5. Contract approval — GĐKD today → CEO target

| Layer | Location |
|-------|----------|
| **Guard** | `StaffLeadsGdkdGuard` — GĐKD position, `crm_gdkd` caps, super-admin, internal key |
| **Controller** | `ContractsApprovalController` (`services/ptt-crm-api/src/leads-contract/leads-contract.controller.ts`) |
| **Service** | `LeadsContractService.submit` → notify `gdkdAuthUserIds()`; `approve` → promote + optional SOP |
| **Repository** | `crm_contract_approvals`, `approveAndPromote` transaction |
| **UI** | `LeadDealFilesCard`, `QuoteCasePanel`, `fetchPendingContractApprovals`, kanban CTA copy |
| **CEO tower** | `remind_contract_approval` in `ceo-command-action.catalog` (reminder only; approver still GDKD) |

**Migration plan:**

1. New guard `StaffContractCeoApproveGuard`: `position === 'ceo'` OR `isSuperAdminUser` OR cap `crm_contracts.approve` (add to RBAC seed).
2. Swap guard on pending/approve/reject endpoints; keep super-admin + internal key behavior.
3. `submit`: notify CEO auth users (mirror `gdkdAuthUserIds` query for `ceo` position + CEO caps) — deprecate GDKD notify.
4. UI: replace “GĐKD” strings with “CEO”; pending queue visible to CEO/super-admin only (AM still submits).
5. `handoff-flow.util` / `kanban-card-cta`: “wait CEO contract approval”.
6. No change to promote side-effects except disabling `seedQuoteDeliveryTasks` under new flag.

---

## 6. Target data model (proposed DDL sketch)

_Idempotent migrations; no backfill of historical leads._

```sql
-- Staff
ALTER TABLE crm_staff ADD COLUMN IF NOT EXISTS can_receive_project BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE crm_staff ADD COLUMN IF NOT EXISTS quote_role_id VARCHAR(16) REFERENCES crm_quote_roles(role_id);

-- Project (1 per signed+approved contract promotion)
CREATE TABLE IF NOT EXISTS crm_impl_projects (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,           -- e.g. PTT-2026-###
  lead_id BIGINT NOT NULL REFERENCES crm_leads(sqlite_lead_id),
  contract_id BIGINT REFERENCES crm_contracts(id),
  lifecycle_id BIGINT REFERENCES crm_service_lifecycle(id),
  customer_id BIGINT,
  status TEXT NOT NULL DEFAULT 'cho_trien_khai',  -- cho_trien_khai | planning | ceo_review | active | closed
  leader_staff_id BIGINT REFERENCES crm_staff(id),
  leader_assigned_at TIMESTAMPTZ,
  leader_assign_mode TEXT,               -- self_claim | rr | ceo_forced
  plan_due_at TIMESTAMPTZ,
  quote_sell_total_vnd BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Leader RR (Flow B)
CREATE TABLE IF NOT EXISTS crm_impl_leader_invites (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES crm_impl_projects(id) ON DELETE CASCADE,
  staff_id BIGINT NOT NULL REFERENCES crm_staff(id),
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | accepted | expired | superseded
  offered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  accept_due_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  UNIQUE (project_id, staff_id)
);

-- Plan versions (Flow C)
CREATE TABLE IF NOT EXISTS crm_impl_plan_versions (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES crm_impl_projects(id) ON DELETE CASCADE,
  version_no INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',  -- draft | locked | ceo_review | approved | superseded
  locked_at TIMESTAMPTZ,
  submitted_at TIMESTAMPTZ,
  ceo_decision_at TIMESTAMPTZ,
  ceo_comment TEXT,
  sell_total_vnd BIGINT,
  cost_total_vnd BIGINT,                 -- CEO/SUPER-ADMIN read only
  margin_pct NUMERIC(7,6),
  xlsx_storage_key TEXT,
  created_by_staff_id BIGINT,
  UNIQUE (project_id, version_no)
);

CREATE TABLE IF NOT EXISTS crm_impl_plan_lines (
  id BIGSERIAL PRIMARY KEY,
  plan_version_id BIGINT NOT NULL REFERENCES crm_impl_plan_versions(id) ON DELETE CASCADE,
  sort_order INT NOT NULL,
  group_code VARCHAR(16) NOT NULL,
  item_code VARCHAR(32) REFERENCES crm_service_items(code),
  task_title TEXT NOT NULL,
  qty NUMERIC(10,2) NOT NULL DEFAULT 1,
  planned_hours NUMERIC(10,2) NOT NULL,
  quote_role_id VARCHAR(16) REFERENCES crm_quote_roles(role_id),
  assignee_staff_id BIGINT REFERENCES crm_staff(id),
  deadline_date DATE,
  acceptance_criteria TEXT,
  notes TEXT,
  from_quote BOOLEAN NOT NULL DEFAULT FALSE
);

-- Execution tasks (Flow D) — replace quote-seeded crm_svc_tasks for impl scope
CREATE TABLE IF NOT EXISTS crm_impl_tasks (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES crm_impl_projects(id) ON DELETE CASCADE,
  plan_line_id BIGINT REFERENCES crm_impl_plan_lines(id),
  status TEXT NOT NULL DEFAULT 'pending_accept',
  assignee_staff_id BIGINT REFERENCES crm_staff(id),
  accept_due_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  deadline_at TIMESTAMPTZ,
  actual_hours NUMERIC(10,2) NOT NULL DEFAULT 0,
  blocker_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS crm_impl_task_submissions (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL REFERENCES crm_impl_tasks(id) ON DELETE CASCADE,
  version_no INT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_by_staff_id BIGINT,
  storage_refs JSONB NOT NULL DEFAULT '[]',
  review_status TEXT NOT NULL DEFAULT 'pending',  -- pending | returned | accepted
  review_comment TEXT,
  reviewed_at TIMESTAMPTZ,
  UNIQUE (task_id, version_no)
);

-- CEO change requests after plan approved
CREATE TABLE IF NOT EXISTS crm_impl_change_requests (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL REFERENCES crm_impl_projects(id),
  kind TEXT NOT NULL,  -- replan | reassign | deadline
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_by_staff_id BIGINT,
  decided_by TEXT,
  decided_at TIMESTAMPTZ
);
```

**Indexes:** `(project_id, status)` on tasks; `(staff_id, status)` on invites; partial index active projects for capacity sums.

---

## 7. API outline (Nest + ops-web client)

| Phase | Method & path | Notes |
|-------|----------------|-------|
| B | `POST /api/v1/impl/projects/from-contract` | Internal: called at end of `approveAndPromote` |
| B | `GET /api/v1/impl/leader-queue` | Pending invites for current staff |
| B | `POST /api/v1/impl/projects/:id/accept-leader` | RR accept |
| B | `POST /api/v1/impl/projects/:id/ceo-assign-leader` | CEO only; forced accept |
| C | `GET /api/v1/impl/projects/:id/plan` | Current draft + versions |
| C | `PUT /api/v1/impl/projects/:id/plan/lines` | Leader edit |
| C | `POST /api/v1/impl/projects/:id/plan/lock` | Lock version → CEO review |
| C | `POST /api/v1/impl/plan-versions/:id/ceo-approve` | Approve → export XLSX, activate tasks |
| C | `POST /api/v1/impl/plan-versions/:id/ceo-return` | Comment → new draft version |
| C | `GET /api/v1/impl/staff-assignees?quote_role_id=` | Free hours + projects list |
| C | `GET /api/v1/impl/projects/:id/plan/cost-summary` | **CEO/SUPER-ADMIN** |
| D | `POST /api/v1/impl/tasks/:id/accept` | Warn-only SLA |
| D | `PATCH /api/v1/impl/tasks/:id/progress` | actual_hours, blocker |
| D | `POST /api/v1/impl/tasks/:id/submit` | versioned deliverable |
| D | `POST /api/v1/impl/tasks/:id/review` | Leader return/accept |
| Contract | Existing approval routes | Guard → CEO |

Reuse: `StaffOrInternalKeyGuard`, lead funnel enabled guard pattern, `isSuperAdminUser`, working-hours util for SLA due dates.

---

## 8. Workers & SLA

| Worker / job | Schedule | Behavior |
|--------------|----------|----------|
| `impl-leader-rr-expire` | 1 min | Expire pending invite → next staff with `can_receive_project` + MKL/leader role; round-robin pointer in `crm_staff_settings` or dedicated table |
| `impl-leader-rr-escalate` | On expire exhausted | Notify CEO (`ceo_command` or `staff_notifications`); set project `status=awaiting_ceo_leader` |
| `impl-plan-sla` | 15 min | Warn leader if `plan_due_at` passed (4h working from accept) |
| `impl-task-accept-warn` | 5 min | Notify assignee at 15′ (no auto-unassign) |
| `impl-task-review-sla` | 15 min | Leader overdue on `review_status=pending` |

Integrate with existing `handoff-sla-alert.service` patterns where possible.

---

## 9. Excel export spec

- **Engine:** `exceljs` (already in `ptt-crm-api`).
- **Input:** Approved `crm_impl_plan_version` + lines.
- **Output:** Match template sheet name `KE HOACH MARKETING`, 7 columns, merged headers/groups/footer formulas (dynamic ranges per group sections).
- **Meta row 3:** `PROJECT {code} | MARKETING LEADER {name} | PHIÊN BẢN {n} | ĐÃ CEO PHÊ DUYỆT`.
- **Assignee column:** Staff **display name** (not cost).
- **Store:** `xlsx_storage_key` on version + lead deal file or project artifact table (reuse `lead-deal-files` pattern if exists).
- **No** salary, hourly, margin, or internal role codes in file.

---

## 10. UI components (ops-web)

| Component | Placement |
|-----------|-----------|
| Extend lead Triển Khai step | Same card layout as `ImplementationHandoffCard` → embed Flow B status + link “Mở kế hoạch” |
| `ImplProjectPlanEditor` | New route or sheet on lead `/crm/leads/[id]` when leader/CEO |
| `ImplPlanCeoReviewPanel` | CEO queue (contract approvals adjacent pattern) |
| `ImplTaskInbox` | Staff tasks list (15′ accept, log hours) |
| `UserIdentityCard` | + **Nhận Project** tick |
| Contract card copy | GDKD → CEO |

Permissions: cost/margin blocks use server enforcement + hide in client unless `isSuperAdmin` or CEO position.

---

## 11. Phased rollout & verification

### Phase 1 — Foundation & contract CEO

- DDL staff flags + `crm_impl_projects` minimal.
- CEO contract approval (guard, notify, UI copy).
- Feature flag: disable `seedQuoteDeliveryTasks`.
- **Verify:** Submit contract as AM → CEO sees pending → approve → lead `trien_khai`, project row created, **no** new `quote_item` svc tasks.

### Phase 2 — Flow B (leader RR)

- `can_receive_project` UI + pool queries.
- RR worker + CEO assign API.
- Replace hardcoded MKL position notify with project invite model.
- **Verify:** Two test leaders; expire first invite; second accepts; CEO forced assign path.

**Status (2026-11-23, implemented LOCAL):** DDL `2026-11-23-trien-khai-phase2.sql` (`crm_impl_project_invites`, project RR columns); `startLeaderRoundRobin` on contract approve; `ImplProjectRrWorker` + `POST accept` / `POST assign-leader` / enriched `GET impl-project`; ops-web `ImplementationHandoffCard` Flow B UI.

### Phase 3 — Flow C (plan + CEO + export)

- Plan editor prefilled from `assembledQuoteSheet` included lines (`item_code`, default hours × qty).
- Library add-row picker (364/12).
- Assignee dropdown + overload warning + cost API (CEO only).
- CEO approve → XLSX bytes match template structure (manual diff script).
- **Verify:** Margin math vs quote `grand_total_vnd`; rejected plan creates version 2.

**Status (2026-11-23, implemented LOCAL):** DDL `2026-11-23-trien-khai-phase3.sql` (`crm_impl_plans`, `crm_impl_plan_versions`, `crm_impl_plan_rows`, `project_code`); API under `/api/v1/leads/:id/impl-project/plan/*`; XLSX `KE HOACH MARKETING` export to `data/impl-plans/`; ops-web `ImplPlanCard` on lead Triển Khai step. Flow D **not** built.

### Phase 4 — Flow D (execution)

- Activate `crm_impl_tasks` from approved plan only.
- Submissions + Leader review loop.
- Actual hours reduce capacity query.
- **Verify:** Task not COMPLETED until review accept; hours reflected in assignee API.

**Status (2026-11-23, implemented LOCAL):** DDL `2026-11-23-trienkhai-phase4.sql` (`crm_impl_tasks`, `crm_impl_task_logs`, `crm_impl_task_submissions`, project activation SLA columns); API activate/accept/log/submit/review + `GET impl/tasks/mine`; `ImplTaskWorker` accept/review warn; CR-approved plan syncs active tasks; assignee `free_hours` includes activated task load; ops-web `ImplTaskCard` on lead Triển Khai.

**Fix pass 1 (2026-11-23):** Activation SLA computed on read when `activation_due_at` missing; CR/plan steps no longer regress project status after `DANG_TRIEN_KHAI`; review `decision` required; attachment limits + 15mb JSON on log/submit routes; ops-web section “Task triển khai của tôi” on `/crm/ops/my-tasks`.

### Phase 5 — Hardening & cutover

- Remove legacy implementation handoff columns usage or map to project status.
- Docs/runbook for HR: `quote_role_id` + salary source.
- CEO tower `remind_contract_approval` points to CEO queue.

**Explicit non-goals:** Portal-web, `src/portal`, agency, performance, portal-worker; migrating old `crm_svc_tasks`; per-lead UI hacks.

---

## 12. Open decisions (for product confirm)

1. **Standard hours for cost:** Use `crm_quote_roles.productive_hours` (140), `crm_quote_pricing_config.default_productive_hours`, or `crm_position_rates.hours_per_month` (176)?
2. **Project code format:** Auto `PTT-{YYYY}-{seq}` vs contract number.
3. **crm_delivery_projects:** Merge into `crm_impl_projects` long-term or link as optional `delivery_project_id`?
4. **Presales `crm_marketing_plans`:** Keep separate from post-contract plan (recommended: yes).

---

## Appendix A — Local DB snapshot (2026-11-23 inspection)

- Active staff: **85**; `can_receive_leads`: **32**; `can_receive_solution`: **1**
- `crm_service_items`: **774** total, **364** with `quote_role_id`; **12** task prefix groups
- `crm_svc_tasks`: **11** total, **5** `quote_item` source
- `implementation_status=trien_khai`: **3** presales (2 pending handoff, 1 empty status)
- `crm_contract_approvals`: 3 approved, 2 pending, 1 rejected
- `crm_delivery_projects`: **24**; `crm_marketing_plans`: **56**
- `crm_quote_delivery_alloc`: present; payroll lines: **0**

---

## Appendix B — Code reference index

| Topic | Path |
|-------|------|
| Contract promote + handoff | `services/ptt-crm-api/src/leads-contract/contract-promote-pg.util.ts` |
| Quote task seed (retire) | `services/ptt-crm-api/src/leads-contract/quote-delivery-tasks-pg.util.ts` |
| GDKD guard | `services/ptt-crm-api/src/leads-funnel/guards/staff-leads-gdkd.guard.ts` |
| Implementation handoff | `services/ptt-crm-api/src/leads-funnel/implementation-handoff.pg.util.ts` |
| Plan from quote | `services/ptt-crm-api/src/leads-funnel/quote-sheet.util.ts` (`implementationPlanFromSheet`) |
| Library 12 groups | `services/ptt-crm-api/src/p13/catalog/catalog-library-xlsx.ts` |
| Contract UI | `services/ops-web/src/components/crm/LeadDealFilesCard.tsx` |
| Handoff card | `services/ops-web/src/components/crm/ImplementationHandoffCard.tsx` |

---

*Phase 0 complete — no code/DB changes applied; this document is the sole artifact.*