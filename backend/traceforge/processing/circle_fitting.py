"""S5 primitive detection — RANSAC circle fitting (lane B3).

Robust circle recovery from ink evidence of a binary/grey image. Works on
ink pixel coordinates (not Canny edges) so that 2-3px stroke widths are
handled as symmetric annuli; algebraic Kasa fit + Taubin-flavoured
refinement, then a Gauss-Newton least-squares geometric refinement.
RANSAC multi-round: inliers of an accepted circle are removed from the
pool, which recovers concentric/nested circles; concentric groups are
reported per candidate (``concentricPeers``) with radii kept distinct.

Input contract
--------------
``detect_circles(image, excluded_mask=None, **params)``
    ``image``: 2D ndarray, binary (0/1 / 0/255, bool) or grayscale (uint8).
    ``excluded_mask``: optional boolean mask of ink already consumed
    (e.g. by line detection); those pixels are excluded.

Output (plain dicts, one per full-circle candidate)
---------------------------------------------------
``type`` 'circle'; ``cx``/``cy``/``r`` float px; ``confidence`` in (0, 1];
``residualRms`` px (geometric radial residual of members);
``coverageDeg`` angular coverage of supporting ink (0..360);
``memberCount`` inlier pixels; ``isFullCircle`` True for returned
candidates (only candidates with coverage >= coverage_min_for_full_circle
are returned — an arc is never promoted to a full circle without
coverage justification); ``evidencePoints`` sampled inlier pixels
[[x, y], ...]; ``concentricPeers`` radii of other accepted candidates
sharing this center.
"""
from __future__ import annotations

import numpy as np

__all__ = ["detect_circles", "DEFAULT_PARAMS"]

DEFAULT_PARAMS = {
    "radius_min": 12.0,
    "radius_max": None,          # default: 0.6 * max(image shape)
    "inlier_tolerance": 2.2,     # px radial tolerance for inliers
    "coverage_min_for_full_circle": 300.0,
    "ransac_iterations": 900,    # per round
    "rounds_max": 6,
    "center_cluster_tol": 4.0,
    "seed": 20261,
    # T4-F2 fix: mask-driven pooling. Hypotheses are generated per region
    # (spatial tiles with overlap) so a ring's ink dominates its local pool
    # instead of being diluted by the whole page; verification happens on a
    # single global pool with counts debiased by the sampling fraction, so
    # no fixed cap can zero the results on full pages.
    "pool_max_points": 20000,    # global verification pool cap
    "tile_size": 640.0,          # hypothesis tile edge (px); 0 -> single pool
    "tile_overlap": 0.25,
}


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
        a[np.asarray(excluded_mask, bool)] = 255
    vals = np.unique(a)
    if vals.size <= 2:
        # binary: dark pixels are ink (0/1 and 0/255 alike)
        lo = int(vals.min())
        return (a == lo) if vals.size == 2 else np.zeros_like(a, bool)
    # grayscale: Otsu inverse (dark ink)
    _, bw = (_threshold_otsu(a))
    return bw > 0


def _threshold_otsu(a):
    # minimal local dependency: avoid importing cv2 here (module works on
    # numpy alone); use a histogram-based Otsu.
    hist = np.bincount(a.ravel(), minlength=256).astype(np.float64)
    tot = hist.sum()
    levels = np.arange(256, dtype=np.float64)
    w0 = np.cumsum(hist)
    w1 = tot - w0
    m0 = np.cumsum(hist * levels)
    mtot = m0[-1]
    with np.errstate(invalid="ignore", divide="ignore"):
        mb0 = m0 / w0
        mb1 = (mtot - m0) / w1
        between = w0 * w1 * (mb0 - mb1) ** 2
    between[w0 == 0] = 0
    between[w1 == 0] = 0
    t = int(np.nanargmax(between))
    return t, a <= t


def _kasa_circle(pts):
    x, y = pts[:, 0], pts[:, 1]
    A = np.stack([x, y, np.ones_like(x)], axis=1)
    b = x * x + y * y
    sol, *_ = np.linalg.lstsq(A, b, rcond=None)
    cx, cy = sol[0] / 2.0, sol[1] / 2.0
    r2 = sol[2] + cx * cx + cy * cy
    if r2 <= 0:
        return None
    return np.array([cx, cy]), float(np.sqrt(r2))


