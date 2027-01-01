"""Deterministic consensus scale engine (LANE R3-SCALE).

Consumes the FROZEN R2 dimension-record schema (docs/LANE-R2-DIMS.md,
``DimensionRecord``) plus an optional drawn-frame reference and produces a
decision block:

    {"state": "confirmed", "pxPerMm": float, "agreementCount": int,
     "residualPct": float, ...rendering extras}
  | {"state": "ambiguous", "candidates": [{pxPerMm, count, references, ...}]}
  | {"state": "unresolved", "reason": str}

Purity contract (brief deliverable A): no global state, no randomness, no I/O,
pure functions over plain dicts. This module deliberately does NOT import
``convert.py`` (owned by the R2 lane): it compiles against the frozen record
schema alone. It also accepts nothing from which image DPI could be inferred:
DPI-only scale inference stays forbidden (SPEC section-1 red line: never infer
physical size from image DPI alone).

Channels:
  a) text spans: every record with a value magnitude AND an association whose
     ``measuredPx`` is a positive number yields
     ``pxPerMm_candidate = measuredPx / magnitude``. Candidates are tagged
     with an axis (the deterministic text-orientation heuristic: a record box
     wider than tall is horizontal "x" text, otherwise vertical "y" text) and
     clustered per axis: agreement within 0.5 % after normalizing the x/y
     axes separately. Weights are ``conf * association-kind priors``
     (diameter 1.0, extension 0.9, span 0.8; radius joins the diameter class
     at 0.9; unknown kinds fall back to 0.5).
  b) frame/sheet: when the project doc pageDims (mm) match a drawn frame
     (visible border pixel span), each axis ratio px/mm is one additional
     reference (weight 1.0: the sheet dims are committed document facts).
  c) anisotropy guard: when BOTH axes independently reach a "confirmed"
     consensus and the two px/mm values differ by more than 2 %, the decision
     is NOT auto-confirmed: the top-level state becomes "ambiguous" with a
     warning "anisotropic-scale" and the per-axis decisions split out for the
     report only (``axes``), never as an auto-applicable single scale.

Decision rules (SPEC data-integrity):
  - fewer than 2 agreeing references => never "confirmed" ("unresolved",
    reason mentions "too few references"); the candidates (with reference
    record ids and the residual) stay attached for rendering.
  - a rival cluster with >= 2 agreeing references alongside the consensus
    cluster is a genuine disagreement => "ambiguous" listing all clusters.
  - the outlier case (5 agreeing + 1 stray) stays "confirmed"; the stray is
    reported in ``rejected`` with its references.

NO state is auto-applied anywhere: "confirmed" is a suggestion the review UI
may prefill into the EXISTING manual scale override input after an explicit
user click.
"""
from __future__ import annotations

import math
from typing import Any

__all__ = [
    "AGREEMENT_TOLERANCE",
    "ANISOTROPY_TOLERANCE",
    "ANISOTROPIC_WARNING",
    "KIND_PRIORS",
    "DEFAULT_PRIOR",
    "MIN_AGREEING_REFERENCES",
    "FRAME_WEIGHT",
    "gather_references",
    "cluster_candidates",
    "decide_reference_pool",
    "decide_scale",
]

#: Agreement band between two candidate px/mm values (0.5 %, relative to the
#: smaller value) within one axis.
AGREEMENT_TOLERANCE = 0.005

#: x-axis vs y-axis consensus values differing more than this => anisotropic.
ANISOTROPY_TOLERANCE = 0.02

ANISOTROPIC_WARNING = "anisotropic-scale"

#: Association-kind weight priors (brief channel a). "radius" is the companion
#: of "diameter" on circular annotations (same measuring quality class); kinds
#: outside the table fall back to :data:`DEFAULT_PRIOR`.
KIND_PRIORS: dict[str, float] = {"diameter": 1.0, "extension": 0.9, "span": 0.8, "radius": 0.9}
DEFAULT_PRIOR = 0.5

#: SPEC data-integrity: fewer agreeing references can never confirm.
MIN_AGREEING_REFERENCES = 2

#: The frame channel weight: pageDims mm are committed document facts.
FRAME_WEIGHT = 1.0


# ------------------------------------------------------------ reference pool --
def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _finite_positive(value: Any) -> bool:
    return _is_number(value) and float(value) > 0


