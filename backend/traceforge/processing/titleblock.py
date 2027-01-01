"""Title-block detection + ISO 7200 field mapping (LANE R5-ISO, RESTRATEGY R5).

Pure functions over region hypotheses + OCR token boxes -- no raster access,
no store access, no mutation.

Strategy (docs/RESTRATEGY.md R5 row):
1. Primary: regions classified ``border-titleblock`` (S4 region segmentation's
   dedicated class; found on pages 1-2, docs/ACCURACY.md section 6).
2. Fallback A (bottom-structure band): when the region class yields nothing
   plausible, look for the horizontal structure rows of a sheet-bottom block:
   wide horizontal member regions clustered by y-overlap in the lower sheet
   area. This closes docs/ACCURACY.md F6 (page 3: 0 ``border-titleblock``
   regions, but a full-width bordered grid table at the sheet bottom whose
   rows surface as wide horizontal text/structure regions).
3. Fallback B (label-token cluster): no usable regions at all -- bottom-most
   y-overlapping cluster of OCR tokens containing a known field label.

Field extraction: tokens inside the detected box are matched against a
multilingual ISO 7200 label table (English AND the Albanian labels observed
on the real sheet: "Data", "Emri e mbiemri", "Nenshkri.", ...
-- docs/ACCURACY.md section 6 / page-3 title block), using exact / prefix /
contains normalization. Values are same-row tokens right of the label.
Label provenance (matched surface form + match kind) is carried on every
field. Unlabeled boxes still report ``found`` with box + confidence and leave
``fields`` empty -- never guess field values.
"""

from __future__ import annotations

import unicodedata
from typing import Any, Iterable

__all__ = ["detect_titleblock", "ISO_FIELD_KEYS", "LABEL_TABLE"]


# ------------------------------------------------------------------ labels --
# ISO 7200 field vocabulary used for the output keys: title / legal_owner /
# sheet_scale / date / author / remark. Labels are normalized (lowercase,
# ASCII-folded, diacritics stripped) at match time; Albanian surface forms
# observed on the real sheets are first-class table members.
ISO_FIELD_KEYS = ("title", "legal_owner", "sheet_scale", "date", "author", "remark")

LABEL_TABLE: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("title", ("title", "titull", "titulli")),
    ("legal_owner", (
        "legal owner", "owner", "company", "firm",
        "universitet", "universiteti", "fakultet", "fakulteti",
        "subjekti",
    )),
    ("sheet_scale", ("scale", "skala", "shkalla", "skale")),
    ("date", ("date", "data")),
    ("author", ("author", "drawn by", "drawn", "name", "prepared by",
                "emri e mbiemri", "emri e mbiemrit", "emri", "mbiemri", "konst")),
    ("remark", ("remark", "remarks", "notes", "signature", "signed",
                "nensh", "shenim", "vertet", "perpj", "stand")),
)


def _ascii_fold(text: str) -> str:
    """Lowercase + strip diacritics/punctuation so 'Emri.' / 'Emri e mbiemri'
    / 'Nnshkri.' fold consistently."""
    norm = unicodedata.normalize("NFKD", str(text))
    data = norm.encode("ascii", "ignore").decode("ascii").lower()
    out = []
    for ch in data:
        out.append(ch if ch.isalnum() else " ")
    return " ".join("".join(out).split())


def _match_label(text: str) -> tuple[str, str, str] | None:
    """(field_key, surface_label, match_kind) for a token text, or None."""
    norm = _ascii_fold(text)
    if not norm:
        return None
    best: tuple[str, str, str] | None = None
    for key, variants in LABEL_TABLE:
        for lbl in variants:
            if norm == lbl:
                return key, lbl, "exact"
            if norm.startswith(lbl):
                if best is None or len(lbl) > len(best[1]):
                    best = (key, lbl, "prefix")
            elif lbl in norm:
                if best is None or len(lbl) > len(best[1]):
                    best = (key, lbl, "contains")
    return best