def _gauss_newton_circle(centre, r, pts, iterations=6):
    c = np.asarray(centre, float).copy()
    r = float(r)
    for _ in range(iterations):
        d = pts - c
        dist = np.hypot(d[:, 0], d[:, 1])
        good = dist > 1e-9
        dg, dist_g = d[good], dist[good]
        J = np.stack([-dg[:, 0] / dist_g, -dg[:, 1] / dist_g,
                      -np.ones_like(dist_g)], axis=1)
        resid = dist_g - r
        JT = J.T
        delta, *_ = np.linalg.lstsq(JT @ J, -(JT @ resid), rcond=None)
        c[0] += delta[0]
        c[1] += delta[1]
        r += delta[2]
        if abs(delta[0]) + abs(delta[1]) < 1e-9 and abs(delta[2]) < 1e-9:
            break
    return c, r


def _angular_coverage(thetas_deg):
    """Return (coverage_deg, gap_start_theta, gap_end_theta).

    coverage = 360 - largest circular gap between consecutive thetas.
    """
    t = np.sort(np.mod(np.asarray(thetas_deg, float), 360.0))
    if len(t) < 2:
        return 0.0, None, None
    gaps = np.diff(np.concatenate([t, [t[0] + 360.0]]))
    gi = int(np.argmax(gaps))
    start = float(t[(gi + 1) % len(t)])
    end = float(t[gi])
    return float(360.0 - gaps[gi]), start, end


# --------------------------------------------------------------------------- #
# main entry point
# --------------------------------------------------------------------------- #
def _tile_origins(h: int, w: int, tile: float, overlap: float):
    """Origin grid for hypothesis tiles covering the image (with overlap)."""
    tile = int(min(tile, max(h, w)))
    step = max(1, int(tile * (1.0 - min(max(overlap, 0.0), 0.9))))
    ys = list(range(0, max(h - tile, 0) + 1, step))
    if ys[-1] != max(h - tile, 0):
        ys.append(max(h - tile, 0))
    xs = list(range(0, max(w - tile, 0) + 1, step))
    if xs[-1] != max(w - tile, 0):
        xs.append(max(w - tile, 0))
    return [(x, y, min(w, x + tile), min(h, y + tile)) for y in ys for x in xs]