def _record_axis(record: dict) -> str:
    """Deterministic axis tag from the record's text-box aspect.

    A dimension text sits along its dimension line, so a box wider than tall
    is a horizontal "x" annotation and anything else ("y") is vertical. This
    is the axis normalization the per-axis clustering needs; it is a heuristic
    over the FROZEN record schema (no extra geometry is smuggled in).
    """
    box = record.get("box")
    if isinstance(box, (list, tuple)) and len(box) >= 4 and all(_is_number(v) for v in box[:4]):
        x1, y1, x2, y2 = (float(v) for v in box[:4])
        w = abs(x2 - x1)
        h = abs(y2 - y1)
        return "x" if w >= h else "y"
    return "x"


def _association_weight(kind: Any, conf: Any) -> float:
    prior = KIND_PRIORS.get(kind, DEFAULT_PRIOR) if isinstance(kind, str) else DEFAULT_PRIOR
    confidence = max(0.0, min(1.0, float(conf))) if _is_number(conf) else 0.0
    return confidence * prior


def _frame_refs(page_dims_mm: Any, frame_px: Any) -> list[dict]:
    """Channel b: one x and one y reference from committed page mm vs drawn frame px."""
    if not isinstance(page_dims_mm, dict) or not isinstance(frame_px, dict):
        return []
    if not (_finite_positive(page_dims_mm.get("w")) and _finite_positive(page_dims_mm.get("h"))):
        return []
    if not (_finite_positive(frame_px.get("w")) and _finite_positive(frame_px.get("h"))):
        return []
    return [
        {
            "axis": axis,
            "pxPerMm": round(float(frame_px[px_key]) / float(page_dims_mm[mm_key]), 6),
            "weight": FRAME_WEIGHT,
            "recordId": None,
            "entityId": None,
            "kind": "frame",
            "source": "frame",
        }
        for axis, mm_key, px_key in (("x", "w", "w"), ("y", "h", "h"))
    ]


def gather_references(
    records: Any,
    page_dims_mm: Any = None,
    frame_px: Any = None,
) -> list[dict]:
    """Channel a + b: measurable scale references from the frozen schema.

    Records without a parseable magnitude or without an association carrying a
    positive ``measuredPx`` contribute nothing (they are exactly the
    magnitude-only / unassociated records (with no frame dims given this is
    the DPI-only dead end, which stays unresolvable by design).
    """
    refs: list[dict] = []
    if isinstance(records, list):
        for record in records:
            if not isinstance(record, dict):
                continue
            value = record.get("value")
            magnitude = value.get("magnitude") if isinstance(value, dict) else None
            if not _finite_positive(magnitude):
                continue
            associations = record.get("associations")
            if not isinstance(associations, list):
                continue
            axis = _record_axis(record)
            for association in associations:
                if not isinstance(association, dict):
                    continue
                measured_px = association.get("measuredPx")
                if not _finite_positive(measured_px):
                    continue
                kind = association.get("kind")
                entity_id = association.get("entityId")
                record_id = record.get("id")
                refs.append({
                    "axis": axis,
                    "pxPerMm": round(float(measured_px) / float(magnitude), 6),
                    "weight": _association_weight(kind, record.get("conf")),
                    "recordId": record_id if isinstance(record_id, str) else None,
                    "entityId": entity_id if isinstance(entity_id, str) else None,
                    "kind": kind if isinstance(kind, str) else None,
                    "source": "text",
                })
    refs.extend(_frame_refs(page_dims_mm, frame_px))
    return refs


# ----------------------------------------------------------------- clustering --
def cluster_candidates(values: list[float]) -> list[list[int]]:
    """Cluster candidate values at 0.5 % agreement (sorted scan, deterministic).

    Candidates are ordered by (value, original position); each candidate joins
    the running cluster when it agrees with the cluster's current mean within
    :data:`AGREEMENT_TOLERANCE` (relative to the smaller of the two values),
    else it opens a new cluster.
    """
    order = sorted(range(len(values)), key=lambda i: (values[i], i))
    clusters: list[list[int]] = []
    current: list[int] = []
    for idx in order:
        if current:
            rep = _mean([values[j] for j in current])
            value = values[idx]
            if abs(value - rep) <= AGREEMENT_TOLERANCE * min(abs(value), abs(rep)):
                current.append(idx)
                continue
            clusters.append(current)
        current = [idx]
    if current:
        clusters.append(current)
    return clusters


def _mean(values: list[float]) -> float:
    return sum(values) / len(values)


