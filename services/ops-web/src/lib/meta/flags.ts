/** Feature flags for Meta Enterprise B8/B9 UI. */

export function metaAlertDispatchEnabled(): boolean {
  const raw = (process.env.NEXT_PUBLIC_PTT_META_AGENT_ALERT_DISPATCH_ENABLED ?? '0').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

export function metaAlertsEnabled(): boolean {
  const raw = (process.env.NEXT_PUBLIC_PTT_META_ALERTS_ENABLED ?? '0').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

export function metaTrackingEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_TRACKING_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaAnomalyEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_ANOMALY_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaRoasEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_ROAS_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaAnomalyStatEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_ANOMALY_STAT_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaForecastEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_FORECAST_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaPixelsEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_PIXELS_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaIntelligenceEnabled(): boolean {
  return (
    metaAnomalyEnabled() ||
    metaRoasEnabled() ||
    metaAnomalyStatEnabled() ||
    metaForecastEnabled() ||
    metaPixelsEnabled()
  );
}

export function metaBreakdownEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_INSIGHTS_BREAKDOWN ?? '0').trim().toLowerCase(),
  );
}

export function metaCreativeRegistryEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_CREATIVE_REGISTRY_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaAuditRulesEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_AUDIT_RULES_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaLearningSyncEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_LEARNING_SYNC_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaDigestEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_DIGEST_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaKpiTargetsEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_GATEWAY_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaSacAuditEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_SAC_AUDIT_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaBrandKbEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_BRAND_KB_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaDecisionLogEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_DECISION_LOG_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaSignalQualityEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_SIGNAL_QUALITY_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaSeasonalityEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_SEASONALITY_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaAccountHealthEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_ACCOUNT_HEALTH_ENABLED ?? '0').trim().toLowerCase(),
  );
}

export function metaAdsOpsEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_ADS_OPS_ENABLED ?? '0').trim().toLowerCase(),
  );
}