def detect_circles(image, excluded_mask=None, **overrides):
    """Detect full circles; see module docstring for contract.

    T4-F2 fix: hypotheses are RANSAC-fit per region (overlapping spatial
    tiles of the ink mask — mask-driven per-region pooling) and verified on
    one global pool whose counts are debiased by the sampling fraction.
    The old single 8000-point stride pool starved full pages: a ring's
    inlier count was divided by the stride (~44 on page 1) and could never
    reach the 30%-of-circumference acceptance, so every full-page run
    returned 0 circles.
    """
    params = dict(DEFAULT_PARAMS)
    params.update(overrides)
    ink = ink_mask(image, excluded_mask=excluded_mask)
    ys, xs = np.nonzero(ink)
    if len(xs) < 20:
        return []
    all_pts = np.stack([xs, ys], axis=1).astype(float)

    h, w = ink.shape
    r_min = float(params["radius_min"])
    r_max = float(params["radius_max"] or 0.6 * max(h, w))
    tol = float(params["inlier_tolerance"])
    rng = np.random.default_rng(params["seed"])

    total = len(all_pts)
    cap = max(1000, int(params["pool_max_points"]))
    if total <= cap:
        pool = all_pts
    else:
        # seeded uniform random subsample (unbiased for counting, unlike the
        # old row-major stride which undersampled whole bands of the page)
        pool = all_pts[rng.choice(total, cap, replace=False)]

    tiles = _tile_origins(h, w, float(params["tile_size"]), float(params["tile_overlap"]))
    iters_tile = int(params["ransac_iterations"]) if len(tiles) <= 1 else max(
        150, int(params["ransac_iterations"]) // 3)

    accepted = []
    for _round in range(int(params["rounds_max"])):
        if len(pool) < 30:
            break
        cur_frac = len(pool) / total  # debias factor for inlier counts
        # per-tile RANSAC: pick each tile's best (c, r) by tile-local inliers
        best = None  # (verify_score, c, r, inl_on_pool)
        for (tx0, ty0, tx1, ty1) in tiles:
            in_tile = (
                (pool[:, 0] >= tx0) & (pool[:, 0] < tx1)
                & (pool[:, 1] >= ty0) & (pool[:, 1] < ty1)
            )
            tpts = pool[in_tile]
            if len(tpts) < 30:
                continue
            tn = len(tpts)
            tile_best = None
            for _ in range(iters_tile):
                i, j, k = rng.choice(tn, 3, replace=False)
                P = tpts[[i, j, k]]
                d01 = np.hypot(*(P[0] - P[1]))
                d12 = np.hypot(*(P[1] - P[2]))
                d20 = np.hypot(*(P[2] - P[0]))
                if min(d01, d12, d20) < 16.0 or max(d01, d12, d20) > 3.0 * r_max:
                    continue
                fit = _kasa_circle(P)
                if fit is None:
                    continue
                c, r = fit
                if not (r_min <= r <= r_max):
                    continue
                dist = np.hypot(tpts[:, 0] - c[0], tpts[:, 1] - c[1])
                inl = np.abs(dist - r) <= tol
                cnt = int(inl.sum())
                if tile_best is None or cnt > tile_best[0]:
                    tile_best = (cnt, c, r)
            if tile_best is None or tile_best[0] < 10:
                continue
            # verify this tile's hypothesis on the global pool (debiased)
            cnt, c, r = tile_best
            dist = np.hypot(pool[:, 0] - c[0], pool[:, 1] - c[1])
            inl = np.abs(dist - r) <= tol
            est = int(inl.sum()) / cur_frac
            if best is None or est > best[0]:
                best = (est, c, r, inl)
        if best is None:
            break
        est, c, r, inl = best
        expected_full = 2.0 * np.pi * r
        if est < int(params.get("min_inlier_count", 25)):
            break
        if est < 0.30 * expected_full:
            break
        # refine on inliers twice
        for _ in range(2):
            pts_in = pool[inl]
            fit = _kasa_circle(pts_in)
            if fit is None:
                c2, r2 = c, r
            else:
                c2, r2 = fit
            c2, r2 = _gauss_newton_circle(c2, r2, pts_in)
            dist = np.hypot(pool[:, 0] - c2[0], pool[:, 1] - c2[1])
            inl = np.abs(dist - r2) <= tol
            if int(inl.sum()) < 10:
                break
            c, r = c2, r2
        pts_in = pool[inl]
        resid = np.abs(np.hypot(pts_in[:, 0] - c[0], pts_in[:, 1] - c[1]) - r)
        rms = float(np.sqrt(np.mean(resid ** 2))) if len(resid) else 99.0
        thetas = np.degrees(np.arctan2(pts_in[:, 1] - c[1], pts_in[:, 0] - c[0]))
        coverage, _gs, _ge = _angular_coverage(thetas)
        est = len(pts_in) / cur_frac
        if coverage >= float(params["coverage_min_for_full_circle"]) and rms <= 3.0:
            # dedupe against already accepted candidates (dust rounds often
            # rediscover the same stroke)
            dupe = False
            for other in accepted:
                oc = np.array([other["cx"], other["cy"]])
                if (np.hypot(*(oc - c)) <= float(params["center_cluster_tol"])
                        and abs(other["r"] - r) <= max(3.0, 0.05 * other["r"])):
                    dupe = True
                    break
            if not dupe:
                expected = 0.45 * 2.0 * np.pi * r
                radii_in = np.hypot(pts_in[:, 0] - c[0], pts_in[:, 1] - c[1])
                halfw = 0.5 * (float(np.percentile(radii_in, 99)) -
                               float(np.percentile(radii_in, 1))) + 0.5
                conf = (float(np.exp(-rms / max(1.2, 2.0 * halfw)))
                        * min(1.0, est / max(expected, 20.0))
                        * min(1.0, coverage / 360.0))
                ev = pts_in if len(pts_in) <= 120 else pts_in[
                    np.random.RandomState(5).choice(len(pts_in), 120, replace=False)]
                cands_dict = {
                    "type": "circle",
                    "cx": round(float(c[0]), 2), "cy": round(float(c[1]), 2),
                    "r": round(float(r), 3),
                    "confidence": round(conf, 3),
                    "residualRms": round(rms, 3),
                    "coverageDeg": round(coverage, 1),
                    "memberCount": int(len(pts_in)),
                    "isFullCircle": True,
                    "evidencePoints": [[round(float(p[0]), 2), round(float(p[1]), 2)]
                                       for p in ev],
                    "concentricPeers": [],
                }
                accepted.append(cands_dict)
        pool = pool[~inl]
    accepted.sort(key=lambda d: (-d["r"], d["cx"], d["cy"]))
    for c in accepted:
        c["concentricPeers"] = []
    for i, c in enumerate(accepted):
        for j, o in enumerate(accepted):
            if i == j:
                continue
            dc = np.hypot(c["cx"] - o["cx"], c["cy"] - o["cy"])
            if dc <= float(params["center_cluster_tol"]):
                c["concentricPeers"].append(round(o["r"], 2))
    return accepted