def _cluster_entry(refs: list[dict], members: list[int]) -> dict:
    chosen = [refs[i] for i in members]
    raw_values = [r["pxPerMm"] for r in chosen]
    weight = sum(r["weight"] for r in chosen)
    if weight > 0:
        mean = sum(r["pxPerMm"] * r["weight"] for r in chosen) / weight
    else:
        mean = _mean(raw_values)
    mean = max(mean, 1e-12)
    residual_pct = round(max(abs(v - mean) / mean for v in raw_values) * 100.0, 4)
    return {
        "pxPerMm": round(mean, 6),
        "count": len(chosen),
        "weight": round(weight, 6),
        "residualPct": residual_pct,
        # sorted for order-independent (deterministic) rendering: the same
        # reference set yields the identical block regardless of input order
        "references": sorted(
            r["recordId"] or r["entityId"] or f"ref:{position}"
            for position, r in zip(members, chosen)
        ),
        "axis": chosen[0]["axis"],
    }


def decide_reference_pool(refs: list[dict]) -> dict:
    """Decision block for ONE pool of same-axis references (pure).

    States per brief: "confirmed" needs >= :data:`MIN_AGREEING_REFERENCES`
    agreeing references AND no rival cluster of >= :data:`MIN_AGREEING_REFERENCES`
    references; anything else resolves to "ambiguous" (a rival multi-reference
    cluster exists) or "unresolved" (no / too few references), with the
    candidate list (references + residual) kept for rendering.
    """
    if not refs:
        return {
            "state": "unresolved",
            "reason": (
                "no scale references: dimension records carry magnitude but no "
                "associated geometry and no drawn frame was given; image DPI alone "
                "is never used to infer physical scale"
            ),
            "candidates": [],
        }
    values = [r["pxPerMm"] for r in refs]
    scored = [_cluster_entry(refs, members) for members in cluster_candidates(values)]
    # modal cluster: highest total weight, tie-break count, then lower mean
    scored.sort(key=lambda entry: (-entry["weight"], -entry["count"], entry["pxPerMm"]))
    best = scored[0]
    rivals = [entry for entry in scored[1:] if entry["count"] >= MIN_AGREEING_REFERENCES]
    if best["count"] < MIN_AGREEING_REFERENCES:
        return {
            "state": "unresolved",
            "reason": "too few references: need at least 2 agreeing references for a confirmed scale",
            "candidates": scored,
        }
    if rivals:
        return {"state": "ambiguous", "candidates": scored}
    rejected = [entry for entry in scored[1:]]
    decision: dict[str, Any] = {
        "state": "confirmed",
        "pxPerMm": best["pxPerMm"],
        "agreementCount": best["count"],
        "residualPct": best["residualPct"],
        "references": best["references"],
        "candidates": scored,
    }
    if rejected:
        decision["rejected"] = rejected
    return decision


# ---------------------------------------------------------------- decision -----
def decide_scale(
    records: Any,
    page_dims_mm: Any = None,
    frame_px: Any = None,
) -> dict:
    """Full consensus decision block for one page's dimension records.

    Pure; deterministic bookkeeping (no randomness, fixed iteration order over
    the caller's records). See the module docstring for the channel design.
    """
    refs = gather_references(records, page_dims_mm=page_dims_mm, frame_px=frame_px)
    x_refs = [r for r in refs if r["axis"] == "x"]
    y_refs = [r for r in refs if r["axis"] == "y"]
    x_axis = decide_reference_pool(x_refs) if x_refs else None
    y_axis = decide_reference_pool(y_refs) if y_refs else None

    anisotropic = (
        x_axis is not None
        and y_axis is not None
        and x_axis["state"] == "confirmed"
        and y_axis["state"] == "confirmed"
        and abs(x_axis["pxPerMm"] - y_axis["pxPerMm"]) / y_axis["pxPerMm"] > ANISOTROPY_TOLERANCE
    )
    if anisotropic and x_axis is not None and y_axis is not None:
        candidates = []
        for axis_decision in (x_axis, y_axis):
            for entry in axis_decision["candidates"]:
                candidates.append(entry)
        candidates.sort(key=lambda entry: (-entry["weight"], -entry["count"], entry["pxPerMm"]))
        return {
            "state": "ambiguous",
            "reason": ANISOTROPIC_WARNING,
            "warnings": [ANISOTROPIC_WARNING],
            "candidates": candidates,
            "axes": {"x": x_axis, "y": y_axis},
        }

    return decide_reference_pool(refs)
