"""S5 primitive detection — line segments (lane B3).

Detection pipeline (analytic, evidence-first; SPEC section 5, stage S5):

1. Ink extraction from a binary/grey image (Otsu inverse threshold; an
   optional ``excluded_mask`` removes pixels already consumed elsewhere,
   e.g. by a region classifier).
2. Raw line hypotheses from ``cv2.HoughLinesP`` (probabilistic Hough, no
   cv2.ximgproc / LSD dependency) grouped per 8-connected ink component.
3. Dash-fragment recovery: small dot-sized ink components (dotted and
   dash-dot chains) are chained collinearly.
4. Collinear merge across fragments/components ONLY when
   ``angle diff <= angle_tolerance_deg`` AND perpendicular offset between
   the fitted centrelines <= ``collinear_tolerance_px`` AND axial gap
   <= ``gap_tolerance_px``. Overlapping-length parallel strokes separated
   by more than the collinear tolerance are NEVER merged (anti-rule), and
   merges never jump large category gaps.
5. Endpoint refinement from supporting ink pixels (projection band) and
   per-chain stroke-style classification from ink run-length analysis
   along the segment axis: solid / dashed / dash-dot / dot.

Input contract
--------------
``detect_lines(image, excluded_mask=None, **params)``
    ``image``: 2D ndarray, binary (0/1 / 0/255, bool) or grayscale (uint8),
    dark ink on light background. ``excluded_mask``: optional boolean mask
    of pixels already consumed by other consumers.

Output (plain dicts, one per reconstructed segment)
---------------------------------------------------
``type`` 'line'; ``p1``/``p2`` [x, y] (image pixels, float); ``length``
px; ``angleDeg`` in (-180, 180] (image coords, y down: atan2(dy, dx));
``styleClass`` one of 'solid'|'dashed'|'dash-dot'|'dot'|'unknown';
``evidenceCount`` number of raw detections merged; ``mergedFrom`` raw
detections as [x1, y1, x2, y2]; ``inkFraction`` ink coverage along the
axis span; ``evidencePoints`` sampled supporting pixels [[x, y], ...].
"""
from __future__ import annotations

import cv2
import numpy as np

__all__ = ["detect_lines", "DEFAULT_PARAMS", "STYLE_CLASSES", "ink_mask"]

DEFAULT_PARAMS = {
    "gap_tolerance": 15.0,            # px, max axial gap bridged when merging
    "collinear_tolerance": 1.6,       # px, max perpendicular offset across comps
    "angle_tolerance": 2.0,           # deg, max direction change when merging
    "within_comp_angle_tolerance": 3.0,
    "within_comp_perp_tolerance": 3.5,
    "style_band_tolerance": 1.4,      # px band half-width for refinement/style
    "dot_chain_gap": 10.0,
    "hough_min_line_length": 6,
    "hough_max_line_gap": 3,
    "hough_threshold": 12,
}

