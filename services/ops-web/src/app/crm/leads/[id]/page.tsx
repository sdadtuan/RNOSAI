'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { StaffPageShell } from '@/components/layout';
import { LeadFunnelPanel } from '@/components/LeadFunnelPanel';
import { LeadSalesPipelineTab } from '@/components/crm/LeadSalesPipelineTab';
import { isLeadPipelineTabEnabled } from '@/lib/crm/lead-pipeline-flags';
import {
  defaultLeadWorkspaceTab,
  mapLegacyHashToPipeline,
  shouldShowPipelineTab,
  type LeadWorkspaceDesktopTab,
} from '@/lib/crm/lead-pipeline-tab.util';
import type {
  ConsultGateState,
  FunnelPrimaryAction,
  IntakeStepSummary,
  PresalesFunnelStepKey,
} from '@/lib/crm/funnel-stepper.types';
import { resolveActiveStep, summarizeLeadIntake } from '@/lib/crm/funnel-stepper.util';
import { resolveLeadQuoteOpenHref } from '@/lib/crm/sales-quote-open.util';
import { LeadConsultWorkspace } from '@/components/LeadConsultWorkspace';
import { SolutionCaseDesk } from '@/components/crm/SolutionCaseDesk';
import { AmHandoffDesk } from '@/components/crm/am/AmHandoffDesk';
import { SalesOrLegacyLeadLayout } from '@/components/crm/sales/SalesLeadDesk';
import { QuoteCasePanel } from '@/components/crm/QuoteCasePanel';
import { ImplementationHandoffCard } from '@/components/crm/ImplementationHandoffCard';
import { ImplTrienKhaiWorkspace } from '@/components/crm/ImplTrienKhaiWorkspace';
import { LeadQuoteSheet } from '@/components/crm/LeadQuoteSheet';
import { SalesDiscoveryReadOnlyPanel } from '@/components/crm/discovery/SalesDiscoveryReadOnly';
import { LeadLockedBadge } from '@/components/crm/LeadLockedBadge';
import { AiOrchestratorDealCard } from '@/components/crm/ai-orchestrator/AiOrchestratorDealCard';
import { AiContinueButton } from '@/components/crm/ai-orchestrator/AiContinueButton';
import { LeadContractSubmitCard, LeadDealFilesCard } from '@/components/crm/LeadDealFilesCard';
import { LeadDeliveryKpi } from '@/components/crm/LeadDeliveryKpi';
import { LeadExecutionStep7 } from '@/components/crm/execution/LeadExecutionStep7';
import { LeadStepHero } from '@/components/crm/LeadStepHero';
import { isBaoGiaKanbanColumn, localizeLeadStatusOptions, normalizeLeadStatus } from '@/lib/crm/lead-status';
import { type LeadContractFlowSummary } from '@/lib/crm/lead-contract-flow';
import { LeadAttributionChips } from '@/components/crm/LeadAttributionChips';
import { LeadDuplicateNotice } from '@/components/crm/LeadDuplicateNotice';
import { isAccountExecutive, isAccountManager, isGdkdContractDesk, isMarketingLeader, isSuperAdmin } from '@/lib/crm/lead-ae-visibility';
import { isCeoPosition } from '@/lib/auth/post-login-path.util';
import { LeadContactActions } from '@/components/crm/LeadContactActions';
import { LeadJourneyStepper } from '@/components/crm/LeadJourneyStepper';
import { LeadHandoffTimeline } from '@/components/crm/LeadHandoffTimeline';
import { LeadNextActionCard } from '@/components/crm/LeadNextActionCard';
import { SalesCockpitDrawer } from '@/components/crm/SalesCockpitDrawer';
import { LeadMobileCallBar } from '@/components/crm/LeadMobileCallBar';
import { LeadDetailHero } from '@/components/crm/LeadDetailHero';
import { HideLeadButton } from '@/components/crm/HideLeadButton';
import { PresalesSolutionHandoffBanner } from '@/components/PresalesSolutionHandoffBanner';
import { LeadPartyCard, emptyLeadParty, type LeadPartyFormValue } from '@/components/crm/LeadPartyCard';
import { LeadStageRecords } from '@/components/crm/LeadStageRecords';
import { bantDetailHref, LeadPipelineIntakePanel } from '@/components/crm/LeadPipelineIntakePanel';
import { LeadPropertyRail } from '@/components/crm/LeadPropertyRail';
import { getQtQuotes } from '@/lib/crm/qt-api';
import { LeadSlaCarePanel } from '@/components/crm/LeadSlaCarePanel';
import { LeadFrSlaPanel } from '@/components/crm/LeadFrSlaPanel';
import { ClosedLoopPanel } from '@/components/crm/ClosedLoopPanel';
import { LeadCopilotPanel } from '@/components/ai/LeadCopilotPanel';
import { LeadHistoryTab } from '@/components/crm/LeadHistoryTab';
import { firstAcceptorName, mergeLeadCareHistory, presentOwnerChanges, resolveActorDisplayName, resolveStaffDisplayName } from '@/lib/crm/lead-history';
import { LeadOwnerReassignControl, currentOwnerIdForKind, ownerKindFromHandoffStep, type LeadOwnerKind } from '@/components/crm/LeadOwnerReassignControl';
import {
  leadFlowKindLabel,
  resolveLeadFlowKindFromLead,
  showB2bSalesFlowBar,
} from '@/lib/crm/lead-flow-kind';
import {
  deriveS0IntakeGo,
  resolveLeadStageVisibility,
} from '@/lib/crm/lead-stage-visibility';
import {
  canViewCrmLeadDetail,
  resolvePresalesSolutionCaps,
} from '@/lib/crm/presales-solution-caps';
import {
  LEAD_CONSULT_TAB_HASH,
  showLeadConsultTab,
} from '@/lib/crm/lead-consult-tab.util';
import { aiCopilotEnabled } from '@/lib/ai-flags';
import { dealRoomEnabled } from '@/lib/crm/deal-room-flags';
import { resolveLeadNextAction, type NextActionKind } from '@/lib/crm/lead-next-action';
import { setLeadPageNextHint } from '@/lib/crm/lead-page-next-hint';
import { flowTimesFromFunnel, handoffFlowStatusLabel, isQuoteAwaitingCeo, resolveHandoffFlow, withSubmittedToCeoFlowInput } from '@/lib/crm/handoff-flow.util';
import { contractCreateReady, contractSubmitReady } from '@/lib/crm/lead-contract-ready';
import {
  funnelAssignedAmId,
  funnelB2Complete,
  funnelPresalesStage,
  normalizeAgencyClientId,
} from '@/lib/crm/funnel-snapshot.util';
import { leadMeetingPrepEnabled } from '@/lib/crm/lmp-flags';
import {
  applyLeadMeetingPrepOfferLadder,
  fetchLeadMeetingPrep,
  runLeadMeetingPrep,
  selectLeadMeetingPrepEntity,
} from '@/lib/lead-meeting-prep-api';
import { buildM1Script } from '@/app/crm/leads/meeting-prep/m1-script.util';
import { buildM2HandoffBrief } from '@/app/crm/leads/meeting-prep/m2-handoff.util';
import type { LeadMeetingPrepResponse } from '@/app/crm/leads/meeting-prep/lead-meeting-prep.types';
import { LeadMeetingPrepPanel } from '@/app/crm/leads/meeting-prep/LeadMeetingPrepPanel';
import { PostCallDebriefModal } from '@/app/crm/leads/meeting-prep/PostCallDebriefModal';
import { ShortCallDebriefModal } from '@/app/crm/leads/meeting-prep/ShortCallDebriefModal';
import {
  assignLead,
  fetchCatalogBundle,
  fetchDiscoveryOptions,
  fetchMarketingPlanGateForLead,
  fetchCrmStaffList,
  fetchLead,
  fetchLeadContractReadiness,
  fetchIntakeSessions,
  fetchLeadFunnel,
  fetchLeadPresalesConsultGate,
  fetchLeadActivities,
  fetchLeadAttribution,
  fetchLeadAudit,
  fetchLeadCopilotContext,
  fetchLeadStatusOptions,
  handoffLeadToSolution,
  advanceLeadPresales,
  claimLeadSolution,
  ensureLeadPresales,
  releaseLeadToSales,
  patchLead,
  staffMe,
  staffRefresh,
  type CatalogServiceRow,
  type CrmStaffRow,
  type LeadActivityRow,
  type LeadAttributionData,
  type LeadAuditBundle,
  type LeadCopilotContext,
  type IntakeSessionRow,
  type LeadFunnelSnapshot,
  type LeadRow,
  type LeadStatusOptionsResponse,
} from '@/lib/api';
import {
  clearSession,
  getAccessToken,
  getRefreshToken,
  getStoredUser,
  hasCap,
  canViewLmp,
  updateAccessToken,
  updateStoredUser,
  type StoredStaffUser,
} from '@/lib/auth';
import { ActionErrorToast, ActionSuccessToast } from '@/components/ui/ActionToast';

type LeadDetailTab = 'detail' | 'history' | 'ai';
type B2bOverviewTab = 'overview' | 'consult';

async function copyLeadContact(value: string, label: string, onDone: (msg: string) => void) {
  const trimmed = value.trim();
  if (!trimmed) return;
  try {
    await navigator.clipboard.writeText(trimmed);
    onDone(`Đã copy ${label} vào clipboard.`);
  } catch {
    onDone(`Không copy được ${label}.`);
  }
}

