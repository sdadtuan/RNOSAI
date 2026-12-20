"""GĐ3 D12 B4: creative bandit behind PTT_META_AGENT_BANDIT_ENABLED (default OFF). FR-6.21–6.26, AC-28.

A ranking for the next creative batch, not a live allocator (Meta splits the ad set budget between ads itself):
- creative_bandit.algorithm = thompson_sampling (the only one); random.Random(seed) with a mandatory seed that is
  recorded, so the same inputs and seed give the same run. Beta-Bernoulli posterior Beta(1 + s, 1 + n - s) per ad,
  success metric = conversions per impression (daily_performance, ad rows). No model chooses anything.
- An ad set is skipped when learning_status is LEARNING / FAIL / LEARNING_LIMITED (bandit_skip_learning) or anything
  else than SUCCESS, missing included (bandit_skip_unknown_learning), when it is in cooldown (meta_entities
  cooldown_until, or last_significant_edit_at + learning.cooldown_days_after_significant_edit), or when it already
  had a batch in the last change_batching.window_days (at most one batch per ad set per window, FR-6.10).
- No decision on an ad below creative_bandit.min_impressions_per_arm (null: PB-03.min_impressions).
- Pause proposals: PB-03 fatigue (frequency_7d above PB-03.frequency_7d) or a posterior probability of being best
  below creative_bandit.pause_below_prob_best (null: not used). Each is a pause_ad ChangeRequest that needs a person
  (Q-D5: a pause always does), marked "may relearn".
- New creatives: n_new <= creative_bandit.max_new_ads_per_batch and n_new / (kept + n_new) <= max_explore_share,
  checked with integers / fractions; either one null -> no new creative (bandit_params_unset). Each candidate must
  differ from the current best ad in exactly one of hook / cta / format / offer_presentation, all candidates in the
  same label; a violation rejects the whole batch of that ad set. New creatives are proposals only: they still go
  through the D11 draft path and pre-flight and are never ACTIVE.
- Nothing here calls Meta. The run (inputs digest, seed, params, decisions, skip reasons, CR ids) goes to the ledger.
"""
from __future__ import annotations

import hashlib
import json
import random
import uuid
from datetime import datetime, timedelta, timezone
from fractions import Fraction
from typing import Any, Mapping, Sequence

from ptt_meta.agent_flags import flag_enabled
from ptt_meta.audit_stub import AuditEvent, AuditSink, record_audit
from ptt_meta.change_requests import ChangeItem, ChangeRequestError
from ptt_meta.gd3_ledger import BANDIT_KEY, append, records

FLAG = "PTT_META_AGENT_BANDIT_ENABLED"
ALGORITHM = "thompson_sampling"
LABELS = ("hook", "cta", "format", "offer_presentation")
LEARNING_SKIP = frozenset({"LEARNING", "FAIL", "LEARNING_LIMITED"})
LEARNING_OK = "SUCCESS"
DRAWS = 2000
MAX_SEED = 2 ** 63 - 1
SUCCESS_METRIC = "conversions_per_impression"
RELEARN_NOTE = "Tạm dừng một ad có nguy cơ làm ad set học lại (FR-6.23, cần kiểm)."

E_DISABLED = "bandit_disabled"
E_INVALID = "bandit_invalid"
E_SEED = "bandit_seed_required"
E_ALGORITHM = "bandit_algorithm_unsupported"
SKIP_LEARNING = "bandit_skip_learning"
SKIP_UNKNOWN = "bandit_skip_unknown_learning"
SKIP_COOLDOWN = "bandit_skip_cooldown"
SKIP_WINDOW = "bandit_skip_batch_window"
SKIP_IMPRESSIONS = "bandit_skip_min_impressions"
SKIP_NO_ADS = "bandit_skip_no_ads"
PARAMS_UNSET = "bandit_params_unset"
ONE_VARIABLE = "bandit_one_variable_violation"
SPEC_FIELDS = frozenset({"idempotency_key", "client_id", "ad_account_id", "seed", "adsets"})


class BanditError(Exception):
    def __init__(self, code: str, **extra: Any) -> None:
        super().__init__(code)
        self.code = code
        self.extra = extra


def bandit_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(FLAG, environ)


def _param(params: Any, key: str) -> Any:
    getter = getattr(params, "get", None)
    return getter(key) if callable(getter) else None


