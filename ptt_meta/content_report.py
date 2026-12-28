"""Content Agent E10: weekly content report from sentence templates. No LLM, no send."""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any, Mapping
from zoneinfo import ZoneInfo

from ptt_meta.content_boost import ContentBoost
from ptt_meta.content_insights import ContentInsights, require_insights
from ptt_meta.content_ranking import ContentRanking
from ptt_meta.digest_report import LOW_CONFIDENCE, WEAK_LABEL

TZ = ZoneInfo("Asia/Ho_Chi_Minh")


class ContentReport:
    def __init__(self, insights: ContentInsights) -> None:
        self._insights = insights
        self._ranking = ContentRanking(insights)
        self._boost = ContentBoost(insights)

    def weekly(
        self, tenant: str, actor: str, query: Mapping[str, str], *, client_scope: Any = "*",
    ) -> dict[str, Any]:
        require_insights(self._insights._environ)
        client_id = str(query.get("client_id") or "")
        week = str(query.get("week") or "")
        start, end = _week_bounds(week, self._insights._clock)
        conn = self._insights._connect()
        try:
            with conn.cursor() as cur:
                self._insights._require_view(cur, tenant, actor)
                client_id = self._insights._client(cur, tenant, client_id, client_scope)
                self._insights._publish._scope(cur, tenant, client_id)
                cur.execute(
                    """
                    SELECT id::text, channel, meta_object_id, permalink, published_at
                      FROM publish_jobs
                     WHERE tenant_id = %s::uuid AND client_id = %s::uuid
                       AND state = 'PUBLISHED' AND published_at >= %s AND published_at < %s
                     ORDER BY published_at
                    """,
                    (tenant, client_id, start, end),
                )
                published = []
                for row in cur.fetchall():
                    auto = False
                    cur.execute(
                        """
                        SELECT 1 FROM content_approvals a
                          JOIN publish_jobs j ON j.tenant_id = a.tenant_id AND j.approval_id = a.id
                         WHERE j.tenant_id = %s::uuid AND j.id = %s::uuid
                           AND a.approver_role = 'system_ca1_auto'
                        """,
                        (tenant, row[0]),
                    )
                    auto = cur.fetchone() is not None
                    published.append({
                        "job_id": row[0], "channel": row[1], "meta_object_id": row[2],
                        "permalink": row[3],
                        "published_at": row[4].isoformat() if row[4] else None,
                        "auto_approved": auto,
                        "label": "tự duyệt" if auto else None,
                    })
            conn.commit()
        finally:
            conn.close()
        ranking = self._ranking.rank_client(
            tenant, actor, client_id, client_scope=client_scope,
        )
        proposals = self._boost.list_proposals(
            tenant, actor, {"client_id": client_id}, client_scope=client_scope,
        )
        insights = self._insights.list_posts(
            tenant, actor, {"client_id": client_id, "from": start.date().isoformat(), "to": end.date().isoformat()},
            client_scope=client_scope,
        )
        boost_results = []
        for item in proposals.get("proposals") or []:
            if item.get("status") in ("CR_PENDING_MANUAL", "CR_CREATED", "CONFIRMED"):
                boost_results.append({
                    "proposal_id": item.get("id"),
                    "job_id": item.get("job_id"),
                    "status": item.get("status"),
                    "label": WEAK_LABEL,
                    "measurement_method": "before_after",
                    "confidence": LOW_CONFIDENCE,
                    "note": "Kết quả boost so với organic là so trước/sau.",
                })
        sentences = [
            f"Tuần {start.date().isoformat()} đến {(end - timedelta(days=1)).date().isoformat()} (Asia/Ho_Chi_Minh).",
            f"Đã đăng {len(published)} bài.",
            f"Trong đó {sum(1 for row in published if row.get('auto_approved'))} bài tự duyệt.",
            f"Có insights cho {len(insights.get('posts') or [])} dòng.",
            f"Có {len(proposals.get('proposals') or [])} đề xuất boost.",
        ]
        if boost_results:
            sentences.append(f"Kết quả boost gắn nhãn {WEAK_LABEL}, độ tin cậy {LOW_CONFIDENCE}.")
        return {
            "client_id": client_id,
            "week_start": start.isoformat(),
            "week_end": end.isoformat(),
            "published": published,
            "insights": insights.get("posts") or [],
            "ranking": ranking,
            "boost_proposals": proposals.get("proposals") or [],
            "boost_results": boost_results,
            "sentences": sentences,
            "limits": [
                "TC.15 phần pre-flight ads chưa làm: E10 chỉ ghi sac_decisions cho đề xuất boost.",
                "D11 chưa tạo creative từ bài đã đăng; đề xuất xác nhận ở CR_PENDING_MANUAL.",
            ],
        }


def _week_bounds(week: str, clock: Any) -> tuple[datetime, datetime]:
    if week:
        day = datetime.fromisoformat(week).date()
    else:
        now = clock() if callable(clock) else datetime.now(TZ)
        if now.tzinfo is None:
            now = now.replace(tzinfo=TZ)
        day = now.astimezone(TZ).date()
    start_date = day - timedelta(days=day.weekday())
    start = datetime(start_date.year, start_date.month, start_date.day, tzinfo=TZ)
    return start, start + timedelta(days=7)