# ------------------------------------------------------------ normalization --
def _region_box(reg: Any) -> tuple[float, float, float, float, str, float] | None:
    """(x1, y1, x2, y2, class, confidence) from a Region dataclass or dict.

    Region.bbox (traceforge.processing.region_segmentation.Region) is an
    OpenCV-style ``(x, y, w, h)`` tuple; dict regions may carry the same
    ``bbox`` or explicit ``x1/y1/x2/y2``.
    """
    if isinstance(reg, dict):
        bbox = reg.get("bbox")
        conf = float(reg.get("confidence", 0.9))
        cls = str(reg.get("top_type") or reg.get("type") or reg.get("class") or "unknown")
        if bbox is None:
            if all(k in reg for k in ("x1", "y1", "x2", "y2")):
                return (float(reg["x1"]), float(reg["y1"]), float(reg["x2"]),
                        float(reg["y2"]), cls, conf)
            return None
    else:
        bbox = getattr(reg, "bbox", None)
        if bbox is None or len(bbox) != 4:
            return None
        conf_prop = getattr(reg, "best_confidence", None)
        if conf_prop is not None:
            conf = float(conf_prop)
        else:
            hyps = getattr(reg, "hypotheses", None)
            conf = float(hyps[0].confidence) if hyps else 0.9
        cls = str(getattr(reg, "top_type", None) or "unknown")
    if len(bbox) != 4:
        return None
    x, y, w, h = (float(v) for v in bbox)
    if w <= 0 or h <= 0:
        return None
    return x, y, x + w, y + h, cls, conf


def _token_box(tok: Any) -> tuple[float, float, float, float, str, float] | None:
    """(x1, y1, x2, y2, text, confidence); OcrToken.box is ``[x, y, w, h]``
    in image px (traceforge.processing.ocr contract). Accepts OcrToken
    dataclasses and plain ``{"text", "box", "conf"}`` dicts."""
    if hasattr(tok, "text"):
        text = str(tok.text)
        box = [float(v) for v in tok.box]
        conf = float(tok.conf)
    elif isinstance(tok, dict):
        text = str(tok.get("text", ""))
        box = [float(v) for v in tok.get("box", ())]
        conf = float(tok.get("conf", 1.0))
    else:
        return None
    if len(box) != 4:
        return None
    x, y, w, h = box
    if w <= 0 or h <= 0:
        return None
    return x, y, x + w, y + h, text, conf


def _page_dims(page_dims_px: Any) -> tuple[float, float] | None:
    """(width, height) px from ``(w, h)`` / ``[w, h]`` / ``{"width": w, "height": h}``."""
    if isinstance(page_dims_px, dict):
        w = page_dims_px.get("width", page_dims_px.get("w"))
        h = page_dims_px.get("height", page_dims_px.get("h"))
        if w and h:
            return float(w), float(h)
        return None
    try:
        seq = [float(v) for v in page_dims_px]
    except (TypeError, ValueError):
        return None
    if len(seq) == 2 and seq[0] > 0 and seq[1] > 0:
        return seq[0], seq[1]
    return None


def _union(boxes) -> tuple[float, float, float, float]:
    return (min(b[0] for b in boxes), min(b[1] for b in boxes),
            max(b[2] for b in boxes), max(b[3] for b in boxes))


def _pad_clip(box, W: float, H: float) -> tuple[float, float, float, float]:
    x1, y1, x2, y2 = box
    px, py = 0.01 * W, 0.01 * H
    return (max(0.0, x1 - px), max(0.0, y1 - py),
            min(W, x2 + px), min(H, y2 + py))


def _y_overlap(a1: float, a2: float, b1: float, b2: float) -> float:
    return min(a2, b2) - max(a1, b1)