def _when(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value:
        parsed = datetime.fromisoformat(value)
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


def bandit_params(params: Any) -> dict[str, Any]:
    min_impr = _param(params, "creative_bandit.min_impressions_per_arm")
    return {
        "algorithm": _param(params, "creative_bandit.algorithm") or ALGORITHM,
        "max_new_ads_per_batch": _param(params, "creative_bandit.max_new_ads_per_batch"),
        "max_explore_share": _param(params, "creative_bandit.max_explore_share"),
        "min_impressions_per_arm": min_impr if min_impr is not None else _param(params, "PB-03.min_impressions"),
        "pause_below_prob_best": _param(params, "creative_bandit.pause_below_prob_best"),
        "frequency_7d_max": _param(params, "PB-03.frequency_7d"),
        "window_days": _param(params, "change_batching.window_days"),
        "cooldown_days": _param(params, "learning.cooldown_days_after_significant_edit"),
    }


def _labels_ok(labels: Any) -> bool:
    return isinstance(labels, Mapping) and all(isinstance(labels.get(k), str) and labels[k].strip() for k in LABELS)


def _diff_labels(a: Mapping[str, Any], b: Mapping[str, Any]) -> list[str]:
    return [k for k in LABELS if str(a.get(k)).strip().lower() != str(b.get(k)).strip().lower()]


def one_variable(champion: Mapping[str, Any] | None, candidates: Sequence[Mapping[str, Any]]) -> tuple[bool, str | None]:
    """(ok, varied label). Every candidate differs from the champion in exactly one label, the same for all."""
    if not candidates:
        return True, None
    if champion is None or not _labels_ok(champion):
        return False, None
    varied: set[str] = set()
    for cand in candidates:
        if not _labels_ok(cand.get("labels")):
            return False, None
        diff = _diff_labels(champion, cand["labels"])
        if len(diff) != 1:
            return False, None
        varied.add(diff[0])
    return (len(varied) == 1), (next(iter(varied)) if len(varied) == 1 else None)


def max_new_allowed(kept: int, max_new: Any, share: Any) -> int | None:
    """Largest n with n <= max_new and n / (kept + n) <= share (exact fractions). None when a parameter is unset."""
    if max_new is None or share is None:
        return None
    if isinstance(max_new, bool) or not isinstance(max_new, int) or max_new < 0:
        raise BanditError(E_INVALID, fields=["creative_bandit.max_new_ads_per_batch"])
    if isinstance(share, bool) or not isinstance(share, (int, float, str)):
        raise BanditError(E_INVALID, fields=["creative_bandit.max_explore_share"])
    frac = Fraction(str(share))
    if not 0 <= frac <= 1:
        raise BanditError(E_INVALID, fields=["creative_bandit.max_explore_share"])
    n = max_new
    while n > 0 and Fraction(n, kept + n) > frac:
        n -= 1
    return n


def _check_arm(arm: Mapping[str, Any]) -> tuple[int, int]:
    n, s = arm.get("impressions"), arm.get("successes")
    if isinstance(n, bool) or isinstance(s, bool) or not isinstance(n, int) or not isinstance(s, int) or n < 0 or s < 0 or s > n:
        raise BanditError(E_INVALID, fields=[f"arm:{arm.get('ad_id')}"])
    return n, s


def decide_adset(adset: Mapping[str, Any], p: Mapping[str, Any], rng: random.Random, now: datetime,
                 last_batch_at: datetime | None) -> dict[str, Any]:
    """Decision for one ad set. Pure apart from the rng it is handed."""
    out: dict[str, Any] = {"adset_id": adset["adset_id"], "pauses": [], "new_creatives": [], "skipped": None,
                           "notes": []}
    status = str(adset.get("learning_status") or "UNKNOWN").upper()
    if status in LEARNING_SKIP:
        return {**out, "skipped": SKIP_LEARNING, "learning_status": status}
    if status != LEARNING_OK:
        return {**out, "skipped": SKIP_UNKNOWN, "learning_status": status}
    cooldown = _when(adset.get("cooldown_until"))
    edited = _when(adset.get("last_significant_edit_at"))
    days = p.get("cooldown_days")
    if (cooldown is not None and cooldown > now) or (
            edited is not None and days is not None and edited + timedelta(days=float(days)) > now):
        return {**out, "skipped": SKIP_COOLDOWN}
    window = p.get("window_days")
    if last_batch_at is not None and window is not None and last_batch_at + timedelta(days=float(window)) > now:
        return {**out, "skipped": SKIP_WINDOW, "last_batch_at": last_batch_at.isoformat()}
    arms = sorted((dict(a) for a in adset.get("arms") or []), key=lambda a: str(a.get("ad_id")))
    if not arms:
        return {**out, "skipped": SKIP_NO_ADS}
    min_impr = int(p["min_impressions_per_arm"]) if p.get("min_impressions_per_arm") is not None else None
    ready = []
    for arm in arms:
        n, s = _check_arm(arm)
        if min_impr is not None and n >= min_impr:
            ready.append((arm, n, s))
    out["undecided"] = [str(a["ad_id"]) for a in arms if a not in [r[0] for r in ready]]
    if not ready:
        return {**out, "skipped": SKIP_IMPRESSIONS}
    wins = {str(a["ad_id"]): 0 for a, _, _ in ready}
    for _ in range(DRAWS):
        best_id, best = None, -1.0
        for arm, n, s in ready:
            value = rng.betavariate(1 + s, 1 + n - s)
            if value > best:
                best_id, best = str(arm["ad_id"]), value
        wins[str(best_id)] += 1
    prob_best = {k: Fraction(v, DRAWS) for k, v in wins.items()}
    out["prob_best"] = {k: float(v) for k, v in prob_best.items()}
    champion = max(ready, key=lambda r: (Fraction(1 + r[2], 2 + r[1]), str(r[0]["ad_id"])))[0]
    out["champion"] = str(champion["ad_id"])
    threshold = p.get("pause_below_prob_best")
    freq_max = p.get("frequency_7d_max")
    for arm, _n, _s in ready:
        ad = str(arm["ad_id"])
        if ad == out["champion"]:
            continue
        reasons = []
        freq = arm.get("frequency_7d")
        if freq_max is not None and isinstance(freq, (int, float)) and not isinstance(freq, bool) and freq > float(freq_max):
            reasons.append("pb03_frequency")
        if threshold is not None and prob_best[ad] < Fraction(str(threshold)):
            reasons.append("low_prob_best")
        if reasons:
            out["pauses"].append({"ad_id": ad, "reasons": reasons, "prob_best": float(prob_best[ad]),
                                  "note": RELEARN_NOTE})
    candidates = [dict(c) for c in adset.get("candidates") or []]
    ok, varied = one_variable(champion.get("labels"), candidates)
    if not ok:
        return {**out, "pauses": [], "skipped": ONE_VARIABLE}
    kept = len(arms) - len(out["pauses"])
    allowed = max_new_allowed(kept, p.get("max_new_ads_per_batch"), p.get("max_explore_share"))
    if candidates and allowed is None:
        out["notes"].append(PARAMS_UNSET)
    elif candidates and allowed:
        chosen = rng.sample(sorted(candidates, key=lambda c: str(c.get("creative_submission_id"))),
                            min(allowed, len(candidates)))
        out["new_creatives"] = [{"creative_submission_id": c["creative_submission_id"], "varied_label": varied,
                                 "labels": dict(c["labels"]), "status": "PAUSED",
                                 "next_step": "draft_campaigns_preflight"} for c in chosen]
    out["batched"] = bool(out["pauses"] or out["new_creatives"])
    return out


def decide_batch(adsets: Sequence[Mapping[str, Any]], params: Any, *, seed: Any, now: datetime,
                 last_batches: Mapping[str, datetime] | None = None) -> dict[str, Any]:
    """Run over the ad sets in id order with one rng seeded by `seed`. Deterministic for the same inputs."""
    if isinstance(seed, bool) or not isinstance(seed, int) or not 0 <= seed <= MAX_SEED:
        raise BanditError(E_SEED)
    p = bandit_params(params)
    if p["algorithm"] != ALGORITHM:
        raise BanditError(E_ALGORITHM, algorithm=p["algorithm"])
    rng = random.Random(seed)
    decisions = [decide_adset(a, p, rng, now, (last_batches or {}).get(str(a["adset_id"])))
                 for a in sorted(adsets, key=lambda a: str(a["adset_id"]))]
    return {"algorithm": ALGORITHM, "seed": seed, "draws": DRAWS, "success_metric": SUCCESS_METRIC,
            "params": {k: (str(v) if isinstance(v, Fraction) else v) for k, v in p.items()}, "decisions": decisions}


# --- server inputs --------------------------------------------------------------------------------------------------

ENTITY_SQL = """
SELECT external_id, learning_status, cooldown_until, last_significant_edit_at
FROM meta_entities WHERE tenant_id = %(tenant_id)s AND external_id = ANY(%(ids)s)
"""
AD_METRICS_SQL = """
SELECT external_adset_id, external_ad_id, COALESCE(SUM(impressions), 0)::bigint, COALESCE(SUM(conversions), 0)::bigint,
       COALESCE(SUM(impressions) FILTER (WHERE performance_date >= %(week)s), 0)::float8,
       COALESCE(SUM(reach) FILTER (WHERE performance_date >= %(week)s), 0)::float8
FROM daily_performance
WHERE tenant_id = %(tenant_id)s AND insight_level = 'ad' AND external_adset_id = ANY(%(ids)s)
GROUP BY external_adset_id, external_ad_id
"""


def load_inputs_pg(cur: Any, tenant_id: str, adset_specs: Sequence[Mapping[str, Any]], now: datetime) -> list[dict[str, Any]]:
    """learning / cooldown from meta_entities (missing row: UNKNOWN), per-ad impressions and conversions from
    daily_performance; frequency_7d is impressions / reach of the last 7 days (approximation, reach is not additive).
    Labels and candidates come from the request (they describe creatives, they are not facts about delivery)."""
    from ptt_meta.cr_server_inputs import legacy_rls

    legacy_rls(cur, tenant_id)
    ids = [str(s["adset_id"]) for s in adset_specs]
    cur.execute(ENTITY_SQL, {"tenant_id": tenant_id, "ids": ids})
    entities = {str(r[0]): r for r in cur.fetchall()}
    cur.execute(AD_METRICS_SQL, {"tenant_id": tenant_id, "ids": ids, "week": (now - timedelta(days=7)).date()})
    metrics: dict[str, dict[str, dict[str, Any]]] = {}
    for adset, ad, impressions, conversions, week_impr, week_reach in cur.fetchall():
        metrics.setdefault(str(adset), {})[str(ad)] = {
            "impressions": int(impressions), "successes": min(int(conversions), int(impressions)),
            "frequency_7d": (week_impr / week_reach) if week_reach else None}
    out = []
    for spec in adset_specs:
        adset = str(spec["adset_id"])
        entity = entities.get(adset)
        labels = {str(a["ad_id"]): a.get("labels") for a in spec.get("ads") or []}
        arms = [{"ad_id": ad, "labels": labels.get(ad), **m} for ad, m in sorted(metrics.get(adset, {}).items())]
        out.append({"adset_id": adset, "learning_status": entity[1] if entity else None,
                    "cooldown_until": entity[2] if entity else None,
                    "last_significant_edit_at": entity[3] if entity else None,
                    "arms": arms, "candidates": list(spec.get("candidates") or [])})
    return out


def last_batches(unit: Any) -> dict[str, datetime]:
    out: dict[str, datetime] = {}
    for r in records(unit, BANDIT_KEY):
        at = _when(r.get("at"))
        for d in (r.get("data") or {}).get("decisions") or []:
            if d.get("batched") and at is not None:
                key = str(d.get("adset_id"))
                out[key] = max(out.get(key, at), at)
    return out


def get_run(unit: Any, run_id: str) -> dict[str, Any] | None:
    recs = records(unit, BANDIT_KEY, object_id=run_id)
    if not recs:
        return None
    r = recs[-1]
    return {"run_id": run_id, "client_id": r.get("client_id"), "actor_id": r.get("actor_id"), "at": r.get("at"),
            **dict(r.get("data") or {})}


def _validate(spec: Mapping[str, Any]) -> list[str]:
    errors = [f"unknown:{k}" for k in sorted(set(spec) - SPEC_FIELDS)]
    for key in ("idempotency_key", "client_id", "ad_account_id"):
        if not isinstance(spec.get(key), str) or not spec[key].strip() or len(spec[key]) > 200:
            errors.append(key)
    adsets = spec.get("adsets")
    if not isinstance(adsets, list) or not 1 <= len(adsets) <= 20:
        errors.append("adsets")
        return errors
    seen = set()
    for index, item in enumerate(adsets):
        if not isinstance(item, Mapping) or set(item) - {"adset_id", "ads", "candidates"} \
                or not isinstance(item.get("adset_id"), str) or not item["adset_id"].strip():
            errors.append(f"adsets[{index}]")
            continue
        if item["adset_id"] in seen:
            errors.append(f"adsets[{index}].duplicate")
        seen.add(item["adset_id"])
        for ad in item.get("ads") or []:
            if not isinstance(ad, Mapping) or set(ad) - {"ad_id", "labels"} or not isinstance(ad.get("ad_id"), str):
                errors.append(f"adsets[{index}].ads")
        for cand in item.get("candidates") or []:
            if not isinstance(cand, Mapping) or set(cand) - {"creative_submission_id", "labels"} \
                    or not isinstance(cand.get("creative_submission_id"), str):
                errors.append(f"adsets[{index}].candidates")
    return errors


def run_bandit(
    repo: Any,
    data: Any = None,
    *,
    tenant_id: str,
    actor: str,
    spec: Mapping[str, Any],
    inputs: Any,
    params: Any = None,
    request_id: str | None = None,
    facts: Any = None,
    stores: Mapping[str, Any] | None = None,
    environ: Mapping[str, str] | None = None,
    now: datetime | None = None,
    audit_sink: AuditSink | None = None,
) -> dict[str, Any]:
    """One run: inputs(unit, spec adsets, now) -> decisions -> pause_ad CRs (people decide) -> ledger record."""
    from ptt_meta.change_requests import create_change_request
    from ptt_meta.cr_approvals import server_now
    from ptt_meta.cr_server_inputs import lock_cr_row, run_policy_check_server
    from ptt_meta.draft_campaigns import data_for
    from ptt_meta.policy_params import resolve_policy_params

    if not bandit_enabled(environ):
        raise BanditError(E_DISABLED)
    if "seed" not in spec or spec.get("seed") is None:
        raise BanditError(E_SEED)
    errors = _validate(spec)
    if errors:
        raise BanditError(E_INVALID, fields=errors)
    moment = server_now(now)
    tenant = str(tenant_id).lower()
    client = str(spec["client_id"]).lower()
    account = str(spec["ad_account_id"]).strip()
    run_id = str(uuid.uuid5(uuid.UUID("b4d12000-0000-4000-8000-00000000b4d1"), f"{tenant}:{spec['idempotency_key']}"))
    store = data_for(repo, data)
    with repo.unit(tenant) as unit:
        existing = get_run(unit, run_id)
        if existing is not None:
            return {**existing, "replayed": True}
        account_row = store.account(unit, client, account)
        if account_row is None:
            raise BanditError("ad_account_not_in_client")
        resolved = params if params is not None else resolve_policy_params(
            tenant_id=tenant, client_id=client, ad_account_id=account, playbook_code=None,
            documents=list(unit.active_policies()), environ=environ)
        adsets = inputs(unit, list(spec["adsets"]), moment)
        batches = last_batches(unit)
    result = decide_batch(adsets, resolved, seed=spec["seed"], now=moment, last_batches=batches)
    digest = hashlib.sha256(json.dumps(adsets, sort_keys=True, default=str).encode()).hexdigest()
    crs: list[dict[str, Any]] = []
    for decision in result["decisions"]:
        for pause in decision["pauses"]:
            try:
                made = create_change_request(
                    repo, tenant_id=tenant, client_id=client, submitted_by=actor, source="human",
                    idempotency_key=f"bandit:{run_id}:{pause['ad_id']}",
                    items=[ChangeItem("ad", pause["ad_id"], "ACTIVE", "PAUSED")], action="pause_ad",
                    diff={"proposed_by": "creative_bandit", "run_id": run_id, "adset_id": decision["adset_id"],
                          "reasons": pause["reasons"], "relearn_risk": RELEARN_NOTE},
                    object_level="ad", external_object_id=pause["ad_id"], ad_account_id=account,
                    currency=account_row.get("currency"), account_timezone=account_row.get("timezone_name"),
                    environ=environ, audit_sink=audit_sink)
            except ChangeRequestError as exc:
                crs.append({"ad_id": pause["ad_id"], "error": exc.code})
                continue
            cr = made.change_request.id
            if made.created:
                with repo.unit(tenant) as unit:
                    row = lock_cr_row(unit, cr) or {}
                    given = dict(facts(row, []) if callable(facts) else (facts or {}))
                run_policy_check_server(repo, tenant_id=tenant, cr_id=cr, fresh_facts=given, stores=stores,
                                        actor_id=actor, environ=environ, now=moment)
            with repo.unit(tenant) as unit:
                status = (lock_cr_row(unit, cr) or {}).get("status")
            crs.append({"ad_id": pause["ad_id"], "cr_id": cr, "status": status})
    data = {**result, "inputs_sha256": digest, "crs": crs, "ad_account_id": account,
            "proposals_only": True, "never_active": True}
    with repo.unit(tenant) as unit:
        append(unit, BANDIT_KEY, object_id=run_id, kind="run", actor_id=actor, at=moment, client_id=client,
               scope="account", scope_id=account, data=data)
    record_audit(AuditEvent(action="bandit.run", actor=actor, object_ref=run_id, tenant_id=tenant,
                            after={"request_id": request_id, "seed": spec["seed"], "crs": [c.get("cr_id") for c in crs],
                                   "skipped": {d["adset_id"]: d["skipped"] for d in result["decisions"] if d["skipped"]}}),
                 audit_sink)
    return {"run_id": run_id, "client_id": client, "actor_id": actor, "at": moment.isoformat(), **data,
            "replayed": False}
