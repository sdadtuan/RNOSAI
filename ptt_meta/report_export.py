"""Meta hub client report PDF export (Prod-S2)."""
from __future__ import annotations

import os
from datetime import datetime
from io import BytesIO
from typing import Any

from ptt_meta.audit_rules import audit_public_lines

FONT_NAME = "PttUnicode"
FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
)


def resolve_unicode_font() -> str:
    for path in FONT_CANDIDATES:
        if os.path.isfile(path):
            return path
    raise RuntimeError("unicode_font_missing")


def ensure_unicode_font() -> str:
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    if FONT_NAME not in pdfmetrics.getRegisteredFontNames():
        pdfmetrics.registerFont(TTFont(FONT_NAME, resolve_unicode_font()))
    return FONT_NAME


def wrap_text(measure: Any, text: str, font: str, size: float, width: float) -> list[str]:
    """Break a line on width. A long token is split by character, not cut off."""
    lines: list[str] = []
    current = ""
    for char in text:
        if char == "\n":
            lines.append(current)
            current = ""
            continue
        trial = current + char
        if measure(trial, font, size) <= width:
            current = trial
            continue
        if current:
            lines.append(current)
        current = char
    if current or not lines:
        lines.append(current)
    return lines


def build_meta_hub_pdf(
    hub: dict[str, Any],
    *,
    customer_label: str = "",
) -> tuple[BytesIO, str]:
    try:
        from reportlab.lib import colors
        from reportlab.lib.pagesizes import A4
        from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
        from reportlab.lib.units import mm
        from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    except ImportError as exc:
        raise RuntimeError("Cần cài reportlab: pip install reportlab") from exc

    summary = hub.get("summary") or {}
    date_from = hub.get("date_from") or "—"
    date_to = hub.get("date_to") or "—"
    company = customer_label.strip() or "Meta Ads Hub"
    primary = colors.HexColor("#1877F2")

    font = ensure_unicode_font()
    buf = BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=16 * mm, rightMargin=16 * mm)
    styles = getSampleStyleSheet()
    styles["Normal"].fontName = font
    title_style = ParagraphStyle("MetaTitle", parent=styles["Title"], textColor=primary, fontName=font)
    story: list[Any] = []

    story.append(Paragraph(f"Báo cáo Meta Ads — {company}", title_style))
    story.append(
        Paragraph(
            f"Kỳ {date_from} → {date_to} · Xuất {datetime.now().strftime('%Y-%m-%d %H:%M')}",
            styles["Normal"],
        ),
    )
    story.append(Spacer(1, 10))

    kpi_rows: list[list[str]] = [["Chỉ số", "Giá trị"]]
    kpi_rows.append(["Spend", f"{float(summary.get('total_spend') or 0):,.0f} VND"])
    kpi_rows.append(["Leads CRM", str(summary.get("total_leads") or 0)])
    avg_cpl = summary.get("avg_cpl")
    kpi_rows.append(["CPL TB", f"{float(avg_cpl):,.0f} VND" if avg_cpl is not None else "—"])
    kpi_rows.append(["Chưa map", str(summary.get("unmapped_campaigns") or 0)])
    kpi_rows.append(["Vượt target", str(summary.get("over_target_rows") or 0)])

    tbl = Table(kpi_rows, colWidths=[80 * mm, 80 * mm])
    tbl.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), primary),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("GRID", (0, 0), (-1, -1), 0.25, colors.grey),
                ("FONTNAME", (0, 0), (-1, -1), font),
                ("FONTSIZE", (0, 0), (-1, -1), 9),
            ]
        )
    )
    story.append(tbl)
    doc.build(story)
    buf.seek(0)
    filename = f"meta-hub-{date_from}_{date_to}.pdf"
    return buf, filename


def build_audit_pdf(findings: list[dict[str, Any]]) -> tuple[BytesIO, str]:
    """Appendix-style finding list. Phone, email, and lead names are removed first."""
    try:
        from reportlab.lib.pagesizes import A4
        from reportlab.pdfgen import canvas
    except ImportError as exc:
        raise RuntimeError("Cần cài reportlab: pip install reportlab") from exc

    font = ensure_unicode_font()
    lines = ["Báo cáo kiểm tra"] + audit_public_lines(findings)
    buf = BytesIO()
    pdf = canvas.Canvas(buf, pagesize=A4)
    width = A4[0] - 80
    pdf.setFont(font, 10)
    y = 800
    for line in lines:
        for piece in wrap_text(pdf.stringWidth, line, font, 10, width):
            if y < 40:
                pdf.showPage()
                pdf.setFont(font, 10)
                y = 800
            pdf.drawString(40, y, piece)
            y -= 16
    pdf.save()
    buf.seek(0)
    return buf, "meta-audit.pdf"