STYLE_CLASSES = ("solid", "dashed", "dash-dot", "dot", "unknown")


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #
def ink_mask(image, excluded_mask=None):
    """Boolean ink mask (True = dark stroke) from binary/grey ndarray."""
    a = np.asarray(image)
    if a.ndim == 3:
        a = a[..., 0] if a.shape[2] == 1 else a[..., :3].min(axis=2)
    if np.issubdtype(a.dtype, np.floating):
        a = a * 255.0 if float(a.max(initial=0.0)) <= 1.0 + 1e-9 else a
    a = np.clip(a, 0, 255).astype(np.uint8)
    if excluded_mask is not None:
        a = a.copy()
        a[np.asarray(excluded_mask, bool)] = 255  # consumed -> background
    _, bw = cv2.threshold(a, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    return bw > 0


def _unit_vector(v):
    n = float(np.hypot(v[0], v[1]))
    return (np.asarray(v, float) / n) if n > 1e-12 else np.array([1.0, 0.0])


def _canonical_dir(u):
    """Fix sign by dominant axis: horizontal-ish dirs point +x, vertical-ish
    point +y. This keeps truly-parallel (even reversed) fragments equal."""
    u = np.asarray(u, float)
    if abs(u[0]) >= abs(u[1]):
        if u[0] < 0:
            u = -u
    elif u[1] < 0:
        u = -u
    return u


def _canonical_dirs(us):
    """Row-wise :func:`_canonical_dir` (vectorized for pair clustering)."""
    us = np.asarray(us, float).copy()
    horiz = np.abs(us[:, 0]) >= np.abs(us[:, 1])
    flip = (horiz & (us[:, 0] < 0)) | ((~horiz) & (us[:, 1] < 0))
    us[flip] = -us[flip]
    return us


def _angles_deg(us):
    return np.degrees(np.arctan2(us[:, 1], us[:, 0]))


def _angle_diff_matrix(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Pairwise |angle diff| of two angle vectors (same formula as _angle_diff)."""
    d = np.abs((a[:, None] - b[None, :]) + 180.0) % 360.0 - 180.0
    return np.abs(d)


def _frag_geometry(frag_list):
    """Per-fragment (p1, p2, canonical unit dir, angle, normal) arrays."""
    eps = np.asarray(frag_list, float).reshape((-1, 2, 2))
    p1, p2 = eps[:, 0, :], eps[:, 1, :]
    d = p2 - p1
    lens = np.hypot(d[:, 0], d[:, 1])
    us = np.tile([1.0, 0.0], (len(eps), 1))
    ok = lens > 1e-12
    us[ok] = d[ok] / lens[ok, None]
    us = _canonical_dirs(us)
    return eps, p1, p2, us, _angles_deg(us)


def _pca_line(points):
    """PCA line fit. Returns (centroid, unit_dir, normal)."""
    pts = np.asarray(points, float)
    c = pts.mean(axis=0)
    q = pts - c
    cov = (q.T @ q) / max(len(pts), 1)
    w, vecs = np.linalg.eigh(cov)
    u = _canonical_dir(vecs[:, int(np.argmax(w))])
    n = np.array([-u[1], u[0]])
    return c, u, n


def _angle_diff(a, b):
    return abs((a - b + 180.0) % 360.0 - 180.0)


# --------------------------------------------------------------------------- #
# R1-perf: pair-prescreen grid + slab bbox fetch helpers
# --------------------------------------------------------------------------- #
_GRID_CELL = 48  # px per cell for the spatial pair prescreen


def _slab_bbox(centre, u, a0, a1, band, pad=1.0):
    """Image-space bounding box of the rotated slab
    ``{centre + u*t + n*s : a0 <= t <= a1, |s| <= band}`` grown by ``pad``.

    Every pixel whose axial projection lies in [a0, a1] and perpendicular
    distance to the line (centre, u) is <= band lies inside this box, so
    fetching only box pixels preserves the refine selection exactly.
    """
    uu = np.asarray(u, float)
    n = np.array([-uu[1], uu[0]])
    x = [centre[0] + uu[0] * t + n[0] * s
         for t in (a0, a1) for s in (band + pad, -(band + pad))]
    y = [centre[1] + uu[1] * t + n[1] * s
         for t in (a0, a1) for s in (band + pad, -(band + pad))]
    return float(min(x)) - pad, float(min(y)) - pad, float(max(x)) + pad, float(max(y)) + pad


def _cells_for_boxes(bx0, by0, bx1, by1, cell=_GRID_CELL, nxt=None):
    """Register integer bboxes in a coarse cell grid.

    Returns (item_idx, cell_ids) both sorted by cell_id (duplicates kept),
    plus the x-cell count used for the id encoding. ``nxt`` pins the id
    encoding so registration and query share one cell-id space.
    """
    bx0 = np.floor_divide(np.asarray(bx0, np.float64), cell).astype(np.int64)
    by0 = np.floor_divide(np.asarray(by0, np.float64), cell).astype(np.int64)
    bx1 = np.floor_divide(np.asarray(bx1, np.float64), cell).astype(np.int64)
    by1 = np.floor_divide(np.asarray(by1, np.float64), cell).astype(np.int64)
    dx = bx1 - bx0 + 1
    dy = by1 - by0 + 1
    ncell = dx * dy
    if nxt is None:
        nxt = int(bx1.max()) + 2
    if len(bx0) == 0 or int(ncell.sum()) == 0:
        return np.zeros(0, np.int64), np.zeros(0, np.int64), nxt
    item = np.repeat(np.arange(len(bx0), dtype=np.int64), ncell)
    prev = np.concatenate(([0], np.cumsum(ncell)[:-1])).astype(np.int64)
    lc = np.arange(int(ncell.sum()), dtype=np.int64) - np.repeat(prev, ncell)
    dxi = np.repeat(dx, ncell)
    lx = lc % dxi
    ly = lc // dxi
    cid = ((np.repeat(by0, ncell) + ly) * nxt + (np.repeat(bx0, ncell) + lx))
    order = np.argsort(cid, kind="stable")
    return item[order], cid[order], nxt


def _grid_pair_candidates(fx0, fy0, fx1, fy1, grow):
    """Unique (i, j) index pairs, i != j, whose item-j bbox intersects
    item-i's bbox grown by ``grow`` on every side.

    Exact superset filter: any fragment pair that can satisfy the
    collinearity predicate has one of j's endpoints inside i's slab-extended
    box, hence its bbox intersects the grown bbox. Prescreen only — the
    exact pair rule is applied afterwards by the caller.
    """
    n = int(len(fx0))
    if n == 0:
        return np.zeros(0, np.int64), np.zeros(0, np.int64)
    grow_i = int(np.ceil(grow)) + 1
    gx0, gy0 = np.asarray(fx0, np.float64) - grow_i, np.asarray(fy0, np.float64) - grow_i
    gx1, gy1 = np.asarray(fx1, np.float64) + grow_i, np.asarray(fy1, np.float64) + grow_i
    txq = np.floor_divide(gx1, _GRID_CELL).astype(np.int64)
    nxt = int(txq.max()) + 2
    reg_item, reg_cid, _ = _cells_for_boxes(fx0, fy0, fx1, fy1, nxt=nxt)
    q_item, q_cid, _ = _cells_for_boxes(gx0, gy0, gx1, gy1, nxt=nxt)
    if len(q_cid) == 0:
        return np.zeros(0, np.int64), np.zeros(0, np.int64)
    qlo = np.searchsorted(reg_cid, q_cid, "left")
    qhi = np.searchsorted(reg_cid, q_cid, "right")
    counts = qhi - qlo
    pairs_i, pairs_j = [], []
    # batch query entries so each expansion stays bounded
    csum = np.cumsum(counts)
    total = int(csum[-1]) if len(csum) else 0
    pos = 0
    while pos < len(counts) and total > 0:
        start = int(csum[pos - 1]) if pos else 0
        end = int(np.searchsorted(csum, start + 2_000_000, "right"))
        end = max(pos + 1, min(end, len(counts)))
        c = counts[pos:end]
        tot = int(c.sum())
        if tot:
            base = np.repeat(qlo[pos:end], c)
            offs = np.arange(tot, dtype=np.int64) - np.repeat(
                np.concatenate(([0], np.cumsum(c)[:-1])).astype(np.int64), c)
            jj = reg_item[base + offs]
            ii = np.repeat(q_item[pos:end], c)
            keep = ii != jj
            pairs_i.append(ii[keep])
            pairs_j.append(jj[keep])
        pos = end
    if not pairs_i:
        return np.zeros(0, np.int64), np.zeros(0, np.int64)
    pi = np.concatenate(pairs_i)
    pj = np.concatenate(pairs_j)
    keys = np.unique(pi.astype(np.int64) * n + pj.astype(np.int64))
    return keys // n, keys % n



class _UnionFind:
    def __init__(self, n):
        self.parent = list(range(n))

    def find(self, i):
        while self.parent[i] != i:
            self.parent[i] = self.parent[self.parent[i]]
            i = self.parent[i]
        return i

    def union(self, i, j):
        ri, rj = self.find(i), self.find(j)
        if ri != rj:
            self.parent[rj] = ri


# --------------------------------------------------------------------------- #
# raw hypotheses
# --------------------------------------------------------------------------- #
def _hough_segments(ink, params):
    u8 = ink.astype(np.uint8) * 255
    lines = cv2.HoughLinesP(
        u8, rho=1, theta=np.pi / 720,
        threshold=int(params["hough_threshold"]),
        minLineLength=int(params["hough_min_line_length"]),
        maxLineGap=int(params["hough_max_line_gap"]),
    )
    segs = []
    if lines is None:
        return segs
    for l in lines:
        v = np.asarray(l).reshape(-1)
        segs.append((int(v[0]), int(v[1]), int(v[2]), int(v[3])))
    return segs


def _assign_component_labels(labels, segs, samples=8):
    """Majority label of ink pixels sampled along each Hough segment."""
    out = []
    for (x1, y1, x2, y2) in segs:
        t = np.linspace(0.0, 1.0, max(2, samples))
        xs = np.clip((x1 + (x2 - x1) * t).astype(int), 0, labels.shape[1] - 1)
        ys = np.clip((y1 + (y2 - y1) * t).astype(int), 0, labels.shape[0] - 1)
        vals = labels[ys, xs]
        vals = vals[vals > 0]
        out.append(int(np.bincount(vals).argmax()) if len(vals) else 0)
    return out


def _dot_chains(small_comps, centroids, params):
    """Chain small dot-sized components into collinear chain hypotheses.

    Returns list of (segment (x1,y1,x2,y2), [comp_ids]).

    T4-F1 fix: the neighbour scans are vectorized over the remaining
    components (precomputed distance/direction matrices) — the greedy
    chain semantics are unchanged.
    """
    gap = float(params["dot_chain_gap"])
    centroids = np.asarray(centroids, float)
    m_all = len(centroids)
    if m_all == 0:
        return []
    # pairwise base data computed once: distances + unit direction matrix
    if m_all > 1:
        diff = centroids[None, :, :] - centroids[:, None, :]  # (m, m, 2) c0 -> c
        dist = np.hypot(diff[..., 0], diff[..., 1])
        with np.errstate(invalid="ignore", divide="ignore"):
            dirv = diff / dist[..., None]
        dirv_ok = ~((np.abs(dirv[..., 0]) < 0.7) & (np.abs(dirv[..., 1]) < 0.7))
        dirv_ok &= (dist > 1e-9) & (dist <= gap + 6.0)
    else:
        dist = np.zeros((1, 1))
        dirv_ok = np.zeros((1, 1), bool)

    remaining = list(small_comps)  # indices into comps
    chains = []
    while remaining:
        c0 = remaining.pop(0)
        chain = [c0]
        # establish a direction from the first partner
        cand = np.array([c for c in remaining], dtype=int)
        best = None
        if len(cand):
            ds = dist[c0, cand]
            ok = dirv_ok[c0, cand]
            if ok.any():
                ds_masked = np.where(ok, ds, np.inf)
                k = int(np.argmin(ds_masked))
                if np.isfinite(ds_masked[k]):
                    best = (int(cand[k]), float(ds_masked[k]))
        if best is None:
            # lone dot: keep it as a stub candidate so the style band can
            # still see its ink when the cluster line is extended (handled
            # later through the band scan); skip as its own segment.
            continue
        partner = best[0]
        remaining.remove(partner)
        chain.append(partner)
        while remaining:
            pts = np.array([centroids[c] for c in chain])
            cline, ul, _ = _pca_line(pts)
            proj = (pts - cline) @ ul
            lo, hi = proj.min() - 1.0, proj.max() + 1.0
            cand = np.array(remaining, dtype=int)
            pc = centroids[cand] - cline
            along = pc @ ul
            perp = np.abs(pc @ np.array([-ul[1], ul[0]]))
            gap_axis = np.maximum(lo - along, along - hi)
            ok = (perp <= 2.5) & (gap_axis <= gap) & (gap_axis >= -10.0)
            best = None
            if ok.any():
                g_masked = np.where(ok, gap_axis, np.inf)
                k = int(np.argmin(g_masked))
                if np.isfinite(g_masked[k]):
                    best = (int(cand[k]), float(g_masked[k]))
            if best is None:
                break
            remaining.remove(best[0])
            chain.append(best[0])
        # single-dot chains become stub candidates; they are usually absorbed
        # later into a collinear cluster (dash-dot dots), or dropped as noise.
        pts = np.array([centroids[c] for c in chain])
        cline, ul, _ = _pca_line(pts)
        proj = (pts - cline) @ ul
        half = 2.0  # extend by a dot radius
        pa = cline + ul * (proj.min() - half)
        pb = cline + ul * (proj.max() + half)
        seg = (int(pa[0]), int(pa[1]), int(pb[0]), int(pb[1]))
        chains.append((seg, chain))
    return chains


# --------------------------------------------------------------------------- #
# clustering + refinement
# --------------------------------------------------------------------------- #
def _cluster_within(frag_list, angle_tol, perp_tol, gap_tol):
    """Union-find clustering of raw fragments; pairs judged collinear when
    aligned (sign-normalised), gap small (overlap accepted), and
    perpendicular offset small.

    T4-F1 fix: the pair predicate is evaluated vectorized instead of a
    Python double loop. R1-perf fix: candidate pairs come from an exact
    spatial bbox prescreen (``_grid_pair_candidates``) instead of the full
    NxN mask — any pair that can pass the collinearity predicate must have
    one endpoint inside the other fragment's slab-extended box, so the
    prescreen loses no valid pair; predicates are then evaluated only on
    the surviving pairs, which is what made dense components take minutes.
    Union order-insensitivity keeps the partition identical.
    """
    n = len(frag_list)
    if n == 0:
        return []
    eps, p1, _p2, us, ang = _frag_geometry(frag_list)
    nx, ny = -us[:, 1], us[:, 0]
    proj = np.stack([np.einsum("ij,ij->i", eps[:, k, :] - p1, us) for k in (0, 1)], axis=1)
    li, hii = proj.min(axis=1), proj.max(axis=1)
    uf = _UnionFind(n)
    if n == 1:
        return [[0]]

    # exact bbox prescreen: j must reach i's slab+gap box
    e1x, e1y = eps[:, 0, 0], eps[:, 0, 1]
    e2x, e2y = eps[:, 1, 0], eps[:, 1, 1]
    ex_lo = np.minimum(e1x, e2x)
    ex_hi = np.maximum(e1x, e2x)
    ey_lo = np.minimum(e1y, e2y)
    ey_hi = np.maximum(e1y, e2y)
    grow = perp_tol + gap_tol + 1.0
    pi, pj = _grid_pair_candidates(ex_lo, ey_lo, ex_hi, ey_hi, grow)
    if len(pi) == 0:
        return [[i] for i in range(n)]

    # exact predicate on surviving pairs, in i's frame: per-endpoint rel
    # coordinates exactly as the original chunked NxN mask computed them
    p1x_i, p1y_i = p1[pi, 0], p1[pi, 1]
    nx_i, ny_i = nx[pi], ny[pi]
    ux_i, uy_i = us[pi, 0], us[pi, 1]
    relx1, rely1 = e1x[pj] - p1x_i, e1y[pj] - p1y_i
    relx2, rely2 = e2x[pj] - p1x_i, e2y[pj] - p1y_i
    perp = np.maximum(np.abs(relx1 * nx_i + rely1 * ny_i),
                      np.abs(relx2 * nx_i + rely2 * ny_i))
    proj_e = relx1 * ux_i + rely1 * uy_i
    proj2 = relx2 * ux_i + rely2 * uy_i
    pj_min = np.minimum(proj_e, proj2)
    pj_max = np.maximum(proj_e, proj2)
    gap = np.maximum(li[pi] - pj_max, pj_min - hii[pi])
    # canonical directions live in a contiguous halfcircle, so the pairwise
    # angle difference is the plain absolute difference there
    dang = np.abs(ang[pi] - ang[pj])
    mask = (pi < pj) & (dang <= angle_tol) & (perp <= perp_tol) & (gap <= gap_tol)
    for a, b in zip(pi[mask], pj[mask]):
        uf.union(int(a), int(b))
    groups = {}
    for i in range(n):
        groups.setdefault(uf.find(i), []).append(i)
    return list(groups.values())


def _refine_on_pixels(ink_pixels, anchor, u, band, window):
    """Refine line (PCA) and endpoints on supporting ink pixels.

    ink_pixels: Nx2 array; anchor/u: current line; band: max perp offset;
    window: (a_min, a_max) allowed axial range (None = unbounded).
    Returns (centre, u, a1, a2) or None if no support.
    """
    if len(ink_pixels) == 0:
        return None
    p = ink_pixels - anchor
    proj = p @ u
    nrm = np.array([-u[1], u[0]])
    perp = np.abs(p @ nrm)
    sel = perp <= band
    if window is not None:
        sel &= (proj >= window[0]) & (proj <= window[1])
    pts = ink_pixels[sel]
    if len(pts) < 2:
        return None
    c, uu, _ = _pca_line(pts)
    pp = pts - c
    a = pp @ uu
    return c, uu, float(a.min()), float(a.max())


def _band_pixels(ink, centre, u, band, window):
    """All ink pixels within a perpendicular band of the given line."""
    ys, xs = np.nonzero(ink)
    pts = np.stack([xs, ys], axis=1).astype(float)
    d = pts - centre
    perp = np.abs(d @ np.array([-u[1], u[0]]))
    proj = d @ u
    sel = (perp <= band) & (proj >= window[0]) & (proj <= window[1])
    return pts[sel]


def _classify_style(band_pixels, centre, u, span):
    """Stroke-style class from ink run-lengths along the segment axis."""
    if len(band_pixels) < 2 or span <= 1e-6:
        return "unknown"
    proj = (band_pixels - centre) @ u
    lo = int(np.floor(proj.min()))
    hi = int(np.ceil(proj.max()))
    if hi <= lo:
        return "unknown" if span > 4.0 else "solid"
    occ = np.zeros(hi - lo + 1, bool)
    occ[np.clip((proj - lo).astype(int), 0, hi - lo)] = True
    # runs of consecutive occupied bins and gaps between them
    runs, gaps, run = [], [], 0
    gap = 0
    for flag in occ:
        if flag:
            if gap:
                gaps.append(gap)
                gap = 0
            run += 1
        else:
            if run:
                runs.append(run)
                run = 0
            gap += 1
    if run:
        runs.append(run)
    if not runs:
        return "unknown"
    ink_frac = float(sum(runs)) / float(hi - lo + 1)
    if ink_frac >= 0.85:
        return "solid"
    interior = runs[1:-1] if len(runs) >= 3 else runs
    rmin = float(min(interior))
    rmax = float(max(interior))
    # NOTE: rendered "dots" are ~6px wide ink runs at 2-3px stroke weight,
    # while fine dashes render ~18px; thresholds are in rendered px.
    if rmax <= 8.0 and len(runs) >= 2:
        return "dot"
    if rmin >= 0.75 * rmax:
        return "dashed"
    if rmax >= 2.8 * max(rmin, 1.0):
        return "dash-dot"
    return "dashed"


# --------------------------------------------------------------------------- #
# main entry point
# --------------------------------------------------------------------------- #
def detect_lines(image, excluded_mask=None, **overrides):
    """Detect line segments; see module docstring for contract."""
    params = dict(DEFAULT_PARAMS)
    params.update(overrides)

    ink = ink_mask(image, excluded_mask=excluded_mask)
    if not ink.any():
        return []

    num, labels, stats, centroids = cv2.connectedComponentsWithStats(
        ink.astype(np.uint8), connectivity=8)

    # T4-F1 fix: per-label ink pixels are extracted ONCE (argsort grouping)
    # instead of one full-image `np.argwhere(labels == lab)` scan per
    # component/candidate — the latter dominated runtime (36s of 69s).
    # R1-perf: labels are ALSO pre-sorted by x and by y (two views, same
    # per-label ranges), so candidates fetch only the pixels inside a
    # bounding box via the axis with the smaller slice — per-call work is
    # proportional to the local ink, never to the whole component (a
    # page-wide slab on a dense text component otherwise degenerates into
    # a whole-component scan again).
    ys_all, xs_all = np.nonzero(labels)
    labs_all = labels[ys_all, xs_all]
    key_x = labs_all.astype(np.int64) * (labels.shape[1] + 1) + xs_all
    order = np.argsort(key_x)
    del key_x
    xs_by_lab, ys_by_lab = xs_all[order], ys_all[order]
    del order
    key_y = labs_all.astype(np.int64) * (labels.shape[0] + 1) + ys_all
    order = np.argsort(key_y)
    del key_y
    xs_by_laby, ys_by_laby = xs_all[order], ys_all[order]
    del order
    lab_counts = np.bincount(labs_all, minlength=num)
    del labs_all, xs_all, ys_all
    lab_starts = np.concatenate(([0], np.cumsum(lab_counts))).astype(int)

    def label_px(lab: int) -> np.ndarray:
        lo, hi = lab_starts[lab], lab_starts[lab + 1]
        return np.stack([xs_by_lab[lo:hi], ys_by_lab[lo:hi]], axis=1).astype(float)

    def comp_px_bbox(lab: int, x0: float, y0: float, x1: float, y1: float) -> np.ndarray:
        """The label's ink pixels inside the bbox [x0,x1]x[y0,y1].

        Uses whichever per-label, per-axis sorted view yields the smaller
        slice, so cost is bounded by the smaller axis span rather than the
        component size.
        """
        lo, hi = lab_starts[lab], lab_starts[lab + 1]
        # integer bounds: a float query border would promote the whole
        # per-label array to float64 inside searchsorted (dominant cost on
        # dense components). Floor/ceil keeps the fetch a superset of the
        # box, and the downstream perp/window filters stay exact — the
        # original implementation pooled full components anyway.
        ai0, bi0 = int(np.floor(x0)), int(np.ceil(x1))
        ai1, bi1 = int(np.floor(y0)), int(np.ceil(y1))
        # x-sorted route
        xs_s, ys_s = xs_by_lab[lo:hi], ys_by_lab[lo:hi]
        a = int(np.searchsorted(xs_s, ai0, "left"))
        b = int(np.searchsorted(xs_s, bi0, "right"))
        nxr = b - a
        # y-sorted route
        xs_t, ys_t = xs_by_laby[lo:hi], ys_by_laby[lo:hi]
        c = int(np.searchsorted(ys_t, ai1, "left"))
        d = int(np.searchsorted(ys_t, bi1, "right"))
        nyr = d - c
        if nyr < nxr:
            sy, sx = ys_t[c:d], xs_t[c:d]
            m = (sx >= ai0) & (sx <= bi0)
        else:
            sx, sy = xs_s[a:b], ys_s[a:b]
            m = (sy >= ai1) & (sy <= bi1)
        m_arg = np.nonzero(m)[0]
        if len(m_arg) == 0:
            return np.zeros((0, 2), float)
        return np.stack([sx[m_arg], sy[m_arg]], axis=1).astype(float)

    raw_segs = _hough_segments(ink, params)
    comp_of = _assign_component_labels(labels, raw_segs)

    # per-component fragment lists
    comp_frags = {}
    for seg, lab in zip(raw_segs, comp_of):
        if lab <= 0:
            continue
        comp_frags.setdefault(lab, []).append(seg)

    small_comps = []
    for lab in range(1, num):
        x, y, w, h, area = stats[lab]
        if w <= 10 and h <= 10 and area <= 60:
            small_comps.append(lab)

    # dash/dot axes pass per component for unlabeled fragments
    for seg, lab in zip(raw_segs, comp_of):
        if lab == 0:
            comp_frags.setdefault(1, []).append(seg)  # tolerate stray

    chains = _dot_chains(small_comps, centroids, params)

    # stage 1: within-component clusters -> component-level segments
    candidates = []  # dict(comp_ids, frags, line=(centre,u), a1,a2)
    for lab, frags in comp_frags.items():
        groups = _cluster_within(
            frags,
            params["within_comp_angle_tolerance"],
            params["within_comp_perp_tolerance"],
            max(8.0, params["gap_tolerance"] * 0.6),
        )
        for group in groups:
            gfrags = [frags[i] for i in group]
            pts = []
            for (x1, y1, x2, y2) in gfrags:
                pts.append([x1, y1])
                pts.append([x2, y2])
            pts = np.asarray(pts, float)
            # line direction/interval from the group's own fragments first
            fr_centre, fr_u, _ = _pca_line(pts)
            fr_anchor = fr_centre
            fr_proj = (pts - fr_anchor) @ fr_u
            window = (float(fr_proj.min() - 2.5), float(fr_proj.max() + 2.5))
            # R1-perf: refine evidence is fetched from the slab bbox of the
            # group's own window+band; every pixel that can pass the
            # refine perp/window filter provably lies inside this box, so
            # the refined result is pixel-identical to scanning the whole
            # component while the work scales with the local ink density.
            bx0, by0, bx1b, by1b = _slab_bbox(fr_anchor, fr_u, window[0], window[1], 3.5)
            comp_pix = comp_px_bbox(lab, bx0, by0, bx1b, by1b)
            ref = _refine_on_pixels(comp_pix, fr_anchor, fr_u, 3.5, window)
            if ref is None:
                ref = (fr_centre, fr_u,
                       float(window[0]) + 2.5, float(window[1]) - 2.5)
            centre, u, a1, a2 = ref
            if a2 - a1 < 1.0:
                continue
            candidates.append({
                "comp_ids": {lab},
                "frags": gfrags,
                "centre": centre, "u": u, "a1": a1, "a2": a2,
            })

    for (seg, comp_ids) in chains:
        x1, y1, x2, y2 = seg
        chain_pix = np.vstack([label_px(c) for c in comp_ids])
        anchor = np.array([x1, y1], float)
        d = _unit_vector(np.array([x2 - x1, y2 - y1], float))
        ref = _refine_on_pixels(chain_pix, anchor, d, 3.5, None)
        if ref is None:
            continue
        centre, u, a1, a2 = ref
        if a2 - a1 < 1.0:
            continue
        candidates.append({
            "comp_ids": set(comp_ids), "frags": [seg],
            "centre": centre, "u": u, "a1": a1, "a2": a2,
        })

    # stage 2: cross-component collinear merging (anti-rules enforced here)
    # T4-F1 fix: pair predicate evaluated as chunked NxN numpy masks (the
    # Python double loop never terminated on full pages); the surviving
    # pairs get the exact same-comp/different-comp rule applied.
    n = len(candidates)
    uf = _UnionFind(n)
    if n > 1:
        centres2 = np.array([c["centre"] for c in candidates], float)
        us2 = np.array([c["u"] for c in candidates], float)
        ang2 = _angles_deg(us2)
        a1s = np.array([c["a1"] for c in candidates], float)
        a2s = np.array([c["a2"] for c in candidates], float)
        nx2, ny2 = -us2[:, 1], us2[:, 0]
        half_j = 0.5 * (a2s - a1s)
        angle_tol = float(params["angle_tolerance"])
        perp_in = float(params["within_comp_perp_tolerance"])
        perp_cross = float(params["collinear_tolerance"])
        gap_tol = float(params["gap_tolerance"])
        col_idx = np.arange(n)[None, :]
        chunk = max(1, min(n, 2_000_000 // max(n, 1)))
        for lo in range(0, n, chunk):
            hi = min(n, lo + chunk)
            dang = _angle_diff_matrix(ang2[lo:hi], ang2)
            rel = centres2[None, :, :] - centres2[lo:hi, None, :]
            perp = np.abs(rel[..., 0] * nx2[lo:hi, None] + rel[..., 1] * ny2[lo:hi, None])
            along_c = rel[..., 0] * us2[lo:hi, 0:1] + rel[..., 1] * us2[lo:hi, 1:2]
            a_j0 = along_c - half_j[None, :]
            a_j1 = along_c + half_j[None, :]
            gap = np.maximum(a1s[lo:hi, None] - a_j1, a_j0 - a2s[lo:hi, None])
            row_idx = np.arange(lo, hi)[:, None]
            mask = (dang <= angle_tol) & (row_idx < col_idx) & (
                ((perp <= perp_cross) & (gap <= gap_tol))   # different comps
                | ((perp <= perp_in) & (gap <= 0.0))        # same comp (dedupe)
            )
            ii, jj = np.nonzero(mask)
            for i_local, b in zip(ii, jj):
                a = int(i_local + lo)
                b = int(b)
                same_comps = bool(candidates[a]["comp_ids"] & candidates[b]["comp_ids"])
                p, g = float(perp[i_local, b]), float(gap[i_local, b])
                if same_comps:
                    if g <= 0.0 and p <= perp_in:
                        uf.union(a, b)
                elif g <= gap_tol and p <= perp_cross:
                    uf.union(a, b)

    clusters = {}
    for i in range(n):
        clusters.setdefault(uf.find(i), []).append(i)

    out = []
    # small dot-sized comps (dot & dash-dot ink) may augment the style/endpoint
    # band of a cluster without being full segments themselves
    small_comp_ids = [lab for lab in range(1, num)
                      if stats[lab][2] <= 10 and stats[lab][3] <= 10
                      and stats[lab][4] <= 60]
    small_pix = (np.vstack([label_px(lab) for lab in small_comp_ids])
                 if small_comp_ids else np.zeros((0, 2)))
    for members in clusters.values():
        mems = [candidates[i] for i in members]
        comp_ids = set()
        frags = []
        for c in mems:
            comp_ids |= c["comp_ids"]
            frags.extend(c["frags"])
        # initial direction from the longest member, refined on member pixels
        best = max(mems, key=lambda c: c["a2"] - c["a1"])
        centre, u = best["centre"], best["u"]
        # member axial intervals mapped into the merged frame: this window is
        # what keeps junction/corridor pixels of OTHER lines in the same
        # connected component from stretching the refined endpoints
        merged_lo, merged_hi = np.inf, -np.inf
        for c in mems:
            for a in (c["a1"], c["a2"]):
                pt = c["centre"] + c["u"] * a
                av = float((pt - centre) @ u)
                merged_lo = min(merged_lo, av)
                merged_hi = max(merged_hi, av)
        # R1-perf: anchors are fetched from slab bboxes covering exactly the
        # regions any downstream perp/window filter can select from:
        #   fetch A - refine slab (window merged +/-2.5, band 3.5),
        #   fetch B - band-scan slab (a1/a2 +/− gap_tolerance, band 1.4)
        # in the direction refined by fetch A's result. Outputs stay
        # pixel-identical to pooling whole components while per-cluster
        # work scales with the local ink density.
        def _fetch(lab, cx_, ux_, w0_, w1_, bd_):
            bx0, by0, bx1b, by1b = _slab_bbox((cx_[0], cx_[1]), ux_, w0_, w1_, bd_)
            return comp_px_bbox(lab, bx0, by0, bx1b, by1b)

        anchors_a = [_fetch(lab, centre, u, merged_lo - 3.5, merged_hi + 3.5, 4.0)
                     for lab in sorted(comp_ids)]
        anchors_a = (anchors_a[0] if len(anchors_a) == 1
                     else np.vstack(anchors_a) if len(anchors_a) > 1
                     else np.zeros((0, 2)))
        ref = _refine_on_pixels(anchors_a, centre, u, 3.5,
                                (merged_lo - 2.5, merged_hi + 2.5))
        if ref is None:
            ref = (centre, u, merged_lo, merged_hi)
        centre, u, a1, a2 = ref
        anchors_b = [
            _fetch(lab, centre, u,
                   a1 - params["gap_tolerance"] - 3.0,
                   a2 + params["gap_tolerance"] + 3.0, 4.0)
            for lab in sorted(comp_ids)]
        pool = anchors_b[0] if len(anchors_b) == 1 else (
            np.vstack(anchors_b) if len(anchors_b) > 1 else np.zeros((0, 2)))
        if len(pool) == 0:
            pool = anchors_a
        elif len(anchors_a):
            pool = np.vstack([anchors_a, pool])
        if len(small_pix):
            pool = np.vstack([pool, small_pix])
        # band refinement: member pixels plus small dot comps lying on the
        # fitted line (orphan dash/dot ink joins the chain); the tight
        # perpendicular band keeps 2px-offset parallel strokes out.
        band = float(params["style_band_tolerance"])
        window = (a1 - params["gap_tolerance"], a2 + params["gap_tolerance"])
        d_pool = pool - centre
        perp_pool = np.abs(d_pool @ np.array([-u[1], u[0]]))
        proj_pool = d_pool @ u
        sel = ((perp_pool <= band) & (proj_pool >= window[0])
               & (proj_pool <= window[1]))
        band_pixels = pool[sel]
        if len(band_pixels) >= 2:
            ref2 = _refine_on_pixels(band_pixels, centre, u, 3.5, None)
            if ref2 is not None:
                centre, u, a1b, a2b = ref2
                ext = (a1 - params["gap_tolerance"], a2 + params["gap_tolerance"])
                inner = _refine_on_pixels(band_pixels, centre, u, 3.5, ext)
                if inner is not None:
                    _, _, i1, i2 = inner
                    a1, a2 = min(a1b, i1), max(a2b, i2)
                else:
                    a1, a2 = a1b, a2b
        span = float(a2 - a1)
        if span < 2.0:
            continue
        p1 = centre + u * a1
        p2 = centre + u * a2
        angle = float(np.degrees(np.arctan2(u[1], u[0])))
        style_src = band_pixels if len(band_pixels) >= 2 else anchors_a
        style = _classify_style(style_src, centre, u, span)
        # honest ink fraction from occupancy along the axis span
        occ_lo = int(np.floor(a1))
        occ_hi = int(np.ceil(a2))
        ink_frac = 0.0
        if occ_hi > occ_lo:
            occ = np.zeros(occ_hi - occ_lo + 1, bool)
            bproj = (style_src - centre) @ u
            idx = np.clip((bproj - occ_lo).astype(int), 0, occ_hi - occ_lo)
            occ[idx] = True
            ink_frac = float(occ.sum()) / float(occ_hi - occ_lo + 1)
        rng = np.random.RandomState(7)
        src = band_pixels if len(band_pixels) >= 80 else np.vstack([band_pixels, anchors_a])
        evidence = src if len(src) <= 80 else src[rng.choice(len(src), 80, replace=False)]
        out.append({
            "type": "line",
            "p1": [round(float(p1[0]), 2), round(float(p1[1]), 2)],
            "p2": [round(float(p2[0]), 2), round(float(p2[1]), 2)],
            "length": round(span, 2),
            "angleDeg": round(angle, 3),
            "styleClass": style,
            "evidenceCount": len(frags),
            "mergedFrom": [list(fr) for fr in frags],
            "inkFraction": round(ink_frac, 3),
            "evidencePoints": [[round(float(px), 2), round(float(py), 2)]
                               for px, py in evidence],
        })
    out.sort(key=lambda s: -s["length"])
    return out