function useLeadDetailLayout() {
  const [layout, setLayout] = useState({ desktop: false, tablet: false, mobile: true });

  useEffect(() => {
    const mqDesktop = window.matchMedia('(min-width: 1280px)');
    const mqTablet = window.matchMedia('(min-width: 1024px)');

    const sync = () => {
      const w = window.innerWidth;
      setLayout({
        desktop: w >= 1280,
        tablet: w >= 1024 && w < 1280,
        mobile: w < 1024,
      });
    };

    sync();
    mqDesktop.addEventListener('change', sync);
    mqTablet.addEventListener('change', sync);
    window.addEventListener('resize', sync);
    return () => {
      mqDesktop.removeEventListener('change', sync);
      mqTablet.removeEventListener('change', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);

  return layout;
}

function useNetworkOnline() {
  const [online, setOnline] = useState(true);

  useEffect(() => {
    const sync = () => setOnline(typeof navigator !== 'undefined' ? navigator.onLine : true);
    sync();
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => {
      window.removeEventListener('online', sync);
      window.removeEventListener('offline', sync);
    };
  }, []);

  return online;
}

export default function CrmLeadDetailPage() {
  const router = useRouter();
  const params = useParams();
  const searchParams = useSearchParams();
  const leadId = Number(params.id);
  const presetServiceSlug = searchParams.get('service_slug')?.trim() || undefined;

  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [lead, setLead] = useState<LeadRow | null>(null);
  const [attribution, setAttribution] = useState<LeadAttributionData | null>(null);
  const [staffOptions, setStaffOptions] = useState<CrmStaffRow[]>([]);
  const [staffDirectory, setStaffDirectory] = useState<CrmStaffRow[]>([]);
  const openLeadIdRef = useRef<number | null>(null);
  const [catalogServices, setCatalogServices] = useState<CatalogServiceRow[]>([]);
  const [activities, setActivities] = useState<LeadActivityRow[]>([]);
  const [audit, setAudit] = useState<LeadAuditBundle | null>(null);
  const [status, setStatus] = useState('');
  const [auditNote, setAuditNote] = useState('');
  const [assignToId, setAssignToId] = useState('');
  const [assignReason, setAssignReason] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [selectedActivityId, setSelectedActivityId] = useState<number | null>(null);
  const [copilotDrawerOpen, setCopilotDrawerOpen] = useState(false);
  const [mobileTab, setMobileTab] = useState<LeadDetailTab>('detail');
  const [b2bPane, setB2bPane] = useState<B2bOverviewTab>('overview');
  const [desktopTab, setDesktopTab] = useState<LeadWorkspaceDesktopTab>('pipeline');
  const userPickedWorkspaceTab = useRef(false);
  const workspaceTabLeadId = useRef<number | null>(null);
  const userPickedPipelineStep = useRef(false);
  const pipelineStepLeadId = useRef<number | null>(null);
  const [pipelineStep, setPipelineStep] = useState<PresalesFunnelStepKey>('b2');
  const [copilotMessage, setCopilotMessage] = useState('');
  const [funnelSnap, setFunnelSnap] = useState<LeadFunnelSnapshot | null>(null);
  const [mpCeoApproved, setMpCeoApproved] = useState(false);
  const [mpPlanId, setMpPlanId] = useState<number | null>(null);
  /** null = đang tải; true = Lead đi theo luồng Marketing Plan → Triển Khai mới */
  const [mpExecutionFlow, setMpExecutionFlow] = useState<boolean | null>(null);
  const [sheetAwaitingCeo, setSheetAwaitingCeo] = useState(false);
  const [intakeSummary, setIntakeSummary] = useState<IntakeStepSummary | null>(null);
  const [consultGate, setConsultGate] = useState<ConsultGateState | null>(null);
  const [contractSummary, setContractSummary] = useState<LeadContractFlowSummary | null>(null);
  const [contractChecks, setContractChecks] = useState<Array<{ key: string; ok: boolean }>>([]);
  const [contractRefresh, setContractRefresh] = useState(0);
  const onContractLoaded = useCallback(
    (summary: LeadContractFlowSummary, checks: Array<{ key: string; ok: boolean }>) => {
      setContractSummary((prev) => {
        if (
          prev &&
          prev.hasContract === summary.hasContract &&
          prev.contractStatus === summary.contractStatus &&
          prev.pendingApproval === summary.pendingApproval &&
          prev.lifecycleId === summary.lifecycleId &&
          (prev.lifecycleStage ?? null) === (summary.lifecycleStage ?? null) &&
          (prev.agencyClientId ?? null) === (summary.agencyClientId ?? null)
        ) {
          return prev;
        }
        return summary;
      });
      const nextChecks = checks.map((c) => ({ key: c.key, ok: c.ok }));
      setContractChecks((prev) => {
        if (
          prev.length === nextChecks.length &&
          prev.every((row, index) => row.key === nextChecks[index]?.key && row.ok === nextChecks[index]?.ok)
        ) {
          return prev;
        }
        return nextChecks;
      });
    },
    [],
  );
  const [statusOptionsApi, setStatusOptionsApi] = useState<LeadStatusOptionsResponse | null>(null);
  const [statusOptionsLoading, setStatusOptionsLoading] = useState(false);
  const [copilotContext, setCopilotContext] = useState<LeadCopilotContext | null>(null);
  const [copilotContextLoading, setCopilotContextLoading] = useState(false);
  const [callDebriefOpen, setCallDebriefOpen] = useState(false);
  const [callDebriefActivityId, setCallDebriefActivityId] = useState<number | null>(null);
  const [terminalDebriefOpen, setTerminalDebriefOpen] = useState(false);
  const [prep, setPrep] = useState<LeadMeetingPrepResponse | null>(null);
  const [companyName, setCompanyName] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [party, setParty] = useState<LeadPartyFormValue>(emptyLeadParty());
  const [partySaving, setPartySaving] = useState(false);
  const [quoteHref, setQuoteHref] = useState<string | null>(null);
  const [salesClaimedAt, setSalesClaimedAt] = useState<string | null>(null);
  const [nbaBusy, setNbaBusy] = useState(false);
  const [b2CallJustPlaced, setB2CallJustPlaced] = useState(false);
  const [cockpitOpen, setCockpitOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [solutionPreviewOpen, setSolutionPreviewOpen] = useState(false);
  useEffect(() => {
    if (!solutionPreviewOpen) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setSolutionPreviewOpen(false);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [solutionPreviewOpen]);
  useEffect(() => {
    setSheetAwaitingCeo(false);
  }, [leadId]);
  const prepPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const funnelReqIdRef = useRef(0);
  const funnelAbortRef = useRef<AbortController | null>(null);
  const layout = useLeadDetailLayout();
  const online = useNetworkOnline();
  const copilotOn = aiCopilotEnabled() && Boolean(funnelSnap?.presales_ai_configured);
  const solutionCaps = useMemo(() => resolvePresalesSolutionCaps(user), [user]);

  const leadFlowKind = useMemo(
    () =>
      (lead ? resolveLeadFlowKindFromLead(lead, funnelSnap) : null) ??
      statusOptionsApi?.lead_flow_kind ??
      'b2b_prospect',
    [lead, funnelSnap, statusOptionsApi?.lead_flow_kind],
  );
  const statusDropdownOptions = localizeLeadStatusOptions(statusOptionsApi?.allowed_next ?? []);
  const statusHints = statusOptionsApi?.hints ?? [];
  const showB2bFlow = showB2bSalesFlowBar(leadFlowKind);
  const quoteStage = normalizeLeadStatus(lead?.status);
  // Báo giá column includes Đàm phán / proposal, not only status bao_gia.
  const inBaoGiaColumn = isBaoGiaKanbanColumn(lead?.status);
  const quoteCasePhase = funnelSnap?.presales?.quote_case?.phase ?? '';
  const superAdmin = isSuperAdmin(user);
  const salesViewer = isAccountExecutive(user) && !superAdmin;
  const quoteWithSale = quoteCasePhase === 'ceo_review' || quoteCasePhase === 'sale_review';
  const showLeadQuoteSheet =
    ((quoteCasePhase === 'chuyen_bao_gia' ||
      quoteCasePhase === 'bao_gia' ||
      quoteCasePhase === 'ceo_review' ||
      quoteCasePhase === 'sale_review') &&
      !salesViewer) ||
    quoteCasePhase === 'hop_dong' ||
    quoteCasePhase === 'trien_khai' ||
    (inBaoGiaColumn && !salesViewer);
  const quoteOpenHref = resolveLeadQuoteOpenHref({
    isSales: salesViewer,
    quoteSheetVisible: showLeadQuoteSheet,
    existingProposalHref: quoteHref,
  });
  const quoteSentBackAt = isQuoteAwaitingCeo(
    {
      quotePhase: quoteCasePhase,
      quoteApprovedAt:
        (funnelSnap?.presales?.quote_case as { quote_approved_at?: string } | undefined)?.quote_approved_at ||
        funnelSnap?.presales?.handoff?.quote_approved_at ||
        (funnelSnap?.presales?.presales as { quote_approved_at?: string } | undefined)?.quote_approved_at,
      quoteSentBackAt:
        funnelSnap?.presales?.handoff?.quote_sent_back_at ||
        (funnelSnap?.presales?.presales as { quote_sent_back_at?: string } | undefined)?.quote_sent_back_at ||
        (funnelSnap?.presales?.quote_case as { quote_sent_back_at?: string } | undefined)?.quote_sent_back_at,
      submittedForCeo: sheetAwaitingCeo,
    },
    sheetAwaitingCeo,
  );
  const quoteSubmittedForFiles =
    quoteSentBackAt ||
    quoteCasePhase === 'ceo_review' ||
    quoteCasePhase === 'sale_review' ||
    quoteCasePhase === 'hop_dong' ||
    quoteCasePhase === 'trien_khai';
  const hourQuoteEdit = inBaoGiaColumn && !quoteWithSale;
  const hourQuoteView =
    quoteWithSale ||
    (!inBaoGiaColumn && ['won', 'chot', 'post_sale', 'trien_khai'].includes(quoteStage));
  const showDealQuoteEntry = hourQuoteEdit || hourQuoteView;
  const presalesStage = funnelPresalesStage(funnelSnap);
  const b2Complete = funnelB2Complete(funnelSnap);
  const intakeGo = deriveS0IntakeGo(presalesStage);
  const stageVis = useMemo(
    () =>
      resolveLeadStageVisibility({
        flowKind: leadFlowKind,
        b2Complete,
        presalesStage,
        intakeGo,
        hasContract: Boolean(contractSummary?.hasContract),
        contractStatus: contractSummary?.contractStatus ?? null,
        dealRoomEnabled: dealRoomEnabled(),
        quoteApproved: quoteCasePhase === 'hop_dong' || quoteCasePhase === 'trien_khai' || superAdmin,
      }),
    [leadFlowKind, b2Complete, intakeGo, presalesStage, contractSummary, quoteCasePhase, superAdmin],
  );
  const showConsultTab = showB2bFlow && showLeadConsultTab(funnelSnap);
  const showLmpTab = leadMeetingPrepEnabled() && showB2bFlow;
  const pipelineTabOn = isLeadPipelineTabEnabled();
  const marketingLeader = isMarketingLeader(user);
  const showPipelineTab =
    pipelineTabOn && shouldShowPipelineTab(leadFlowKind) && canViewCrmLeadDetail(user);
  const useSalesDesk = Boolean(showB2bFlow && lead);
  const prepDeepLink = searchParams.get('prep') === '1';


  useEffect(() => {
    if (!lead) {
      setLeadPageNextHint(null);
      return;
    }
    const viewer = superAdmin
      ? 'admin'
      : salesViewer
        ? 'sales'
        : isAccountManager(user)
          ? 'am'
          : isCeoPosition(user)
            ? 'ceo'
            : 'other';
    const claimed = Boolean(
      (lead as { sales_claimed_at?: string | null }).sales_claimed_at ||
        (lead as { claimed_at?: string | null }).claimed_at ||
        b2Complete ||
        salesClaimedAt,
    );
    const presalesRow = funnelSnap?.presales?.presales as
      | { solution_revision_note?: string; handoff_status?: string }
      | undefined;
    const hintHandoff =
        funnelSnap?.presales?.handoff?.status ?? presalesRow?.handoff_status ?? null;
      setLeadPageNextHint({
      claimed,
      b2Complete,
      presalesStage,
      handoffStatus: hintHandoff,
      quotePhase: quoteCasePhase || null,
      quoteRejected: Boolean(funnelSnap?.presales?.quote_case?.change_note),
      solutionPhase: funnelSnap?.presales?.solution_case?.phase ?? null,
      revisionNote:
        funnelSnap?.presales?.solution_case?.revision_note ||
        presalesRow?.solution_revision_note ||
        null,
      viewer,
      hideBanner:
        (String(hintHandoff || '').toLowerCase() === 'pending' &&
          (viewer === 'am' || viewer === 'admin')) ||
        Boolean(showB2bFlow),
    });
  }, [
    lead,
    b2Complete,
    presalesStage,
    funnelSnap,
    quoteCasePhase,
    superAdmin,
    salesViewer,
    user,
    salesClaimedAt,
    showB2bFlow,
  ]);

  useEffect(() => {
    return () => setLeadPageNextHint(null);
  }, []);

    const nba = useMemo(() => {
    if (!lead) return null;
    return resolveLeadNextAction({
      lmpEnabled: showLmpTab,
      dealRoomEnabled: dealRoomEnabled(),
      phone: lead.phone ?? '',
      email: lead.email ?? '',
      leadStatus: lead.status ?? '',
      b2Complete,
      presalesStage,
      prepStatus: prep?.status ?? null,
      prepStage: prep?.prep_stage ?? null,
      debriefPending: Boolean(prep?.debrief_pending),
      handoffStatus: funnelSnap?.presales?.handoff?.status ?? null,
      hasContract: Boolean(contractSummary?.hasContract),
      contractStatus: contractSummary?.contractStatus ?? null,
      pendingApproval: Boolean(contractSummary?.pendingApproval),
      submitReady: contractSubmitReady(contractChecks),
      createReady: contractCreateReady(contractChecks),
      canWriteContract:
        isSuperAdmin(user) ||
        isAccountManager(user) ||
        isMarketingLeader(user) ||
        (isAccountExecutive(user) &&
          Boolean(contractSummary?.createdBy) &&
          String(contractSummary?.createdBy).trim().toLowerCase() ===
            String(user?.email ?? "").trim().toLowerCase()),
    });
  }, [lead, showLmpTab, b2Complete, presalesStage, prep, contractSummary, contractChecks]);

  const loadPrep = useCallback(async () => {
    const token = getAccessToken();
    if (!showLmpTab || !token) return;
    try {
      const row = await fetchLeadMeetingPrep(token, leadId);
      setPrep(row);
    } catch {
      /* prep is optional on overview */
    }
  }, [showLmpTab, leadId]);

  useEffect(() => {
    if (!showLmpTab || !getAccessToken()) return;
    void loadPrep();
  }, [showLmpTab, loadPrep]);

  useEffect(() => {
    if (prepPollRef.current) {
      clearInterval(prepPollRef.current);
      prepPollRef.current = null;
    }
    const status = prep?.status;
    if (showLmpTab && (status === 'running' || status === 'pending')) {
      prepPollRef.current = setInterval(() => {
        void loadPrep();
      }, 5000);
    }
    return () => {
      if (prepPollRef.current) clearInterval(prepPollRef.current);
    };
  }, [prep?.status, showLmpTab, loadPrep]);

  const reloadFunnel = useCallback(async (access: string) => {
    if (!showB2bFlow) return;
    const reqId = ++funnelReqIdRef.current;
    funnelAbortRef.current?.abort();
    const ac = new AbortController();
    funnelAbortRef.current = ac;
    let funnelIntake: IntakeSessionRow[] = [];
    try {
      const snap = await fetchLeadFunnel(access, leadId, { signal: ac.signal });
      if (reqId !== funnelReqIdRef.current) return;
      setFunnelSnap(snap);
      funnelIntake = (snap.intake_sessions ?? []) as IntakeSessionRow[];
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (err instanceof Error && err.name === 'AbortError') return;
      /* funnel optional until B2 complete */
    }
    if (reqId !== funnelReqIdRef.current) return;
    try {
      const [sessions, gateOut] = await Promise.all([
        fetchIntakeSessions(access, { lead_id: leadId }).catch(() => [] as IntakeSessionRow[]),
        fetchLeadPresalesConsultGate(access, leadId).catch(() => null),
      ]);
      if (reqId !== funnelReqIdRef.current) return;
      const merged = sessions.length ? sessions : funnelIntake;
      setIntakeSummary(summarizeLeadIntake(merged));
      setConsultGate(
        gateOut?.gate ?? {
          ok: false,
          level: 'block',
          messages: ['Chưa đọc được điều kiện giao Solution. Tải lại trang.'],
          requires_confirm: false,
          requires_override: false,
        },
      );
    } catch {
      if (reqId !== funnelReqIdRef.current) return;
      setIntakeSummary(null);
      setConsultGate(null);
    }
  }, [leadId, showB2bFlow]);

  const applyFunnelFromMutation = useCallback((funnel: LeadFunnelSnapshot) => {
    funnelReqIdRef.current += 1;
    funnelAbortRef.current?.abort();
    setFunnelSnap(funnel);
    const access = getAccessToken();
    if (access) void reloadFunnel(access);
  }, [reloadFunnel]);



  const selectWorkspaceTab = useCallback((tab: LeadWorkspaceDesktopTab) => {
    userPickedWorkspaceTab.current = true;
    const y = typeof window !== 'undefined' ? window.scrollY : 0;
    setDesktopTab(tab);
    if (typeof window === 'undefined') return;
    const hold = () => window.scrollTo(0, y);
    requestAnimationFrame(hold);
    window.setTimeout(hold, 0);
  }, []);

  useEffect(() => {
    function openCallHistory() {
      userPickedWorkspaceTab.current = true;
      setMobileTab('history');
      selectWorkspaceTab('history');
      window.setTimeout(() => {
        document.getElementById('lead-call-history')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 280);
    }
    window.addEventListener('sld:open-call-history', openCallHistory);
    return () => window.removeEventListener('sld:open-call-history', openCallHistory);
  }, [selectWorkspaceTab]);

  const openConsultTab = useCallback(() => {
    userPickedWorkspaceTab.current = true;
    setB2bPane('consult');
    setDesktopTab('consult');
    setMobileTab('detail');
    if (typeof window !== 'undefined') {
      const base = window.location.pathname + window.location.search;
      window.history.replaceState(null, '', `${base}${LEAD_CONSULT_TAB_HASH}`);
      if (!isLeadPipelineTabEnabled()) {
        requestAnimationFrame(() => {
          document.getElementById('funnel-presales')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      }
    }
  }, []);

  const openMeetingPrepTab = useCallback(() => {
    setCockpitOpen(true);
    setMobileTab('detail');
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('prep') !== '1') {
      url.searchParams.set('prep', '1');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, []);

  const closeCockpit = useCallback(() => {
    setCockpitOpen(false);
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('prep') === '1') {
      url.searchParams.delete('prep');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, []);

  const openOverviewTab = useCallback(() => {
    userPickedWorkspaceTab.current = true;
    setB2bPane('overview');
    setDesktopTab(marketingLeader ? 'history' : 'pipeline');
    setMobileTab('detail');
  }, [marketingLeader]);

  const onNbaSelectEntity = useCallback(async (entityId: string) => {
    const token = getAccessToken();
    if (!token) return;
    setNbaBusy(true);
    setError('');
    try {
      const out = await selectLeadMeetingPrepEntity(token, leadId, entityId);
      setPrep(out.prep);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chọn pháp nhân thất bại');
    } finally {
      setNbaBusy(false);
    }
  }, [leadId]);

  const onNbaAction = useCallback(async (kind: NextActionKind) => {
    const token = getAccessToken();
    switch (kind) {
      case 'edit_contact': {
        const el =
          document.getElementById('lead-contact-actions') ??
          document.querySelector('.lead-detail-hero');
        el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        break;
      }
      case 'save_company_run_prep': {
        if (!token) return;
        setNbaBusy(true);
        setError('');
        try {
          const out = await runLeadMeetingPrep(token, leadId, {
            company_name: companyName.trim(),
            website_url: websiteUrl.trim() || undefined,
          });
          setPrep(out.prep);
          await loadPrep();
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Chạy prep thất bại');
        } finally {
          setNbaBusy(false);
        }
        break;
      }
      case 'select_entity':
      case 'wait_prep':
        break;
      case 'open_cockpit':
        openMeetingPrepTab();
        break;
      case 'copy_script': {
        if (prep?.status === 'ready') {
          const script = buildM1Script(prep);
          const text = script.fullTalkTrack || script.opening;
          if (!text.trim()) {
            setError('SCI chưa sẵn sàng');
            break;
          }
          try {
            await navigator.clipboard.writeText(text);
            setMessage('Đã copy script vào clipboard.');
          } catch {
            setError('Không copy được script.');
          }
        } else {
          setError('SCI chưa sẵn sàng');
        }
        break;
      }
      case 'complete_b2':
        document.getElementById('funnel-b2')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        break;
      case 'open_intake':
        router.push(`/crm/leads/${leadId}?tab=pipeline&step=intake_bant`);
        break;
      case 'copy_m2_brief': {
        if (prep) {
          const brief = buildM2HandoffBrief(prep);
          const text = brief.fullTalkTrack || brief.opening;
          if (text.trim()) {
            try {
              await navigator.clipboard.writeText(text);
              setMessage('Đã copy brief M2 vào clipboard.');
            } catch {
              openConsultTab();
            }
            break;
          }
        }
        openConsultTab();
        break;
      }
      case 'open_consult':
        openConsultTab();
        break;
      case 'wait_handoff':
        break;
      case 'handoff_solution': {
        if (!token) return;
        if (typeof window !== 'undefined' && !window.confirm('Xác nhận Submit to AM? Lead sẽ vào Chờ Solutions.')) return;
        setNbaBusy(true);
        setError('');
        try {
          const first = await handoffLeadToSolution(token, leadId, { confirm: true });
          setFunnelSnap(first.funnel);
          setMessage('Đã Submit to AM — lead vào Chờ Solutions');
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Submit to AM thất bại';
          if (/override/i.test(msg) && typeof window !== 'undefined') {
            const reason = window.prompt('Director override — nhập lý do:');
            if (!reason?.trim()) {
              setError('Cần lý do override');
              break;
            }
            try {
              const retry = await handoffLeadToSolution(token, leadId, {
                confirm: true,
                override_reason: reason.trim(),
              });
              setFunnelSnap(retry.funnel);
              setMessage('Đã Submit to AM (override)');
            } catch (retryErr) {
              setError(retryErr instanceof Error ? retryErr.message : 'Submit to AM thất bại');
            }
          } else {
            setError(msg);
          }
        } finally {
          setNbaBusy(false);
        }
        break;
      }
      case 'advance_presales': {
        if (!token) return;
        if (typeof window !== 'undefined' && !window.confirm('Xác nhận chuyển sang Chờ báo giá?')) return;
        setNbaBusy(true);
        setError('');
        try {
          const out = await advanceLeadPresales(token, leadId, { confirm: true });
          setFunnelSnap(out.funnel);
          setMessage('Đã chuyển giai đoạn pre-sales');
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Chuyển giai đoạn thất bại';
          if (/override/i.test(msg) && typeof window !== 'undefined') {
            const reason = window.prompt('Director override — nhập lý do:');
            if (!reason?.trim()) {
              setError('Cần lý do override');
              break;
            }
            try {
              const retry = await advanceLeadPresales(token, leadId, {
                confirm: true,
                override_reason: reason.trim(),
              });
              setFunnelSnap(retry.funnel);
              setMessage('Đã chuyển giai đoạn pre-sales (override)');
            } catch (retryErr) {
              setError(retryErr instanceof Error ? retryErr.message : 'Chuyển giai đoạn thất bại');
            }
          } else {
            setError(msg);
          }
        } finally {
          setNbaBusy(false);
        }
        break;
      }
      case 'open_deal_room':
        router.push(`/crm/leads/${leadId}/deal-room`);
        break;
      case 'apply_offer_ladder': {
        if (!token) return;
        setNbaBusy(true);
        setError('');
        try {
          const out = await applyLeadMeetingPrepOfferLadder(token, leadId);
          setMessage(`Proposal #${out.proposal_id} — mở editor để chỉnh`);
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Tạo báo giá thất bại');
        } finally {
          setNbaBusy(false);
        }
        break;
      }
      case 'submit_debrief':
        setTerminalDebriefOpen(true);
        break;
      case 'add_activity':
        userPickedWorkspaceTab.current = true;
        setMobileTab('detail');
        setDesktopTab('history');
        requestAnimationFrame(() => {
          document.getElementById('lead-activity-history')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        break;
      case 'create_contract': {
        document.getElementById('lead-contract')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        document.getElementById('lead-contract-amount')?.focus();
        break;
      }
      case 'submit_contract': {
        document.getElementById('lead-contract')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        document.getElementById('lead-contract-submit')?.focus();
        break;
      }
      case 'wait_contract_approval':
        break;
      case 'open_contract_hub':
        router.push('/crm/hub?hub_tab=contracts');
        break;
      default:
        break;
    }
  }, [
    companyName,
    websiteUrl,
    leadId,
    loadPrep,
    openMeetingPrepTab,
    openConsultTab,
    prep,
    router,
  ]);

  const onPipelineFunnelPrimaryAction = useCallback(
    async (action: FunnelPrimaryAction) => {
      const token = getAccessToken();
      if (!token) return;

      if (action.kind === 'ensure_presales') {
        setNbaBusy(true);
        setError('');
        try {
          const slug =
            presetServiceSlug?.trim() ||
            catalogServices[0]?.slug ||
            'dich-vu-seo-tong-the';
          const out = await ensureLeadPresales(token, leadId, slug);
          setFunnelSnap(out.funnel);
          setMessage('Đã bắt đầu pre-sales');
          setPipelineStep('intake_bant');
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Bắt đầu pre-sales thất bại');
        } finally {
          setNbaBusy(false);
        }
        return;
      }

      if (action.kind === 'handoff_solution') {
        await onNbaAction('handoff_solution');
        return;
      }

      if (action.kind === 'advance_presales') {
        await onNbaAction('advance_presales');
        return;
      }

      if (action.kind === 'claim_solution') {
        setNbaBusy(true);
        setError('');
        try {
          const out = await claimLeadSolution(token, leadId);
          applyFunnelFromMutation(out.funnel);
          setMessage('Đã claim Solution');
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Claim Solution thất bại');
        } finally {
          setNbaBusy(false);
        }
        return;
      }

      if (action.kind === 'release_to_sales') {
        setNbaBusy(true);
        setError('');
        try {
          const out = await releaseLeadToSales(token, leadId);
          applyFunnelFromMutation(out.funnel);
          setMessage('Đã trả Sales');
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Trả Sales thất bại');
        } finally {
          setNbaBusy(false);
        }
      }
    },
    [catalogServices, leadId, onNbaAction, presetServiceSlug, applyFunnelFromMutation],
  );

  const reloadStatusOptions = useCallback(async (access: string) => {
    setStatusOptionsLoading(true);
    try {
      const opts = await fetchLeadStatusOptions(access, leadId);
      setStatusOptionsApi(opts);
      setStatus((prev) => {
        const allowedIds = new Set(opts.allowed_next.map((row) => row.id));
        if (allowedIds.has(prev)) return prev;
        return opts.current_status;
      });
    } catch {
      setStatusOptionsApi(null);
    } finally {
      setStatusOptionsLoading(false);
    }
  }, [leadId]);

  const ensureAuth = useCallback(async (): Promise<string | null> => {
    let access = getAccessToken();
    if (!access) {
      router.replace('/login');
      return null;
    }
    const cached = getStoredUser();
    if (cached) setUser(cached);
    if (cached && canViewCrmLeadDetail(cached)) return access;
    try {
      const me = await staffMe(access);
      setUser(me);
      updateStoredUser(me);
      if (!canViewCrmLeadDetail(me)) {
        setError('Cần quyền xem lead (crm_leads.view hoặc crm_presales_solution.view)');
        return null;
      }
      return access;
    } catch {
      const refresh = getRefreshToken();
      if (!refresh) {
        clearSession();
        router.replace('/login');
        return null;
      }
      const out = await staffRefresh(refresh);
      updateAccessToken(out.access_token);
      access = out.access_token;
      const me = await staffMe(access);
      setUser(me);
      updateStoredUser(me);
      if (!canViewCrmLeadDetail(me)) {
        setError('Cần quyền xem lead (crm_leads.view hoặc crm_presales_solution.view)');
        return null;
      }
      return access;
    }
  }, [router]);

  const reloadTimeline = useCallback(async (access: string) => {
    const [acts, aud] = await Promise.all([
      fetchLeadActivities(access, leadId),
      fetchLeadAudit(access, leadId),
    ]);
    setActivities(acts);
    setAudit(aud);
  }, [leadId]);

  const reloadCopilotContext = useCallback(async (access: string) => {
    setCopilotContextLoading(true);
    try {
      const ctx = await fetchLeadCopilotContext(access, leadId);
      setCopilotContext(ctx);
      if (ctx.catalog?.services?.length) {
        setCatalogServices(
          ctx.catalog.services.map((svc, index) => ({
            id: index + 1,
            slug: svc.slug,
            name: svc.name,
            description: svc.description,
            sort_order: index,
            active: true,
          })),
        );
      }
    } catch {
      setCopilotContext(null);
    } finally {
      setCopilotContextLoading(false);
    }
  }, [leadId]);

  useEffect(() => {
    if (!Number.isFinite(leadId) || leadId <= 0) {
      setError('Lead ID không hợp lệ');
      setLoading(false);
      return;
    }
    void (async () => {
      const access = await ensureAuth();
      if (!access) {
        setLoading(false);
        return;
      }
      if (openLeadIdRef.current !== leadId) setLoading(true);
      setError('');
      setLoadError('');
      let row: Awaited<ReturnType<typeof fetchLead>>;
      try {
        row = await fetchLead(access, leadId);
      } catch (err) {
        const loadMsg = err instanceof Error ? err.message : 'Tải lead thất bại';
        setLoadError(loadMsg);
        setError(loadMsg);
        setLoading(false);
        return;
      }
      setLead(row);
      openLeadIdRef.current = leadId;
      setParty({
        company_name: row.company_name ?? '',
        company_address: row.company_address ?? '',
        phone: row.phone ?? '',
        email: row.email ?? '',
        logo_asset_id: row.logo_asset_id ?? '',
        full_name: row.full_name ?? '',
      });
      setStatus(row.status || 'moi');
      void getQtQuotes(access, { q: `LD-${leadId}`, page_size: 1 })
        .then((list) => {
          const existing = list.items.find((item) => item.lead_code === `LD-${leadId}` || item.id);
          setQuoteHref(existing ? `/crm/proposals/${existing.id}` : `/crm/proposals/new?lead_id=${leadId}`);
        })
        .catch(() => setQuoteHref(`/crm/proposals/new?lead_id=${leadId}`));
      try {
        const [catalog, attr, staffOut, discoveryOpts] = await Promise.all([
          fetchCatalogBundle(access).catch(() => null),
          fetchLeadAttribution(access, leadId).catch(() => null),
          fetchCrmStaffList(access).catch(() => ({ staff: [] as CrmStaffRow[], summary: {} })),
          fetchDiscoveryOptions(access).catch(() => null),
        ]);
        setAttribution(attr);
        const allStaff = (staffOut.staff ?? []).filter((s) => s.active !== 0);
        const assignable = allStaff.filter((s) => s.can_receive_leads !== false);
        if (allStaff.length) setStaffDirectory(allStaff);
        if (assignable.length) {
          setStaffOptions(assignable);
        } else if (catalog?.staff?.length) {
          const fallback = catalog.staff.map((s) => ({
            id: s.id,
            name: s.name,
            internal_code: s.internal_code,
            phone: '',
            email: '',
            job_title: '',
            department: '',
            active: 1,
            can_receive_leads: true,
          }));
          setStaffOptions(fallback);
          if (!allStaff.length) setStaffDirectory(fallback);
        }
        const libraryServices = (discoveryOpts?.service_groups ?? [])
          .flatMap((group) => group.services ?? [])
          .map((service, index) => ({
            id: index + 1,
            slug: String(service.slug ?? '').trim(),
            name: String(service.name ?? service.slug ?? '').trim(),
            description: '',
            sort_order: index,
            active: true,
          }))
          .filter((service) => service.slug && service.name);
        if (libraryServices.length) {
          setCatalogServices(libraryServices);
        } else if (catalog?.services?.length) {
          setCatalogServices(catalog.services.filter((service) => service.active));
        }
        await Promise.all([
          reloadTimeline(access),
          reloadStatusOptions(access),
          reloadCopilotContext(access),
          showB2bSalesFlowBar(resolveLeadFlowKindFromLead(row, null))
            ? reloadFunnel(access)
            : Promise.resolve(),
        ]);
      } catch {
        /* Hồ sơ đã hiện. Phần phụ không chặn trang. */
      } finally {
        setLoading(false);
      }
    })();
  }, [ensureAuth, leadId, reloadCopilotContext, reloadFunnel, reloadTimeline, reloadStatusOptions]);

  const accessToken = getAccessToken();

  useEffect(() => {
    setMpCeoApproved(false);
    setMpPlanId(null);
    setMpExecutionFlow(null);
    if (!accessToken || !leadId) return;
    let cancelled = false;
    void fetchMarketingPlanGateForLead(accessToken, leadId)
      .then((out) => {
        if (cancelled) return;
        const gate = out.gate;
        setMpCeoApproved(gate?.workflow_status === 'approved');
        setMpPlanId(gate?.plan_id && gate.plan_id > 0 ? gate.plan_id : null);
        setMpExecutionFlow(Boolean(gate?.required) || gate?.workflow_status === 'approved');
      })
      .catch(() => {
        if (cancelled) return;
        setMpCeoApproved(false);
        setMpPlanId(null);
        setMpExecutionFlow(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken, leadId, contractRefresh, funnelSnap?.presales?.quote_case?.phase]);
  const canHideLead = Boolean(
    lead &&
      !lead.lead_locked &&
      accessToken &&
      (superAdmin ||
        hasCap(user, 'crm_leads', 'edit') ||
        hasCap(user, 'crm_leads', 'assign') ||
        hasCap(user, 'crm_presales_solution', 'edit')),
  );
  const hideLeadAction =
    lead?.lead_lock_kind === 'hidden' ? (
      <LeadLockedBadge kind="hidden" />
    ) : canHideLead && accessToken ? (
      <HideLeadButton
        token={accessToken}
        leadId={leadId}
        variant="desk"
        afterHideHref={superAdmin ? '/crm/leads/hidden' : '/crm/leads'}
        onError={setError}
      />
    ) : null;

  useEffect(() => {
    setContractSummary(null);
    setContractChecks([]);
    setB2CallJustPlaced(false);
  }, [leadId]);

  useEffect(() => {
    if (!accessToken || !showB2bFlow) return;
    let cancelled = false;
    void fetchLeadContractReadiness(accessToken, leadId)
      .then((data) => {
        if (cancelled) return;
        onContractLoaded(
          {
            hasContract: Boolean(data.contract),
            contractStatus: data.contract?.status ?? null,
            pendingApproval: data.approval?.status === 'pending',
            lifecycleId:
              data.lifecycle_id != null && data.lifecycle_id > 0 ? data.lifecycle_id : null,
            lifecycleStage: data.lifecycle_stage ?? null,
            agencyClientId: normalizeAgencyClientId(data.contract?.agency_client_id),
            createdBy: data.contract?.created_by ?? null,
          },
          data.checks ?? [],
        );
      })
      .catch(() => {
        if (cancelled) return;
        onContractLoaded(
          {
            hasContract: false,
            contractStatus: null,
            pendingApproval: false,
            lifecycleId: null,
          },
          [],
        );
      });
    return () => {
      cancelled = true;
    };
  }, [leadId, showB2bFlow, contractRefresh, accessToken, onContractLoaded]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!window.location.hash.startsWith('#lead-contract')) return;
    if (desktopTab !== 'contract') return;
    const targetId = window.location.hash.slice(1);
    const timer = window.setTimeout(() => {
      document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [desktopTab, contractSummary]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncHash = () => {
      if (window.location.hash === LEAD_CONSULT_TAB_HASH && showLeadConsultTab(funnelSnap)) {
        openConsultTab();
      }
    };
    syncHash();
    window.addEventListener('hashchange', syncHash);
    return () => window.removeEventListener('hashchange', syncHash);
  }, [funnelSnap, openConsultTab]);

  useEffect(() => {
    if (!showPipelineTab) return;
    if (marketingLeader) {
      setDesktopTab((current) => (current === 'pipeline' ? 'history' : current));
      return;
    }
    if (workspaceTabLeadId.current !== leadId) {
      userPickedWorkspaceTab.current = false;
      workspaceTabLeadId.current = leadId;
    }
    if (userPickedWorkspaceTab.current) return;
    const hash = typeof window !== 'undefined' ? window.location.hash : '';
    const mapped = mapLegacyHashToPipeline(hash, funnelPresalesStage(funnelSnap));
    const tab = defaultLeadWorkspaceTab({
      flowKind: leadFlowKind,
      status,
      contractActive: Boolean(
        contractSummary?.hasContract && contractSummary.contractStatus === 'active',
      ),
      hash,
      searchTab: searchParams.get('tab'),
      showConsult: showConsultTab,
      showLmp: showLmpTab,
    });
    setDesktopTab(tab);
    if (pipelineStepLeadId.current !== leadId) {
      userPickedPipelineStep.current = false;
      pipelineStepLeadId.current = leadId;
    }
    const stepFromQuery = searchParams.get('step') as PresalesFunnelStepKey | null;
    if (mapped) {
      setPipelineStep(mapped.step);
    } else if (stepFromQuery) {
      setPipelineStep(stepFromQuery);
    } else if (!userPickedPipelineStep.current) {
      // Follow the live funnel step so a lead already past B2 (Báo giá / Hợp đồng)
      // does not reopen the stale Liên hệ lần đầu panel with a ticking 15-minute clock.
      const resolved = resolveActiveStep({
        funnel: funnelSnap,
        consultGate,
        intakeSummary,
        context: 'lead_detail',
      });
      if (resolved) setPipelineStep(resolved);
    }
  }, [
    showPipelineTab,
    leadId,
    funnelSnap,
    status,
    contractSummary,
    searchParams,
    showConsultTab,
    showLmpTab,
    leadFlowKind,
    marketingLeader,
    consultGate,
    intakeSummary,
  ]);

  useEffect(() => {
    if (prepDeepLink && showLmpTab) {
      openMeetingPrepTab();
    }
  }, [prepDeepLink, showLmpTab, openMeetingPrepTab]);

  useEffect(() => {
    if (!showConsultTab && b2bPane === 'consult') {
      setB2bPane('overview');
    }
    if (!showLmpTab) {
      setCockpitOpen(false);
    }
  }, [showConsultTab, showLmpTab, b2bPane]);

  useEffect(() => {
    const access = getAccessToken();
    if (!access || !lead) return;
    void reloadStatusOptions(access);
  }, [lead?.status, lead?.id, b2Complete, reloadStatusOptions]);

  async function onSaveParty() {
    if (!user || !lead) return;
    if (!hasCap(user, 'crm_leads', 'edit')) {
      setError('Không có quyền sửa thông tin khách');
      return;
    }
    const access = getAccessToken();
    if (!access) {
      router.replace('/login');
      return;
    }
    setPartySaving(true);
    setError('');
    try {
      const updated = await patchLead(access, lead.id, {
        company_name: party.company_name,
        company_address: party.company_address,
        phone: party.phone,
        email: party.email,
      });
      setLead(updated);
      setParty({
        company_name: updated.company_name ?? party.company_name,
        company_address: updated.company_address ?? party.company_address,
        phone: updated.phone ?? party.phone,
        email: updated.email ?? party.email,
        logo_asset_id: updated.logo_asset_id ?? party.logo_asset_id,
        full_name: updated.full_name ?? party.full_name,
      });
      setMessage('Đã lưu thông tin khách trên Lead.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không lưu được thông tin khách');
    } finally {
      setPartySaving(false);
    }
  }

  async function onSaveStatus(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !lead) return;
    if (!hasCap(user, 'crm_leads', 'edit')) {
      setError('Không có quyền sửa trạng thái');
      return;
    }
    const access = getAccessToken();
    if (!access) {
      router.replace('/login');
      return;
    }
    if (status.trim() === lead.status) {
      setMessage('Trạng thái không đổi');
      return;
    }
    const terminalStatuses = ['chot', 'won', 'post_sale', 'lost'];
    if (terminalStatuses.includes(status.trim()) && auditNote.trim().length < 3) {
      setError('Cần ghi chú audit ≥ 3 ký tự khi chốt / won / lost.');
      return;
    }

    setSaving(true);
    setError('');
    setMessage('');
    try {
      const updated = await patchLead(access, leadId, {
        status: status.trim(),
        audit_note: auditNote.trim(),
      });
      setLead(updated);
      setStatus(updated.status || status);
      setAuditNote('');
      setMessage('Đã lưu trạng thái + audit');
      await reloadTimeline(access);
      await reloadStatusOptions(access);
      await reloadCopilotContext(access);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lưu thất bại');
    } finally {
      setSaving(false);
    }
  }

  async function onAssign(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !lead) return;
    if (!hasCap(user, 'crm_leads', 'assign')) {
      setError('Không có quyền phân lead');
      return;
    }
    const toId = Number(assignToId);
    const reason = assignReason.trim();
    if (!Number.isFinite(toId) || toId <= 0) {
      setError('Chọn nhân viên nhận lead');
      return;
    }
    if (reason.length < 3) {
      setError('Cần ghi lý do phân lại (≥ 3 ký tự)');
      return;
    }
    const access = getAccessToken();
    if (!access) {
      router.replace('/login');
      return;
    }

    setAssigning(true);
    setError('');
    setMessage('');
    try {
      const updated = await assignLead(access, leadId, { to_user_id: toId, reason });
      setLead(updated);
      setAssignToId('');
      setAssignReason('');
      setAssignOpen(false);
      setMessage('Đã phân lead');
      await reloadTimeline(access);
      await reloadCopilotContext(access);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Phân lead thất bại');
    } finally {
      setAssigning(false);
    }
  }

  function logout() {
    clearSession();
    router.push('/login');
  }

  const ownerLabel = useMemo(() => {
    if (!lead?.owner_id) return null;
    const fromApi = lead.owner_name?.trim();
    if (fromApi) return fromApi;
    const staff = staffOptions.find((s) => s.id === lead.owner_id);
    return staff ? staff.name : `#${lead.owner_id}`;
  }, [lead?.owner_id, lead?.owner_name, staffOptions]);

  const aeViewer = isAccountExecutive(user);
  const careHistory = useMemo(
    () => mergeLeadCareHistory(activities, audit?.status_logs ?? []),
    [activities, audit],
  );
  const ownerHistoryInputs = useMemo(() => {
    const assign = (audit?.assignment_logs ?? []).map((row) => ({
      id: row.id,
      from_user_id: row.from_user_id,
      to_user_id: row.to_user_id,
      from_name: resolveStaffDisplayName(row.from_user_id, row.from_name, staffOptions),
      to_name: resolveStaffDisplayName(row.to_user_id, row.to_name, staffOptions),
      reason: row.reason,
      created_by: row.created_by,
      created_by_name: resolveActorDisplayName(row.created_by, staffDirectory),
      created_at: row.created_at,
      dry_run: false,
      owner_kind: row.owner_kind ?? 'sales',
    }));
    const events = (audit?.reassign_events ?? []).map((row) => ({
      id: `reassign-${row.id}`,
      from_user_id: row.from_user_id,
      to_user_id: row.to_user_id ?? row.would_to_user_id ?? null,
      from_name: resolveStaffDisplayName(row.from_user_id, row.from_name, staffOptions),
      to_name: resolveStaffDisplayName(row.to_user_id, row.to_name, staffOptions),
      would_to_name: resolveStaffDisplayName(row.would_to_user_id, row.would_to_name, staffOptions),
      reason: row.reason,
      created_by: row.created_by ?? 'system',
      created_by_name: resolveActorDisplayName(row.created_by ?? 'system', staffDirectory),
      created_at: row.created_at,
      dry_run: Boolean(row.dry_run),
      owner_kind: 'sales',
    }));
    return [...assign, ...events];
  }, [audit, staffOptions, staffDirectory]);
  const ownerLines = useMemo(() => presentOwnerChanges(ownerHistoryInputs), [ownerHistoryInputs]);
  const firstOwner = useMemo(
    () => firstAcceptorName(ownerHistoryInputs, ownerLabel, lead?.owner_id),
    [ownerHistoryInputs, ownerLabel, lead?.owner_id],
  );
  const handoffFlowKey = useMemo(() => {
    if (!lead) return null;
    return resolveHandoffFlow(
      withSubmittedToCeoFlowInput(
        {
          leadStatus: lead.status || status,
          leadCreatedAt: lead.created_at,
          leadReceivedAt: (lead as { received_at?: string | null }).received_at,
          handoffStatus: funnelSnap?.presales?.handoff?.status ?? null,
          quotePhase: funnelSnap?.presales?.quote_case?.phase,
          hasContract: Boolean(contractSummary?.hasContract || (lead as { has_contract?: boolean }).has_contract),
          contractStatus: contractSummary?.contractStatus ?? null,
          discoverySubmitted: Boolean(funnelSnap?.presales?.handoff?.status),
          discoverySubmittedAt: funnelSnap?.presales?.handoff?.handed_off_at,
          returnedToSales: funnelSnap?.presales?.handoff?.status === 'returned',
          firstContactDone: funnelB2Complete(funnelSnap),
          ...flowTimesFromFunnel(funnelSnap),
        },
        quoteSentBackAt,
      ),
    ).currentKey;
  }, [lead, status, funnelSnap, contractSummary, quoteSentBackAt]);
  const ownerKind: LeadOwnerKind = useMemo(
    () => ownerKindFromHandoffStep(handoffFlowKey),
    [handoffFlowKey],
  );
  const kindOwnerId = useMemo(() => {
    const row = funnelSnap?.presales?.presales as
      | {
          assigned_am?: number | null;
          quote_assignee_staff_id?: number | null;
          solution_owner_staff_id?: number | null;
        }
      | undefined;
    return currentOwnerIdForKind(ownerKind, {
      sales: lead?.owner_id,
      assignedAm: row?.assigned_am,
      solution:
        funnelSnap?.presales?.handoff?.solution_owner_staff_id ??
        funnelSnap?.presales?.solution_case?.assignee_staff_id ??
        row?.solution_owner_staff_id,
      quoteAm: funnelSnap?.presales?.quote_case?.assignee_staff_id ?? row?.quote_assignee_staff_id,
    });
  }, [ownerKind, lead?.owner_id, funnelSnap]);

  const assignedAmId = useMemo(
    () => funnelAssignedAmId(funnelSnap, lead?.owner_id),
    [funnelSnap, lead?.owner_id],
  );
  const assignedAmName = useMemo(
    () =>
      assignedAmId == null
        ? '—'
        : resolveStaffDisplayName(
            assignedAmId,
            (lead as { am_name?: string; account_manager_name?: string } | null | undefined)?.am_name ||
              (lead as { account_manager_name?: string } | null | undefined)?.account_manager_name ||
              (funnelSnap?.presales as { am_name?: string } | null | undefined)?.am_name,
            staffOptions,
          ),
    [assignedAmId, lead, funnelSnap, staffOptions],
  );

  const onOwnerAssigned = useCallback(async () => {
    if (!accessToken) return;
    const row = await fetchLead(accessToken, leadId);
    setLead(row);
    await Promise.all([reloadTimeline(accessToken), reloadFunnel(accessToken)]);
  }, [accessToken, leadId, reloadTimeline, reloadFunnel]);

  const onSoftphonePlaced = useCallback(() => {
    if (funnelB2Complete(funnelSnap)) return;
    setB2CallJustPlaced(true);
    document.getElementById('funnel-b2')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [funnelSnap]);

  if (!user) {
    return (
      <main style={{ padding: '2rem' }}>
        <p className="muted">Đang tải…</p>
      </main>
    );
  }

  const showSlaSciUnifiedPanel =
    Boolean(accessToken) && leadFlowKind === 'spa_operational';
  const useMobileTabs = layout.mobile;
  const showCopilotSheet =
    copilotOn && !!lead && !loading && !!accessToken && !!user && layout.mobile && mobileTab === 'ai';
  const showCopilotDrawer =
    copilotOn && !!lead && !loading && !!accessToken && !!user && !useMobileTabs && copilotDrawerOpen;
  const hideOverviewContent =
    (showConsultTab && b2bPane === 'consult') || (showPipelineTab && desktopTab === 'consult');
  const showWorkPane =
    !useMobileTabs ||
    mobileTab === 'detail' ||
    (mobileTab === 'history' && showPipelineTab);
  const showHistoryPane =
    Boolean(accessToken) &&
    ((showPipelineTab && desktopTab === 'history') ||
      (!showPipelineTab && (!useMobileTabs || mobileTab === 'history')));
  const showOverviewMain = showWorkPane && !hideOverviewContent;
  const showConsultMain =
    showConsultTab &&
    showWorkPane &&
    (b2bPane === 'consult' || (showPipelineTab && desktopTab === 'consult'));
  const handoffStatus = funnelSnap?.presales?.handoff?.status ?? '';
  const solutionDesk =
    showB2bFlow &&
    (handoffStatus === 'pending' || handoffStatus === 'with_solution') &&
    !solutionCaps.isAeTrackOnly &&
    (solutionCaps.canClaim || solutionCaps.canEditConsult);
  const waitingSolutionFeedback =
    handoffStatus === 'released' &&
    String(funnelSnap?.presales?.quote_case?.phase ?? '') === 'sale_approve_solution';
  const needsSolutionRevision =
    String(funnelSnap?.presales?.solution_case?.phase ?? '') === 'chinh_sua';
  const flowCurrentKey = lead
    ? resolveHandoffFlow(
        withSubmittedToCeoFlowInput(
          {
            leadStatus: lead.status || status,
            leadCreatedAt: lead.created_at,
            leadReceivedAt: (lead as { received_at?: string | null }).received_at,
            handoffStatus: handoffStatus || funnelSnap?.presales?.handoff?.status,
            quotePhase: funnelSnap?.presales?.quote_case?.phase,
            hasContract: Boolean(contractSummary?.hasContract || (lead as { has_contract?: boolean }).has_contract),
            contractStatus: contractSummary?.contractStatus ?? null,
            discoverySubmitted: Boolean(funnelSnap?.presales?.handoff?.status || handoffStatus),
            discoverySubmittedAt: funnelSnap?.presales?.handoff?.handed_off_at,
            returnedToSales: handoffStatus === 'returned',
            firstContactDone: funnelB2Complete(funnelSnap),
            ...flowTimesFromFunnel(funnelSnap),
          },
          quoteSentBackAt,
        ),
      ).currentKey
    : '';
  const flowTimes = flowTimesFromFunnel(funnelSnap);
  const quoteAlreadyApproved = Boolean(flowTimes.quoteApprovedAt) || quoteCasePhase === 'hop_dong';
  const atImplementStep =
    !waitingSolutionFeedback &&
    !needsSolutionRevision &&
    (flowCurrentKey === 'trien_khai' ||
      quoteCasePhase === 'trien_khai' ||
      quoteStage === 'trien_khai');
  const atContractStep =
    !solutionDesk &&
    !waitingSolutionFeedback &&
    !needsSolutionRevision &&
    !atImplementStep &&
    (flowCurrentKey === 'sign_contract' ||
      quoteCasePhase === 'hop_dong' ||
      quoteAlreadyApproved ||
      Boolean(flowTimes.contractCreatedAt) ||
      Boolean(contractSummary?.hasContract));
  // Quote desk is only Chờ báo giá / Chờ CEO duyệt (and the Báo giá kanban
  // column). Ký hợp đồng and Triển Khai have their own middle-column panels.
  const atQuoteStep =
    !waitingSolutionFeedback &&
    !needsSolutionRevision &&
    !atImplementStep &&
    !atContractStep &&
    (['chuyen_bao_gia', 'bao_gia', 'ceo_review', 'sale_review'].includes(
      String(funnelSnap?.presales?.quote_case?.phase ?? ''),
    ) ||
      flowCurrentKey === 'await_quote' ||
      flowCurrentKey === 'negotiate' ||
      inBaoGiaColumn);
  const atSolutionsStep =
    !waitingSolutionFeedback &&
    !needsSolutionRevision &&
    !atImplementStep &&
    !atContractStep &&
    !atQuoteStep &&
    (flowCurrentKey === 'await_solutions' || flowCurrentKey === 'doing_solutions');
  const atSalesBriefStep =
    !solutionDesk &&
    !waitingSolutionFeedback &&
    !atQuoteStep &&
    !atSolutionsStep &&
    !needsSolutionRevision &&
    flowCurrentKey === 'sales_brief';
  // t222/t233: step 1 Tiếp nhận Lead keeps the call / first-contact view.
  // Once first contact (B2) is done, resolveHandoffFlow sits on sales_brief and
  // the Brief form is the active pane — even if stored status is still `moi`.
  const atReceiveLeadStep =
    !solutionDesk &&
    !waitingSolutionFeedback &&
    !atQuoteStep &&
    !needsSolutionRevision &&
    flowCurrentKey === 'receive_lead';
  const hideLegacyLeadExtras = Boolean(useSalesDesk) && !atReceiveLeadStep;
  const hideStepExtras = atQuoteStep || atContractStep || atImplementStep;
  const flowStatusLabel = lead
    ? handoffFlowStatusLabel(
        withSubmittedToCeoFlowInput(
          {
            leadStatus: lead.status || status,
            leadCreatedAt: lead.created_at,
            leadReceivedAt: (lead as { received_at?: string | null }).received_at,
            handoffStatus: handoffStatus || funnelSnap?.presales?.handoff?.status,
            quotePhase: funnelSnap?.presales?.quote_case?.phase,
            hasContract: Boolean(contractSummary?.hasContract || (lead as { has_contract?: boolean }).has_contract),
            contractStatus: contractSummary?.contractStatus ?? null,
            discoverySubmitted: Boolean(funnelSnap?.presales?.handoff?.status || handoffStatus),
            discoverySubmittedAt: funnelSnap?.presales?.handoff?.handed_off_at,
            returnedToSales: handoffStatus === 'returned',
            firstContactDone: funnelB2Complete(funnelSnap),
            ...flowTimesFromFunnel(funnelSnap),
          },
          quoteSentBackAt,
        ),
      )
    : '';
  const pipelineReadOnly =
    status === 'won' || Boolean(contractSummary?.hasContract);
  const hideMainPane = useMobileTabs && mobileTab === 'ai';

  function renderCopilotPanel(variant: 'column' | 'drawer' | 'sheet', onCloseDrawer?: () => void) {
    if (!online) {
      return (
        <div
          className="lead-copilot-offline-banner"
          role="alert"
          data-testid="copilot-offline-banner"
        >
          Copilot cần kết nối mạng
        </div>
      );
    }
    if (!lead || !user || !accessToken) return null;
    return (
      <LeadCopilotPanel
        token={accessToken}
        leadId={leadId}
        lead={lead}
        user={user}
        activities={activities}
        selectedActivityId={selectedActivityId}
        onSelectActivity={setSelectedActivityId}
        onCopilotError={setCopilotMessage}
        onActivityCreated={() => {
          const access = getAccessToken();
          if (access) {
            void reloadTimeline(access);
            void reloadCopilotContext(access);
          }
        }}
        variant={variant}
        onCloseDrawer={onCloseDrawer}
        copilotContext={copilotContext}
        copilotContextLoading={copilotContextLoading}
      />
    );
  }

  function onCopyContact(value: string, label: string) {
    void copyLeadContact(value, label, setMessage);
  }


  if (isGdkdContractDesk(user)) {
    return (
      <StaffPageShell
        user={user}
        onLogout={logout}
        width="full"
        breadcrumb={[
          { label: 'Hub hợp đồng', href: '/crm/hub?hub_tab=contracts' },
          { label: lead?.full_name || `#${leadId}` },
        ]}
      >
        {loading ? <p className="lead-empty-state lead-empty-state--page">Đang tải lead #{leadId}…</p> : null}
        <ActionErrorToast message={error} />
        <ActionSuccessToast message={message} />
        {lead && !loading && accessToken ? (
          <div style={{ display: 'grid', gap: '1rem' }}>
            <h1 style={{ margin: 0, fontSize: '1.25rem' }}>
              {lead.full_name || `Lead #${leadId}`}
            </h1>
            {funnelSnap?.presales?.quote_case ? (
              <QuoteCasePanel
                compact
                token={accessToken}
                leadId={leadId}
                funnel={funnelSnap}
                viewerIsCeo={isCeoPosition(user) || superAdmin}
                viewerIsSuperAdmin={superAdmin}
                submittedToCeo={quoteSentBackAt}
                viewerIsGdkd={isGdkdContractDesk(user)}
                viewerIsSales={salesViewer}
                hideTrienKhai={atImplementStep && mpExecutionFlow !== false}
                onFunnelChange={setFunnelSnap}
                onLeadReload={async () => {
                  const row = await fetchLead(accessToken, leadId);
                  setLead(row);
                  setStatus(row.status || 'moi');
                }}
                onMessage={setMessage}
                onError={setError}
              />
            ) : null}
            {atImplementStep && mpExecutionFlow === true ? (
              <LeadExecutionStep7 token={accessToken} leadId={leadId} compact />
            ) : atImplementStep && mpExecutionFlow === false ? (
              <ImplTrienKhaiWorkspace
                token={accessToken}
                leadId={leadId}
                handoff={funnelSnap?.presales?.implementation_handoff}
                user={user}
                lifecycleId={contractSummary?.lifecycleId ?? null}
                onFunnelChange={setFunnelSnap}
                onMessage={setMessage}
                onError={setError}
              />
            ) : !atImplementStep && funnelSnap?.presales?.implementation_handoff ? (
              <ImplementationHandoffCard
                token={accessToken}
                leadId={leadId}
                handoff={funnelSnap.presales.implementation_handoff}
                user={user}
                onFunnelChange={setFunnelSnap}
                onMessage={setMessage}
                onError={setError}
              />
            ) : null}
            <LeadQuoteSheet
              token={accessToken}
              leadId={leadId}
              phase={quoteCasePhase || 'trien_khai'}
              viewerIsSales={salesViewer}
              viewerIsCeo={isCeoPosition(user) || superAdmin}
              quoteSentToCeo={Boolean(quoteSubmittedForFiles)}
              onSubmittedToCeo={setSheetAwaitingCeo}
              onFunnelChange={setFunnelSnap}
              onMessage={setMessage}
              onError={setError}
              onLeadReload={async () => {
                const row = await fetchLead(accessToken, leadId);
                setLead(row);
                setStatus(row.status || 'moi');
              }}
            />
            <LeadDealFilesCard
              token={accessToken}
              leadId={leadId}
              showContractColumn
              allowCreateContract={!atImplementStep}
              onMessage={setMessage}
              onError={setError}
              onFunnelChange={setFunnelSnap}
            />
            <SolutionCaseDesk
              filesOnly
              token={accessToken}
              lead={lead}
              party={party}
              funnel={funnelSnap}
              onFunnelChange={setFunnelSnap}
              userName={user?.display_name || user?.email}
            />
          </div>
        ) : null}
      </StaffPageShell>
    );
  }

  if (
    lead &&
    !loading &&
    accessToken &&
    solutionDesk &&
    (handoffStatus === 'with_solution' || !salesViewer)
  ) {
    return (
      <StaffPageShell
        user={user}
        onLogout={logout}
        width="full"
        breadcrumb={[
          { label: 'CRM', href: '/crm/leads' },
          { label: 'Leads', href: '/crm/leads' },
          { label: lead.full_name || `#${leadId}` },
        ]}
      >
        <ActionErrorToast message={error} />
        <ActionSuccessToast message={message} />
        <AmHandoffDesk
          token={accessToken}
          lead={lead}
          party={party}
          funnel={funnelSnap}
          userName={user?.display_name || user?.email}
          userId={Number(user?.id) || undefined}
          onFunnelChange={applyFunnelFromMutation}
          onMessage={setMessage}
          onError={setError}
          firstAcceptorName={firstOwner}
          amName={assignedAmName}
          amStaffId={assignedAmId}
          exchangeLines={careHistory}
          ownerLines={ownerLines}
          selectedActivityId={selectedActivityId}
          onSelectActivity={setSelectedActivityId}
          headerExtra={hideLeadAction}
          mgmtExtra={
            superAdmin && accessToken && lead ? (
              <LeadOwnerReassignControl
                token={accessToken}
                leadId={leadId}
                kind={ownerKind}
                currentOwnerId={kindOwnerId}
                staff={staffOptions}
                superAdmin
                onError={setError}
                onMessage={setMessage}
                onAssigned={onOwnerAssigned}
              />
            ) : null
          }
        />
      </StaffPageShell>
    );
  }

  return (
    <StaffPageShell
      user={user}
      onLogout={logout}
      width="full"
      breadcrumb={[
        { label: 'CRM', href: '/crm/leads' },
        { label: 'Leads', href: '/crm/leads' },
        { label: lead?.full_name || `#${leadId}` },
      ]}
    >
      <div className={`lead-detail-page${showCopilotSheet ? ' lead-detail-page--copilot-sheet' : ''}`}>

      {useMobileTabs ? (
        <div className="lead-detail-tabs" role="tablist" aria-label="Lead detail sections">
          <button
            type="button"
            role="tab"
            aria-selected={mobileTab === 'detail'}
            className={mobileTab === 'detail' ? 'is-active' : ''}
            onClick={() => {
              setMobileTab('detail');
            }}
          >
            Việc
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobileTab === 'history'}
            className={mobileTab === 'history' ? 'is-active' : ''}
            onClick={() => {
              setMobileTab('history');
              if (showPipelineTab) selectWorkspaceTab('history');
            }}
          >
            Lịch sử
          </button>
          {copilotOn ? (
            <button
              type="button"
              role="tab"
              aria-selected={mobileTab === 'ai'}
              className={mobileTab === 'ai' ? 'is-active' : ''}
              onClick={() => setMobileTab('ai')}
            >
              AI
            </button>
          ) : null}
        </div>
      ) : null}

      {loading ? <p className="lead-empty-state lead-empty-state--page">Đang tải lead #{leadId}…</p> : null}
      {!loading && !lead && loadError ? (
        <p className="lead-empty-state lead-empty-state--page">{loadError}</p>
      ) : null}
      <ActionErrorToast message={error} />
      <ActionSuccessToast message={message} />
      {copilotMessage ? <p className="lead-copilot-hint">{copilotMessage}</p> : null}

      {lead && !loading && solutionCaps.canView && !solutionDesk && !useSalesDesk ? (
        <PresalesSolutionHandoffBanner funnel={funnelSnap} user={user} />
      ) : null}

      {lead && !loading ? (
        <SalesOrLegacyLeadLayout
          useDesk={useSalesDesk}
          token={accessToken}
          lead={lead}
          party={party}
          funnel={funnelSnap}
          userName={user?.display_name || user?.email}
          salesViewer={salesViewer}
          onFunnelChange={setFunnelSnap}
          onBack={() => router.push(lead.lead_lock_kind === 'hidden' ? '/crm/leads/hidden' : '/crm/leads')}
          firstAcceptorName={firstOwner}
          amName={assignedAmName}
          amStaffId={assignedAmId}
          userId={Number(user?.id) || undefined}
          waitingSolutionFeedback={waitingSolutionFeedback}
          atQuoteStep={atQuoteStep}
          quoteSentToCeo={quoteSentBackAt}
          hasContract={Boolean(contractSummary?.hasContract || (lead as { has_contract?: boolean }).has_contract)}
          contractStatus={contractSummary?.contractStatus ?? null}
          sideTop={null}
          sideBottom={
            accessToken && atContractStep ? (
              <LeadContractSubmitCard
                token={accessToken}
                leadId={leadId}
                viewerIsGdkd={isGdkdContractDesk(user)}
                viewerIsSuperAdmin={superAdmin}
                onMessage={setMessage}
                onError={setError}
                onFunnelChange={setFunnelSnap}
                onLeadReload={async () => {
                  const row = await fetchLead(accessToken, leadId);
                  setLead(row);
                  setStatus(row.status || 'moi');
                }}
              />
            ) : null
          }
          exchangeLines={careHistory}
          ownerLines={ownerLines}
          selectedActivityId={selectedActivityId}
          onSelectActivity={setSelectedActivityId}
          headerExtra={hideLeadAction}
          mgmtExtra={
            superAdmin && accessToken && lead ? (
              <LeadOwnerReassignControl
                token={accessToken}
                leadId={leadId}
                kind={ownerKind}
                currentOwnerId={kindOwnerId}
                staff={staffOptions}
                superAdmin
                onError={setError}
                onMessage={setMessage}
                onAssigned={onOwnerAssigned}
              />
            ) : null
          }
        >
          {accessToken && lead ? (
            <LeadDuplicateNotice
              token={accessToken}
              lead={lead}
              canWrite={hasCap(user, 'crm_leads', 'edit') || hasCap(user, 'crm_leads', 'assign')}
              onUpdated={setLead}
              onError={setError}
            />
          ) : null}
          {!useSalesDesk ? (
            <>
          <div className="lead-detail-top">
            <div className="lead-detail-identity">
            <LeadDetailHero
              hideMeta
              statusLabel={flowStatusLabel}
              lead={lead}
              ownerLabel={ownerLabel}
              flowKind={leadFlowKind}
              flowLabel={leadFlowKindLabel(leadFlowKind)}
              nbaTitle={showB2bFlow && !solutionDesk ? nba?.title_vi ?? null : null}
              showCockpit={showLmpTab}
              onOpenCockpit={openMeetingPrepTab}
              showAssign={superAdmin}
              onOpenAssign={() => setAssignOpen(true)}
              contactActions={
                <>
                  {canHideLead && accessToken ? (
                    <HideLeadButton token={accessToken} leadId={leadId} variant="hero" onError={setError} />
                  ) : null}
                  {lead.phone ? (
                    <LeadContactActions
                      phone={lead.phone}
                      leadId={lead.id}
                      accessToken={accessToken}
                      onCopy={onCopyContact}
                      onCallPlaced={onSoftphonePlaced}
                    />
                  ) : null}
                  <Link
                    href={bantDetailHref(
                      leadId,
                      intakeSummary?.preview?.id ?? intakeSummary?.latest_completed?.id,
                      presetServiceSlug,
                    )}
                    className="btn btn-sm btn-secondary"
                    data-testid="lead-view-bant-intake"
                  >
                    Xem Sales Discovery
                  </Link>
                </>
              }
            />
            <LeadPropertyRail
              variant="identity"
              lead={lead}
              ownerLabel={ownerLabel}
              includeContactFields={false}
              omitKeys={['source', 'channel']}
              contact={undefined}
              assignForm={null}
              extra={null}
              statusForm={
                <form className="lead-form" id="lead-status-form" onSubmit={(e) => void onSaveStatus(e)}>
                  <label className="lead-field">
                    <span className="lead-field__label">Trạng thái</span>
                    <select
                      className="lead-select"
                      value={status}
                      onChange={(e) => setStatus(e.target.value)}
                      disabled={
                        !hasCap(user, 'crm_leads', 'edit') ||
                        saving ||
                        statusOptionsLoading ||
                        statusDropdownOptions.length <= 1
                      }
                      data-testid="lead-status-select"
                    >
                      {statusDropdownOptions.map((row) => (
                        <option key={row.id} value={row.id}>
                          {row.id === status && flowStatusLabel ? flowStatusLabel : row.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="lead-field">
                    <span className="lead-field__label">Ghi chú</span>
                    <input
                      className="lead-input"
                      value={auditNote}
                      onChange={(e) => setAuditNote(e.target.value)}
                      placeholder="Lý do đổi trạng thái"
                      disabled={!hasCap(user, 'crm_leads', 'edit') || saving}
                    />
                  </label>
                  <button
                    type="submit"
                    className="btn btn-sm lead-form__submit"
                    disabled={saving || !hasCap(user, 'crm_leads', 'edit')}
                  >
                    {saving ? 'Đang lưu…' : 'Lưu trạng thái'}
                  </button>
                </form>
              }
            />
            </div>
            <LeadPartyCard
              layout="inline"
              leadId={lead.id}
              value={party}
              onChange={setParty}
              disabled={!hasCap(user, 'crm_leads', 'edit') || partySaving}
              onSave={() => void onSaveParty()}
              saving={partySaving}
              quoteHref={quoteOpenHref}
            />
          </div>
          {accessToken && lead ? (
            <LeadStageRecords
              leadId={leadId}
              status={lead.status || status}
              intakeSummary={intakeSummary}
              serviceSlug={presetServiceSlug}
              loading={!intakeSummary && !funnelSnap}
              pastBant={Boolean(
                funnelSnap?.presales?.quote_case ||
                  funnelSnap?.presales?.handoff?.status === 'pending' ||
                  funnelSnap?.presales?.handoff?.status === 'with_solution' ||
                  funnelSnap?.presales?.handoff?.status === 'released' ||
                  funnelSnap?.presales?.handoff?.status === 'returned' ||
                  presalesStage === 'consult' ||
                  presalesStage === 'proposal',
              )}
            />
          ) : null}


          {showB2bFlow && !(solutionDesk && handoffStatus === 'pending') ? (
            <LeadHandoffTimeline
              funnel={funnelSnap}
              leadStatus={lead?.status || status}
              leadCreatedAt={lead?.created_at}
              leadReceivedAt={(lead as { received_at?: string | null })?.received_at}
            />
          ) : null}
            </>
          ) : null}

          {!hideLegacyLeadExtras && !waitingSolutionFeedback && !hideStepExtras && stageVis.showNbaB2b && stageVis.showJourney && nba && !showPipelineTab && !marketingLeader ? (
            <div className="lead-workspace-stage">
              <LeadNextActionCard
                action={nba}
                prep={prep}
                busy={nbaBusy}
                companyName={companyName}
                websiteUrl={websiteUrl}
                onCompanyName={setCompanyName}
                onWebsiteUrl={setWebsiteUrl}
                onPickEntity={(id) => void onNbaSelectEntity(id)}
                onAction={onNbaAction}
              />
              <LeadJourneyStepper
                leadId={leadId}
                funnel={funnelSnap}
                contract={contractSummary}
                onOpenConsult={showConsultTab ? openConsultTab : undefined}
              />
            </div>
          ) : null}

          {accessToken && !hideLegacyLeadExtras && !showPipelineTab && !waitingSolutionFeedback && !hideStepExtras ? (
            <LeadFrSlaPanel
              token={accessToken}
              leadId={leadId}
              canWrite={hasCap(user, 'crm_leads', 'edit') || hasCap(user, 'crm_leads', 'create')}
              allowClaim={!isAccountManager(user)}
              status={lead?.status || status}
              onClaimed={setSalesClaimedAt}
            />
          ) : null}

          {showSlaSciUnifiedPanel && !hideLegacyLeadExtras && !showPipelineTab && !waitingSolutionFeedback && !hideStepExtras ? (
            <LeadSlaCarePanel
              token={accessToken!}
              leadId={leadId}
              status={status}
              onAuditNoteSuggest={(text) => setAuditNote(text)}
              onReload={() => {
                const access = getAccessToken();
                if (access) {
                  void reloadTimeline(access);
                  void reloadCopilotContext(access);
                }
              }}
              copilotContext={copilotContext}
              copilotLoading={copilotContextLoading}
              onOpenMeetingPrep={showLmpTab ? openMeetingPrepTab : undefined}
            />
          ) : null}

          {accessToken && leadFlowKind === 'spa_operational' ? (
            <ClosedLoopPanel
              token={accessToken}
              leadId={leadId}
              status={status}
              closedLoop={copilotContext?.closed_loop ?? null}
              copilotLoading={copilotContextLoading}
            />
          ) : null}

          <div
            className="lead-detail-grid lead-detail-grid--record"
          >
          <div className="lead-detail-main">
          <div className={hideMainPane ? 'lead-detail-pane--hidden' : ''}>
            {!hideStepExtras ? <LeadAttributionChips attribution={attribution} /> : null}
            {accessToken && Number.isFinite(leadId) && leadId > 0 ? (
              <AiOrchestratorDealCard token={accessToken} leadId={leadId} />
            ) : null}

            {showB2bFlow ? null : (
              <div className="banner banner-info lead-spa-flow-banner" style={{ marginTop: '0.75rem' }}>
                <strong>Luồng CSKH vận hành 24h</strong>
                <p style={{ margin: '0.35rem 0 0', fontSize: '0.9rem' }}>
                  Liên hệ trong SLA → hẹn gặp nếu cần → chốt dịch vụ client. Không dùng Pre-sales / HĐ agency.
                </p>
              </div>
            )}


            {handoffStatus === 'released' && !atQuoteStep && !atContractStep && !atImplementStep && accessToken && lead ? (
              <SolutionCaseDesk
                filesOnly
                token={accessToken}
                lead={lead}
                party={party}
                funnel={funnelSnap}
                onFunnelChange={setFunnelSnap}
                userName={user?.display_name || user?.email}
              />
            ) : null}

            {accessToken && lead && (atContractStep || atImplementStep) ? (
              <div className="sld-main-card lead-step-panel">
                {funnelSnap?.presales?.quote_case ? (
                  <QuoteCasePanel
                    compact
                    token={accessToken}
                    leadId={leadId}
                    funnel={funnelSnap}
                    viewerIsCeo={isCeoPosition(user) || superAdmin}
                    viewerIsSuperAdmin={superAdmin}
                    submittedToCeo={quoteSentBackAt}
                    viewerIsGdkd={isGdkdContractDesk(user)}
                    viewerIsSales={salesViewer}
                    hideTrienKhai={atImplementStep && mpExecutionFlow !== false}
                    onFunnelChange={setFunnelSnap}
                    onLeadReload={async () => {
                      const row = await fetchLead(accessToken, leadId);
                      setLead(row);
                      setStatus(row.status || 'moi');
                    }}
                    onMessage={setMessage}
                    onError={setError}
                  />
                ) : (
                  <section className="solution-feedback" aria-label={atImplementStep ? 'Triển Khai' : 'Ký hợp đồng'}>
                    <LeadStepHero
                      title={atImplementStep ? 'TRIỂN KHAI' : 'KÝ HỢP ĐỒNG'}
                      icon="contract"
                      titleAs="h3"
                      subtitle={
                        atImplementStep
                          ? 'GĐKD đã duyệt hợp đồng. Lead đang ở Triển Khai.'
                          : 'CEO đã duyệt báo giá. AM lập hợp đồng và gửi GĐKD duyệt.'
                      }
                    />
                  </section>
                )}
                {atImplementStep && mpExecutionFlow === true ? (
                  <div id="trien-khai" style={{ marginTop: '0.75rem' }}>
                    <LeadExecutionStep7 token={accessToken} leadId={leadId} />
                  </div>
                ) : null}
                {atImplementStep && mpExecutionFlow === false ? (
                  <>
                    {mpPlanId ? (
                      <p className="muted" style={{ margin: '0 0 0.5rem' }}>
                        <Link href={`/crm/marketing-plan/${mpPlanId}`}>Xem Marketing Plan →</Link>
                      </p>
                    ) : null}
                    <ImplTrienKhaiWorkspace
                      token={accessToken}
                      leadId={leadId}
                      handoff={funnelSnap?.presales?.implementation_handoff}
                      user={user}
                      lifecycleId={contractSummary?.lifecycleId ?? null}
                      onFunnelChange={setFunnelSnap}
                      onMessage={setMessage}
                      onError={setError}
                    />
                    <LeadDeliveryKpi token={accessToken} leadId={leadId} />
                  </>
                ) : null}
                <LeadDealFilesCard
                  token={accessToken}
                  leadId={leadId}
                  showContractColumn
                  allowCreateContract={!atImplementStep}
                  onMessage={setMessage}
                  onError={setError}
                  onFunnelChange={setFunnelSnap}
                  footer={
                    atContractStep ? (
                      <LeadContractSubmitCard
                        placement="inline"
                        token={accessToken}
                        leadId={leadId}
                        viewerIsGdkd={isGdkdContractDesk(user)}
                        viewerIsSuperAdmin={superAdmin}
                        onMessage={setMessage}
                        onError={setError}
                        onFunnelChange={setFunnelSnap}
                        onLeadReload={async () => {
                          const row = await fetchLead(accessToken, leadId);
                          setLead(row);
                          setStatus(row.status || 'moi');
                        }}
                      />
                    ) : null
                  }
                />
              </div>
            ) : null}

            {accessToken && lead && quoteSubmittedForFiles && !atQuoteStep && !atContractStep && !atImplementStep ? (
              <LeadDealFilesCard
                token={accessToken}
                leadId={leadId}
                showContractColumn={false}
                onMessage={setMessage}
                onError={setError}
                onFunnelChange={setFunnelSnap}
              />
            ) : null}

            {accessToken && lead && funnelSnap?.presales?.quote_case && !atQuoteStep && !atContractStep && !atImplementStep ? (
              <QuoteCasePanel
                token={accessToken}
                leadId={leadId}
                funnel={funnelSnap}
                viewerIsCeo={isCeoPosition(user) || superAdmin}
                viewerIsSuperAdmin={superAdmin}
                submittedToCeo={quoteSentBackAt}
                viewerIsGdkd={isGdkdContractDesk(user)}
                viewerIsSales={salesViewer}
                onFunnelChange={setFunnelSnap}
                onLeadReload={async () => {
                  const row = await fetchLead(accessToken, leadId);
                  setLead(row);
                  setStatus(row.status || 'moi');
                }}
                onMessage={setMessage}
                onError={setError}
              />
            ) : null}

            {accessToken && lead && atQuoteStep ? (
              <>
              <div className="sld-main-card lead-step-panel">
                {showLeadQuoteSheet ? (
                <LeadQuoteSheet
                  token={accessToken}
                  leadId={leadId}
                  phase={quoteCasePhase || 'bao_gia'}
                  viewerIsSales={salesViewer}
                  viewerIsCeo={isCeoPosition(user) || superAdmin}
                  viewerIsSuperAdmin={superAdmin}
                  quoteSentToCeo={quoteSentBackAt}
                  onSubmittedToCeo={setSheetAwaitingCeo}
                  onFunnelChange={setFunnelSnap}
                  onMessage={setMessage}
                  onError={setError}
                  onLeadReload={async () => {
                    const row = await fetchLead(accessToken, leadId);
                    setLead(row);
                    setStatus(row.status || 'moi');
                  }}
                  filesSlot={
                    <LeadDealFilesCard
                      token={accessToken}
                      leadId={leadId}
                      showContractColumn={false}
                      onMessage={setMessage}
                      onError={setError}
                      onFunnelChange={setFunnelSnap}
                    />
                  }
                />
                ) : funnelSnap?.presales?.quote_case ? (
                  <QuoteCasePanel
                    compact
                    token={accessToken}
                    leadId={leadId}
                    funnel={funnelSnap}
                    viewerIsCeo={isCeoPosition(user) || superAdmin}
                    viewerIsSuperAdmin={superAdmin}
                    submittedToCeo={quoteSentBackAt}
                    viewerIsGdkd={isGdkdContractDesk(user)}
                    viewerIsSales={salesViewer}
                    onFunnelChange={setFunnelSnap}
                    onLeadReload={async () => {
                      const row = await fetchLead(accessToken, leadId);
                      setLead(row);
                      setStatus(row.status || 'moi');
                    }}
                    onMessage={setMessage}
                    onError={setError}
                  />
                ) : (
                  <section className="solution-feedback" aria-label="Bước hiện tại">
                    <LeadStepHero
                      title={flowCurrentKey === 'negotiate' ? 'CHỜ CEO DUYỆT' : 'BÁO GIÁ'}
                      icon="quote"
                      titleAs="h3"
                      subtitle={
                        flowCurrentKey === 'negotiate'
                          ? 'Báo giá đã nộp, CEO xem các mục đã tick và duyệt.'
                          : 'AM lập báo giá trên lead này.'
                      }
                    />
                  </section>
                )}
                {showLeadQuoteSheet ? null : (
                <LeadDealFilesCard
                  token={accessToken}
                  leadId={leadId}
                  showContractColumn={false}
                  onMessage={setMessage}
                  onError={setError}
                  onFunnelChange={setFunnelSnap}
                />
                )}
              </div>
                {solutionPreviewOpen ? (
                  <div
                    className="ahd-modal-back"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="solution-preview-title"
                    onClick={() => setSolutionPreviewOpen(false)}
                  >
                    <div className="solution-preview" onClick={(event) => event.stopPropagation()}>
                      <header className="solution-preview__bar">
                        <h2 id="solution-preview-title" className="solution-preview__title">
                          File Solution
                        </h2>
                        <button
                          type="button"
                          className="solution-preview__close"
                          aria-label="Đóng"
                          onClick={() => setSolutionPreviewOpen(false)}
                        >
                          <span aria-hidden="true">×</span>
                        </button>
                      </header>
                      <div className="solution-preview__body">
                        <SolutionCaseDesk
                          filesOnly
                          token={accessToken}
                          lead={lead}
                          party={party}
                          funnel={funnelSnap}
                          onFunnelChange={setFunnelSnap}
                          userName={user?.display_name || user?.email}
                        />
                      </div>
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}

            {solutionDesk && accessToken && lead && handoffStatus === 'pending' && !salesViewer ? (
              <AmHandoffDesk
                token={accessToken}
                lead={lead}
                party={party}
                funnel={funnelSnap}
                userName={user?.display_name || user?.email}
                userId={Number(user?.id) || undefined}
                onFunnelChange={applyFunnelFromMutation}
                onMessage={setMessage}
                onError={setError}
                firstAcceptorName={firstOwner}
                amName={assignedAmName}
                amStaffId={assignedAmId}
                exchangeLines={careHistory}
                ownerLines={ownerLines}
                selectedActivityId={selectedActivityId}
                onSelectActivity={setSelectedActivityId}
                mgmtExtra={
                  superAdmin ? (
                    <LeadOwnerReassignControl
                      token={accessToken}
                      leadId={leadId}
                      kind={ownerKind}
                      currentOwnerId={kindOwnerId}
                      staff={staffOptions}
                      superAdmin
                      onError={setError}
                      onMessage={setMessage}
                      onAssigned={onOwnerAssigned}
                    />
                  ) : null
                }
              />
            ) : null}

            {solutionDesk && accessToken && lead && handoffStatus !== 'pending' && !hideStepExtras ? (
              <SolutionCaseDesk
                token={accessToken}
                lead={lead}
                party={party}
                funnel={funnelSnap}
                onFunnelChange={applyFunnelFromMutation}
                onMessage={setMessage}
                onError={setError}
                userName={user?.display_name || user?.email}
              />
            ) : null}

            {useSalesDesk && accessToken && lead && atSolutionsStep && !solutionDesk ? (
              <div className="sld-main-card lead-step-panel">
                <section className="solution-feedback" aria-label="Chờ Solutions">
                  <LeadStepHero
                    title="CHỜ SOLUTIONS"
                    icon="solution"
                    titleAs="h3"
                    subtitle="AM đang làm Solution theo brief Sales đã nộp."
                  />
                  <SalesDiscoveryReadOnlyPanel token={accessToken} leadId={leadId} />
                  <AiContinueButton token={accessToken} leadId={leadId} user={user} />
                </section>
              </div>
            ) : null}

            {!solutionDesk && b2bPane === 'consult' && showWorkPane ? (
              <div className="lead-workspace-bar">
                <button type="button" className="btn btn-ghost btn-sm" onClick={openOverviewTab}>
                  Về khu vực Pipeline
                </button>
                <span className="muted">Đang ở màn tư vấn</span>
              </div>
            ) : null}

                        {useSalesDesk && accessToken && lead && atSalesBriefStep ? (
              <LeadPipelineIntakePanel
                leadId={leadId}
                token={accessToken}
                lead={lead}
                user={user}
                canEdit={hasCap(user, 'crm_leads', 'edit')}
                intakeSummary={intakeSummary}
                onFunnelChange={setFunnelSnap}
                onMessage={setMessage}
                onError={setError}
                onSubmitted={() => {
                  const access = getAccessToken();
                  if (access) void reloadFunnel(access);
                }}
              />
            ) : null}

{!hideLegacyLeadExtras && !waitingSolutionFeedback && !hideStepExtras && (!solutionDesk || handoffStatus === 'with_solution') && showOverviewMain ? (
              <>
            {showPipelineTab ? (
              <div className="lead-zone sld-main-card">
                <div className="lead-pipeline-tabs" role="tablist" aria-label="Hồ sơ lead">
                  {marketingLeader ? null : (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={desktopTab === 'pipeline'}
                    onClick={() => selectWorkspaceTab('pipeline')}
                  >
                    Pipeline bán hàng
                  </button>
                  )}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={desktopTab === 'history'}
                    onClick={() => selectWorkspaceTab('history')}
                  >
                    Lịch sử
                  </button>
                  {showConsultTab && !marketingLeader ? (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={desktopTab === 'consult'}
                      onClick={openConsultTab}
                    >
                      Màn tư vấn
                    </button>
                  ) : null}
                </div>

            {accessToken && showPipelineTab && desktopTab === 'history' ? (
              <LeadHistoryTab
                token={accessToken}
                leadId={leadId}
                exchangeLines={careHistory}
                ownerLines={ownerLines}
                selectedActivityId={selectedActivityId}
                onSelectActivity={setSelectedActivityId}
              />
            ) : null}

            {accessToken && showPipelineTab && !marketingLeader ? (
              <div hidden={desktopTab !== 'pipeline'}>
              <LeadSalesPipelineTab
                token={accessToken}
                leadId={leadId}
                lead={lead}
                canEdit={!pipelineReadOnly}
                user={user}
                stepperInput={{
                  leadId,
                  funnel: funnelSnap,
                  consultGate,
                  intakeSummary,
                  contract: contractSummary,
                  context: 'lead_detail',
                  scope: 'full_b2b',
                }}
                activeStepKey={pipelineStep}
                onStepChange={(key) => {
                  userPickedPipelineStep.current = true;
                  setPipelineStep(key);
                }}
                onFunnelPrimaryAction={(action) => void onPipelineFunnelPrimaryAction(action)}
                actionBusy={nbaBusy}
                serviceSlug={presetServiceSlug}
                syncFunnel={funnelSnap}
                fetchOnMount={funnelSnap == null}
                serviceOptions={catalogServices.map((service) => ({
                  slug: service.slug,
                  name: service.name,
                }))}
                onOpenConsultTab={showConsultTab ? openConsultTab : undefined}
                onOpenMeetingPrepTab={showLmpTab ? openMeetingPrepTab : undefined}
                onMessage={setMessage}
                onFunnelChange={setFunnelSnap}
                onFunnelUpdated={() => {
                  setContractRefresh((n) => n + 1);
                  const access = getAccessToken();
                  if (access) void reloadTimeline(access);
                }}
                onIntakeSaved={() => {
                  const access = getAccessToken();
                  if (access) void reloadFunnel(access);
                }}
                hideM1Card
                showPresalesBlock={stageVis.showPresalesBlock}
                highlightAfterCall={b2CallJustPlaced}
                readOnly={pipelineReadOnly}
                slaLabel={copilotContext?.sla.banner.title || copilotContext?.sla.worst_sla_tier || 'SLA'}
                slaCountdown={null}
                slaState={
                  copilotContext?.sla.worst_sla_state === 'breach' ||
                  copilotContext?.sla.worst_sla_state === 'warning'
                    ? copilotContext.sla.worst_sla_state
                    : 'ok'
                }
                slaDetail={copilotContext?.sla.banner.message ?? null}
                leadStatus={lead?.status || status}
                viewerIsSales={salesViewer}
                quoteSheetVisible={showLeadQuoteSheet}
              />
              </div>
            ) : null}
              </div>
            ) : null}

            {accessToken && !showPipelineTab ? (
              <LeadFunnelPanel
                token={accessToken}
                leadId={leadId}
                user={user}
                serviceSlug={presetServiceSlug}
                syncFunnel={funnelSnap}
                fetchOnMount={funnelSnap == null}
                serviceOptions={catalogServices.map((service) => ({
                  slug: service.slug,
                  name: service.name,
                }))}
                onOpenConsultTab={showConsultTab ? openConsultTab : undefined}
                onOpenMeetingPrepTab={showLmpTab ? openMeetingPrepTab : undefined}
                onMessage={setMessage}
                onFunnelChange={setFunnelSnap}
                onFunnelUpdated={() => {
                  setContractRefresh((n) => n + 1);
                  const access = getAccessToken();
                  if (access) void reloadTimeline(access);
                }}
                hideM1Card={showLmpTab}
                showPresalesBlock={stageVis.showPresalesBlock}
                highlightAfterCall={b2CallJustPlaced}
                leadStatus={lead?.status || status}
              />
            ) : null}

              </>
            ) : null}

            {!hideLegacyLeadExtras && !waitingSolutionFeedback && !hideStepExtras && ((solutionDesk && handoffStatus !== 'pending') || showConsultMain) && accessToken && funnelSnap ? (
              <LeadConsultWorkspace
                token={accessToken}
                leadId={leadId}
                user={user}
                funnelSnap={funnelSnap}
                expectedValue={lead?.expected_value}
                marginPct={lead?.margin_pct}
                onFunnelChange={setFunnelSnap}
                onMessage={setMessage}
                onError={setError}
              />
            ) : null}

            {!hideLegacyLeadExtras && !waitingSolutionFeedback && !hideStepExtras && showHistoryPane && !showPipelineTab ? (
              <LeadHistoryTab
                token={accessToken!}
                leadId={leadId}
                exchangeLines={careHistory}
                ownerLines={ownerLines}
                selectedActivityId={selectedActivityId}
                onSelectActivity={setSelectedActivityId}
              />
            ) : null}

          </div>
          </div>

          </div>

        </SalesOrLegacyLeadLayout>
      ) : null}

      {layout.mobile && mobileTab === 'detail' && lead?.phone ? (
        <LeadMobileCallBar
          phone={lead.phone}
          leadId={lead.id}
          accessToken={accessToken}
          onCopy={onCopyContact}
          onCallPlaced={onSoftphonePlaced}
        />
      ) : null}

      {showCopilotSheet ? (
        <>
          <div
            className="lead-copilot-backdrop lead-copilot-backdrop--sheet"
            role="presentation"
            onClick={() => setMobileTab('detail')}
          />
          {renderCopilotPanel('sheet', () => setMobileTab('detail'))}
        </>
      ) : null}

      {assignOpen && !aeViewer ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => setAssignOpen(false)}
        >
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="lead-assign-title"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="lead-assign-title">Phân công hồ sơ</h3>
            <form className="lead-form" onSubmit={(e) => void onAssign(e)}>
              <label className="lead-field">
                <span className="lead-field__label">Nhân viên</span>
                <select
                  className="lead-select"
                  value={assignToId}
                  onChange={(e) => setAssignToId(e.target.value)}
                  disabled={!hasCap(user, 'crm_leads', 'assign') || assigning}
                >
                  <option value="">— Chọn —</option>
                  {staffOptions.map((s) => (
                    <option key={s.id} value={String(s.id)}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="lead-field">
                <span className="lead-field__label">Lý do</span>
                <input
                  className="lead-input"
                  value={assignReason}
                  onChange={(e) => setAssignReason(e.target.value)}
                  placeholder="Bắt buộc (≥ 3 ký tự)"
                  disabled={!hasCap(user, 'crm_leads', 'assign') || assigning}
                  required
                  minLength={3}
                />
              </label>
              <div className="modal-actions">
                <button type="button" className="btn btn-sm" onClick={() => setAssignOpen(false)}>
                  Đóng
                </button>
                <button
                  type="submit"
                  className="btn btn-sm btn-primary"
                  disabled={
                    assigning ||
                    !hasCap(user, 'crm_leads', 'assign') ||
                    assignReason.trim().length < 3 ||
                    !assignToId
                  }
                >
                  {assigning ? 'Đang phân…' : 'Phân công hồ sơ'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {showLmpTab && cockpitOpen && accessToken ? (
        <SalesCockpitDrawer open onClose={closeCockpit}>
          <LeadMeetingPrepPanel
            token={accessToken}
            leadId={leadId}
            user={user}
            leadStatus={lead?.status}
            autoFocus={prepDeepLink}
            onMessage={setMessage}
            onError={setError}
            onStatusChange={() => {
              void loadPrep();
            }}
          />
        </SalesCockpitDrawer>
      ) : null}

      {showCopilotDrawer ? (
        <>
          <div
            className="lead-copilot-backdrop"
            role="presentation"
            onClick={() => setCopilotDrawerOpen(false)}
          />
          {renderCopilotPanel('drawer', () => setCopilotDrawerOpen(false))}
        </>
      ) : null}

      {!useMobileTabs && copilotOn && lead && !loading && !copilotDrawerOpen ? (
        <button
          type="button"
          className="lead-copilot-fab"
          onClick={() => setCopilotDrawerOpen(true)}
          aria-label="Mở AI Copilot"
        >
          Mở AI Copilot
        </button>
      ) : null}
      {accessToken && leadMeetingPrepEnabled() && canViewLmp(user) ? (
        <>
          <ShortCallDebriefModal
            token={accessToken}
            leadId={leadId}
            activityId={callDebriefActivityId}
            open={callDebriefOpen}
            onClose={() => {
              setCallDebriefOpen(false);
              setCallDebriefActivityId(null);
            }}
            onSubmitted={() => setMessage('Đã gửi debrief nhanh — cảm ơn AM')}
            onError={(msg) => setError(msg)}
          />
          <PostCallDebriefModal
            token={accessToken}
            leadId={leadId}
            leadStatus={lead?.status ?? status}
            open={terminalDebriefOpen}
            onClose={() => setTerminalDebriefOpen(false)}
            onSubmitted={() => setMessage('Đã gửi debrief — cảm ơn AM')}
            onError={(msg) => setError(msg)}
          />
        </>
      ) : null}
      </div>
    </StaffPageShell>
  );
}
