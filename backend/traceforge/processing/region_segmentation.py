"""S4 Region analysis — connect ink into TYPED candidate regions.

Input
-----
A BGR/gray scan or (fast path) a binary ink mask (255 = ink — see
``preprocessing.binarize``).  Connected components of the ink become
per-mark regions; small similar components are grouped (text rows,
parallel-hatch families).  Each ``Region`` carries:

=================  ==========================================================
``bbox``           (x, y, w, h) int px (tight over all merged components).
``area``           ink pixel count of the region.
``pixel_evidence`` source-evidence ink count kept for provenance.
``hypotheses``     list of (type, confidence) sorted desc, sum ≤ 1.
``top_type``       ``hypotheses[0].type``.
``centroid``       (cx, cy) float px.
``component_ids``  ids of the merged connected components (provenance).
=================  ==========================================================

Taxonomy (SPEC §5 S4 / §7 layers, exact names): main-geometry,
dimension, extension-line, leader-arrow, text, centerline, hidden-line,
hatching, border-titleblock, construction, unknown.

Heuristic signals (numpy/cv2 only): area, aspect, fill ratio, solidity
vs convex hull, stroke width (distance transform), **run-length style**
along the dominant axis (long dash + shorts ⇒ dash-dot/centerline;
uniform short dashes ⇒ hidden line; one long run ⇒ solid), end-wedge
share (arrowhead), mask-border contact (border/titleblock strips).

Design rule (SPEC S4/S5): **classify, never delete** — every mark above
``min_pixels`` survives, faint and broken marks included.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

import cv2

__all__ = [
    "REGION_TYPES",
    "Region",
    "RegionHypothesis",
    "segment_regions",
]

REGION_TYPES = (
    "main-geometry",
    "dimension",
    "extension-line",
    "leader-arrow",
    "text",
    "centerline",
    "hidden-line",
    "hatching",
    "border-titleblock",
    "construction",
    "unknown",
)


@dataclass
class RegionHypothesis:
    type: str
    confidence: float


@dataclass
class Region:
    bbox: tuple[int, int, int, int]
    area: int
    pixel_evidence: int
    hypotheses: list[RegionHypothesis] = field(default_factory=list)
    top_type: str = "unknown"
    centroid: tuple[float, float] = (0.0, 0.0)
    component_ids: tuple[int, ...] = ()

    @property
    def best_confidence(self) -> float:
        return self.hypotheses[0].confidence if self.hypotheses else 0.0


def _ink_mask(image: np.ndarray) -> np.ndarray:
    """Accept a prebuilt ink mask (uint8/bool) or binarize gray/BGR images."""
    img = np.asarray(image)
    if img.dtype == bool:
        return img.astype(np.uint8) * 255
    if img.ndim == 2 and img.dtype == np.uint8:
        if np.all(np.isin(np.unique(img), (0, 255))):
            return img
        gray = img
    else:
        gray = cv2.cvtColor(img.astype(np.uint8), cv2.COLOR_BGR2GRAY)
    return cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
                                 cv2.THRESH_BINARY_INV, 71, 12)


# ---------------------------------------------------------------- features


def _features(mask_shape: tuple[int, int], labels: np.ndarray,
              stats: np.ndarray, cid: int) -> dict | None:
    """Per-component geometry + style features documented in the module."""
    x, y, w, h = int(stats[cid, 0]), int(stats[cid, 1]), int(stats[cid, 2]), int(stats[cid, 3])
    area = int(stats[cid, cv2.CC_STAT_AREA])
    if area <= 0 or w <= 0 or h <= 0:
        return None
    sub = (labels[y:y + h, x:x + w] == cid).astype(np.uint8) * 255
    fill = area / float(w * h)
    pts = np.ascontiguousarray(cv2.findNonZero(sub))
    hull_area = max(cv2.contourArea(cv2.convexHull(pts)) if pts is not None else 0.0, 1.0)
    solidity = area / hull_area
    aspect = max(w, h) / max(min(w, h), 1)
    dt = cv2.distanceTransform(sub, cv2.DIST_L2, 3)
    stroke = 2.0 * float(dt[dt > 0].mean()) if (dt > 0).any() else 0.0

    long_is_x = w >= h
    prof = sub.any(axis=0) if long_is_x else sub.any(axis=1)
    runs = _run_stats(prof)
    return {
        "x": x, "y": y, "w": w, "h": h, "area": area,
        "cx": x + w / 2.0, "cy": y + h / 2.0,
        "fill": fill, "solidity": solidity, "aspect": aspect,
        "stroke": stroke, "runs": runs, "long_is_x": long_is_x,
        "diag": _is_diagonal(w, h),
        "touch": _touches_border(mask_shape, x, y, w, h),
    }


def _run_stats(prof: np.ndarray) -> dict:
    """Dash/gap run signature along one axis (see docstring: style evidence)."""
    runs: list[tuple[bool, int]] = []
    cur = bool(prof[0]); start = 0
    for i in range(1, len(prof)):
        b = bool(prof[i])
        if b != cur:
            runs.append((cur, i - start)); cur = b; start = i
    runs.append((cur, len(prof) - start))
    dashes = [l for on, l in runs if on and l > 0]
    gaps = [l for on, l in runs if not on and l > 0]
    return {
        "n_runs": len(runs), "n_dashes": len(dashes),
        "max_dash": max(dashes) if dashes else 0,
        "mean_dash": float(np.mean(dashes)) if dashes else 0.0,
        "mean_gap": float(np.mean(gaps)) if gaps else 0.0,
        "sum_len": int(np.sum(dashes)),
    }


def _is_diagonal(w: int, h: int) -> bool:
    """True for elongated marks that are neither axis-aligned nor dots.

    Requires enough extent on BOTH axes (≥7px) plus aspect ≥ 1.6 — this
    catches steep and shallow diagonal strokes but not 8×3 dots or 2px
    axis lines.
    """
    if min(w, h) <= 6 or max(w, h) / max(min(w, h), 1) < 1.6:
        return False
    slope = h / float(w)
    return 0.4 < slope < 6.0


def _touches_border(shape: tuple[int, int], x: int, y: int, w: int, h: int) -> int:
    """Number of frame edges the component bbox touches (2px tolerance)."""
    H, W = shape
    n = 0
    if x <= 2: n += 1
    if y <= 2: n += 1
    if x + w >= W - 2: n += 1
    if y + h >= H - 2: n += 1
    return n


# ----------------------------------------------------------------- scoring


def _score(f: dict, img_area: float) -> list[RegionHypothesis]:
    """Typed hypotheses for one component (proof rules in module docstring)."""
    long_ = max(f["w"], f["h"]); short = min(f["w"], f["h"])
    r = f["runs"]
    out: list[RegionHypothesis] = []
    elongated = f["aspect"] >= 2.5 and short <= 40

    # dashed / dash-dot line styles
    if elongated and r["n_dashes"] >= 3:
        if r["max_dash"] >= 2.5 * r["mean_dash"] and not f["diag"]:
            out.append(RegionHypothesis("centerline", 0.62))
        elif r["mean_gap"] >= 0.5 and r["max_dash"] < 2.5 * r["mean_dash"]:
            out.append(RegionHypothesis("hidden-line", 0.58))

    # solid thin long line
    if elongated and r["n_dashes"] <= 2 and r["max_dash"] >= 0.85 * long_:
        conf = 0.52 + (0.10 if f["stroke"] <= 4.0 else 0.0) + (0.08 if not f["diag"] else 0.0)
        out.append(RegionHypothesis("extension-line", min(conf, 0.80)))
        out.append(RegionHypothesis("main-geometry", 0.45))

    # leader-arrow: elongated thin mark with a chunky end wedge
    if elongated and 0 < f["stroke"] <= 6.0:
        wedge = f["area"] / float(max(long_, 1) * max(short, 1))
        if wedge >= 0.45:
            out.append(RegionHypothesis("leader-arrow", min(0.72, 0.40 + 0.4 * wedge)))
        else:
            out.append(RegionHypothesis("leader-arrow", 0.28))

    # blobs / large shapes
    if f["area"] >= 0.004 * img_area and f["aspect"] <= 5.0:
        conf = min(0.92, 0.45 + 0.25 * f["solidity"] + 0.15 * f["fill"])
        out.append(RegionHypothesis("main-geometry", conf))
    elif f["aspect"] <= 5.0 and f["area"] >= 25:
        out.append(RegionHypothesis("main-geometry", min(0.72, 0.35 + 0.25 * f["fill"])))

    # border / title block strips touch the frame and are long/aligned
    if f["touch"] >= 1 and (f["aspect"] >= 4.0 or f["area"] >= 0.05 * img_area):
        conf = min(0.85, 0.55 + 0.15 * f["touch"]) - (0.30 if f["diag"] else 0.0)
        if conf > 0.3:
            out.append(RegionHypothesis("border-titleblock", conf))

    # irregular faint small leftovers
    if f["fill"] < 0.30 and f["area"] < 0.004 * img_area and not out:
        out.append(RegionHypothesis("construction", 0.34))
    if not out:
        out.append(RegionHypothesis("unknown", 0.30))

    out.sort(key=lambda h: -h.confidence)
    total = sum(h.confidence for h in out)
    if total > 1.0:
        out = [RegionHypothesis(h.type, round(h.confidence / total, 4)) for h in out]
    return out


# -------------------------------------------------------- cross-region work


def _label_hatching(regions: list[Region], feats: dict[int, dict]) -> None:
    """In-place: a family of ≥4 parallel diagonal thin strokes → hatching."""
    diag = [r for r in regions
            if len(r.component_ids) == 1
            and r.top_type != "border-titleblock"
            and feats[r.component_ids[0]]["diag"]]
    if len(diag) < 4:
        return
    xs = np.array([r.centroid[0] for r in diag])
    ys = np.array([r.centroid[1] for r in diag])
    if np.ptp(xs) < 1e-6 and np.ptp(ys) < 1e-6:
        return
    a, b = np.polyfit(xs, ys, 1)
    resid = np.abs(b + a * xs - ys) / np.hypot(a, 1.0)
    # aligned cluster: enough marks close to a common line (draft hatch row)
    aligned = int(np.sum(resid < 3.0 * max(2.0, np.median(resid))))
    if aligned >= 4 or len(diag) >= 6:
        mark = {r.component_ids[0] for r in diag}
        for r in regions:
            if len(r.component_ids) == 1 and r.component_ids[0] in mark:
                r.top_type = "hatching"
                r.hypotheses = [RegionHypothesis("hatching", 0.72)] + list(r.hypotheses)
                total = sum(h.confidence for h in r.hypotheses)
                if total > 1.0:
                    r.hypotheses = [RegionHypothesis(h.type, round(h.confidence / total, 4))
                                    for h in r.hypotheses]


def _group_text_rows(regions: list[Region], gap: int) -> tuple[list[list[Region]], set[int]]:
    """Group small same-height blobs left→right into text row candidates."""
    groups: list[list[Region]] = []
    used: set[int] = set()
    blobs = [r for r in regions
             if len(r.component_ids) == 1
             and max(r.bbox[2], r.bbox[3]) <= 48
             and (r.top_type in ("unknown", "text", "construction")
                  or (r.top_type == "main-geometry" and r.area <= 400))]
    blobs.sort(key=lambda r: (r.bbox[1], r.bbox[0]))
    for seed in blobs:
        if seed.component_ids[0] in used:
            continue
        used.add(seed.component_ids[0])
        cluster = [seed]
        base_h = seed.bbox[3]
        frontier = True
        while frontier:
            frontier = False
            x_end = max(c.bbox[0] + c.bbox[2] for c in cluster)
            for other in blobs:
                if other.component_ids[0] in used:
                    continue
                near_row = abs(other.centroid[1] - seed.centroid[1]) <= 2.0 * max(base_h, 8)
                near_x = other.bbox[0] - x_end <= gap
                near_h = abs(other.bbox[3] - base_h) <= max(6, 0.7 * base_h)
                if near_row and near_x and near_h:
                    cluster.append(other)
                    used.add(other.component_ids[0])
                    frontier = True
                    break
                if len(cluster) >= 64:
                    break
        if len(cluster) >= 2:
            groups.append(cluster)
    return groups, used


def _renorm(region: Region) -> None:
    total = sum(h.confidence for h in region.hypotheses)
    if total > 1.0:
        region.hypotheses = [RegionHypothesis(h.type, round(h.confidence / total, 4))
                             for h in region.hypotheses]


def _merge_line_families(regions: list[Region], feats: dict[int, dict]) -> None:
    """In-place: chains of small collinear dashes → ONE dashed-line region.

    A drawn dashed/centerline is many tiny connected components; per-dash
    classification cannot see the dash/gap rhythm, so we chain axis-
    aligned thin dashes along a common row/column and classify the
    pattern from the merged dash lengths (long dash + dots ⇒ centerline;
    uniform short dashes ⇒ hidden line).  Solid single strokes are not
    affected (they stay one component).
    """
    thin = [r for r in regions
            if len(r.component_ids) == 1 and not feats[r.component_ids[0]]["diag"]]
    horiz, vert = [], []
    for r in thin:
        f = feats[r.component_ids[0]]
        long_, short = max(f["w"], f["h"]), min(f["w"], f["h"])
        if 8 <= long_ <= 90 and short <= 8:
            (horiz if f["long_is_x"] else vert).append(r)

    consumed: set[int] = set()
    merged: list[Region] = []
    for family_members, axis in ((horiz, "y"), (vert, "x")):
        if not family_members:
            continue
        # h-v families: chain along x (horiz) / y (vert); band on the cross axis
        chain_ax, cross_ax = (0, 1) if axis == "y" else (1, 0)
        members = sorted(family_members, key=lambda r: r.centroid[chain_ax])
        row_members: "list[list[Region]]" = []
        for r in members:
            placed = False
            for row in row_members:
                prev = row[-1]
                if abs(r.centroid[cross_ax] - prev.centroid[cross_ax]) <= 8.0:
                    if axis == "y":     # horizontal dashes, chain on x
                        gap = r.bbox[0] - (prev.bbox[0] + prev.bbox[2])
                    else:               # vertical dashes, chain on y
                        gap = r.bbox[1] - (prev.bbox[1] + prev.bbox[3])
                    if abs(gap) <= 60:
                        row.append(r)
                        placed = True
                        break
            if not placed:
                row_members.append([r])

        for row in row_members:
            if len(row) < 3:
                continue
            dashes = [r.bbox[2] if axis == "y" else r.bbox[3] for r in row]
            gaps = []
            for a, b in zip(row, row[1:]):
                if axis == "y":
                    gaps.append(b.bbox[0] - (a.bbox[0] + a.bbox[2]))
                else:
                    gaps.append(b.bbox[1] - (a.bbox[1] + a.bbox[3]))
            maxd, mind = max(dashes), min(dashes)
            if maxd >= 2.5 * mind:                 # long dash + (dash/dots)
                ctype, conf = "centerline", 0.68
            elif maxd <= 1.6 * mind and np.mean(gaps) >= 0.5:
                ctype, conf = "hidden-line", 0.62
            else:
                continue  # irregular chain — leave components alone
            bbs = [r.bbox for r in row]
            x = min(b[0] for b in bbs); y = min(b[1] for b in bbs)
            x1 = max(b[0] + b[2] for b in bbs); y1 = max(b[1] + b[3] for b in bbs)
            region = Region(
                bbox=(x, y, x1 - x, y1 - y),
                area=sum(r.area for r in row),
                pixel_evidence=sum(r.pixel_evidence for r in row),
                hypotheses=[RegionHypothesis(ctype, conf)],
                top_type=ctype,
                centroid=(float(np.mean([r.centroid[0] for r in row])),
                          float(np.mean([r.centroid[1] for r in row]))),
                component_ids=tuple(cid for r in row for cid in r.component_ids),
            )
            consumed.update(region.component_ids)
            merged.append(region)
    if consumed:
        regions[:] = [r for r in regions if r.component_ids[0] not in consumed]
        regions.extend(merged)
        regions.sort(key=lambda r: -r.area)



# ---------------------------------------------------------------- main pass


def segment_regions(image: np.ndarray, min_pixels: int = 4,
                    text_row_gap: int = 40) -> list[Region]:
    """Full S4 pass: ink mask → typed regions.  Nothing is discarded.

    ``min_pixels``: keep every component with ≥ that many ink pixels
    (parameterized; deliberately small to keep faint/broken marks —
    classify, never delete).  ``text_row_gap``: max horizontal gap for
    merging blobs into one text row.
    """
    if str(text_row_gap).strip() == "":
        text_row_gap = 40
    text_row_gap = int(text_row_gap)
    mask = _ink_mask(np.asarray(image))
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    img_area = float(mask.shape[0] * mask.shape[1])
    regions: list[Region] = []
    feats: dict[int, dict] = {}
    consumed_by_text: set[int] = set()

    for cid in range(1, n):
        f = _features(mask.shape, labels, stats, cid)
        if f is None or f["area"] < max(1, int(min_pixels)):
            continue
        feats[cid] = f
        hyps = _score(f, img_area)
        regions.append(Region(
            bbox=(f["x"], f["y"], f["w"], f["h"]),
            area=f["area"],
            pixel_evidence=f["area"],
            hypotheses=hyps,
            top_type=hyps[0].type,
            centroid=(f["cx"], f["cy"]),
            component_ids=(cid,),
        ))

    _merge_line_families(regions, feats)
    _label_hatching(regions, feats)

    groups, used_ids = _group_text_rows(regions, text_row_gap)
    merged: list[Region] = []
    if groups:
        for cluster in groups:
            bbs = [r.bbox for r in cluster]
            x = min(b[0] for b in bbs); y = min(b[1] for b in bbs)
            x1 = max(b[0] + b[2] for b in bbs); y1 = max(b[1] + b[3] for b in bbs)
            merged.append(Region(
                bbox=(x, y, x1 - x, y1 - y),
                area=sum(r.area for r in cluster),
                pixel_evidence=sum(r.pixel_evidence for r in cluster),
                hypotheses=[RegionHypothesis("text", min(0.90, 0.55 + 0.08 * len(cluster)))],
                top_type="text",
                centroid=(float(np.mean([r.centroid[0] for r in cluster])),
                          float(np.mean([r.centroid[1] for r in cluster]))),
                component_ids=tuple(cid for r in cluster for cid in r.component_ids),
            ))
            consumed_by_text.update(cluster[0].component_ids)

    final = [r for r in regions if r.component_ids[0] not in consumed_by_text]
    final.extend(merged)
    final.sort(key=lambda r: -r.area)
    return final