# ---------------------------------------------------------------- detection --
def detect_titleblock(regions: Iterable[Any], tokens: Iterable[Any] = (),
                      page_dims_px: Any = None) -> dict[str, Any]:
    """Detect the title block and map its labels into ISO 7200 vocabulary.

    Returns ``{"found": bool, "box": [x1, y1, x2, y2] | None, "classes": [...],
    "fields": {field: {"text", "conf", "label", "match"}}, "confidence": float}``.
    ``box`` is in the same y-down pixel convention as the inputs; ``classes``
    lists the evidence classes (``border-titleblock`` region class, the
    member classes of the structure band, or ``ocr-label-cluster``).
    """
    out: dict[str, Any] = {
        "found": False,
        "box": None,
        "classes": [],
        "fields": {},
        "confidence": 0.0,
    }
    dims = _page_dims(page_dims_px)
    all_boxes = [b for b in (_region_box(r) for r in regions) if b is not None]
    tok_boxes = [t for t in (_token_box(t) for t in tokens) if t is not None]
    if not all_boxes and not tok_boxes:
        return out
    if dims is not None:
        W, H = dims
    else:
        W = max((b[2] for b in all_boxes), default=0.0)
        H = max((b[3] for b in all_boxes), default=0.0)
        if W <= 0.0 or H <= 0.0:
            return out

    box: tuple[float, float, float, float] | None = None
    classes: list[str] = []
    conf = 0.0
    found = False

    # 1) primary: border-titleblock region class ---------------------------
    titleblock = [b for b in all_boxes if b[4] == "border-titleblock"]
    if titleblock:
        u = _union([(b[0], b[1], b[2], b[3]) for b in titleblock])
        w, h = u[2] - u[0], u[3] - u[1]
        # Plausibility gate: the class also fires on misclassified
        # frame-border strips (pages 1-3: sub-1%-page slivers at the sheet
        # frame, docs/ACCURACY.md section 6 + F6). A real title block is a
        # bounded block in the lower sheet area: width >= 0.15 W, 0.02 H <=
        # h <= 0.45 H, fully below the upper frame (top <= 0.9 H, bottom
        # edge in the lower half). Unions failing this fall through to the
        # band/token fallbacks below.
        if (w >= 0.15 * W and 0.02 * H <= h <= 0.45 * H
                and u[3] >= 0.6 * H and u[1] <= 0.9 * H):
            box = _pad_clip(u, W, H)
            classes = ["border-titleblock"]
            conf = min(1.0, sum(b[5] for b in titleblock) / len(titleblock))
            found = True

    # 2) fallback A: bottom wide horizontal structure band ------------------
    if not found:
        band = _bottom_structure_band(all_boxes, W, H)
        if band is not None:
            box, classes, conf, found = band

    # 3) fallback B: bottom-most cluster of OCR label tokens ----------------
    if not found:
        tokc = _bottom_label_token_cluster(tok_boxes, H)
        if tokc is not None:
            box, classes, conf, found = tokc

    if not found or box is None:
        return out

    out["found"] = True
    out["box"] = [round(v, 1) for v in box]
    out["classes"] = sorted(set(classes))
    out["confidence"] = round(float(conf), 3)

    # field extraction: tokens inside the final box ------------------------
    inside = [t for t in tok_boxes
              if box[0] <= (t[0] + t[2]) / 2.0 <= box[2]
              and box[1] <= (t[1] + t[3]) / 2.0 <= box[3]]
    out["fields"] = _extract_fields(inside, W)
    return out


def _bottom_structure_band(all_boxes, W: float, H: float):
    """Wide horizontal region rows near the sheet bottom -> title-block band.

    Membership: horizontal (w >= h), wide (w >= 0.35 W + 1), thin relative to
    the page (h <= 0.25 H), and entirely inside the lower 45% of the sheet
    (top >= 0.55 H). Members are clustered greedily by y-overlap; adjacent
    clusters with a vertical gap <= 0.08 H merge. The bottom-most cluster
    with >= 2 wide members wins; band = its union (padded, clipped).
    """
    min_w = 0.35 * W + 1.0
    cands = []
    for x1, y1, x2, y2, cls, conf in all_boxes:
        w, h = x2 - x1, y2 - y1
        if h <= 0 or w < h or w < min_w or h > 0.25 * H or y1 < 0.55 * H:
            continue
        cands.append((y1, y2, x1, x2, cls, conf))
    if len(cands) < 2:
        return None

    clusters: list[list[tuple]] = []
    for c in sorted(cands, key=lambda c: c[0]):
        last = clusters[-1] if clusters else None
        if last and _y_overlap(c[0], c[1],
                               min(m[0] for m in last), max(m[1] for m in last)) > 0:
            last.append(c)
            continue
        clusters.append([c])
    if len(clusters) > 1:
        # merge adjacent clusters separated by a small vertical gap
        merged = [clusters[0]]
        for cl in clusters[1:]:
            if cl[0][0] - max(m[1] for m in merged[-1]) <= 0.08 * H:
                merged[-1].extend(cl)
            else:
                merged.append(cl)
        clusters = merged

    best = None
    for cl in clusters:            # ascending y -> keep the bottom-most
        if len(cl) >= 2:
            best = cl
    if best is None:
        return None

    u = _union([(c[2], c[0], c[3], c[1]) for c in best])
    box = _pad_clip(u, W, H)
    classes = sorted({c[4] for c in best})
    conf = min(0.9, 0.6 + 0.05 * len(best))
    return box, classes, conf, True


