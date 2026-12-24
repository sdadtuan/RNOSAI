"""Pick one provider profile for a tenant and job kind. No silent substitute."""

from __future__ import annotations

from typing import Any, Mapping

from ptt_meta.asset_generation.errors import AssetError


def choose_profile(routing: Any, tenant_id: str, job_kind: str, profiles: Mapping[str, Mapping[str, Any]],
                   *, failed_before_send: bool = False) -> Mapping[str, Any]:
    if not isinstance(routing, Mapping):
        raise AssetError("provider_route_missing")
    chosen = routing.get(job_kind)
    if isinstance(chosen, Mapping):
        profile_id = str(chosen.get("profile") or "")
        fallbacks = [str(item) for item in (chosen.get("fallback") or [])]
        tenants = {str(item).lower() for item in (chosen.get("fallback_tenants") or [])}
    else:
        profile_id = str(chosen or "")
        fallbacks = []
        tenants = set()
    if failed_before_send:
        if tenant_id.lower() not in tenants or not fallbacks:
            raise AssetError("provider_route_missing")
        profile_id = fallbacks[0]
    profile = profiles.get(profile_id)
    if profile is None:
        raise AssetError("provider_route_missing")
    kinds = set(profile.get("kinds") or [])
    if job_kind not in kinds:
        raise AssetError("provider_kind_unsupported")
    return profile