def _bottom_label_token_cluster(tok_boxes, H: float):
    """Bottom-most y-overlapping token cluster containing a known field label."""
    clusters: list[list] = []
    for t in sorted(tok_boxes, key=lambda t: t[1]):
        placed = False
        for cl in clusters:
            if any(_y_overlap(t[1], t[3], m[1], m[3]) > 0 for m in cl):
                cl.append(t)
                placed = True
                break
        if not placed:
            clusters.append([t])
    labeled = [cl for cl in clusters if any(_match_label(t[4]) for t in cl)]
    if not labeled:
        return None
    cl = max(labeled, key=lambda c: max(t[3] for t in c))   # bottom-most
    u = _union([(t[0], t[1], t[2], t[3]) for t in cl])
    W = max(max((t[2] for t in tok_boxes), default=u[2]), u[2])
    box = _pad_clip(u, W, max(H, u[3]))
    return box, ["ocr-label-cluster"], 0.6, True


def _extract_fields(inside: list, W: float) -> dict[str, dict[str, Any]]:
    """Label -> value mapping for tokens already inside the title-block box.

    A label token claims same-row non-label tokens right of it as its value.
    The value run ends at the next (different) label token or at a horizontal
    gap larger than 0.05 * W -- grid cells are separated by strokes, so
    non-contiguous row text belongs to a different cell. A label with no
    value token still yields an honest entry with empty text; unknown text
    never maps to a field (never guessed). When several tokens map to the
    same field the highest-confidence claim wins.
    """
    GAP_MAX = 0.05 * W
    fields: dict[str, dict[str, Any]] = {}
    label_toks = [t for t in inside if _match_label(t[4]) is not None]
    for tok in label_toks:
        match = _match_label(tok[4])
        assert match is not None
        key, label, kind = match
        row_labels = [t for t in label_toks
                      if t is not tok and _y_overlap(tok[1], tok[3], t[1], t[3]) > 0]
        run_x_end = tok[2]
        values = []
        # value run stops at the next label token's start (a new cell)
        stop_x = min((rl[0] for rl in row_labels if rl[0] > tok[0]), default=None)
        for cand in sorted((t for t in inside
                            if _match_label(t[4]) is None
                            and t[0] >= tok[2] - 0.01
                            and _y_overlap(tok[1], tok[3], t[1], t[3]) > 0),
                           key=lambda t: t[0]):
            if cand[0] - run_x_end > GAP_MAX:
                break
            if stop_x is not None and cand[0] >= stop_x:
                break
            values.append(cand)
            run_x_end = max(run_x_end, cand[2])
        if values:
            text = " ".join(t[4].strip() for t in values if t[4].strip())
            conf = min([t[5] for t in values] + [tok[5]])
        else:
            text, conf = "", tok[5]
        entry = {"text": text, "conf": round(float(conf), 3),
                 "label": label, "match": kind}
        if key not in fields or entry["conf"] > fields[key]["conf"]:
            fields[key] = entry
    ordered = {k: fields[k] for k in ISO_FIELD_KEYS if k in fields}
    ordered.update({k: v for k, v in fields.items() if k not in ISO_FIELD_KEYS})
    return ordered
