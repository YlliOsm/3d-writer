"""S5 primitive detection — analytic arc fitting (lane B3).

Given the chain/edge pixel coordinates of a suspected arc (a plain Nx2
ndarray, or an image plus optional region mask to extract them), fit the
supporting circle (Kasa algebraic fit + Gauss-Newton geometric
refinement) and derive the angular extent analytically — never by
tracing contours:

- ``startAngleDeg``/``endAngleDeg``: boundary angles; the arc runs from
  start to end sweeping in the INCREASING-angle direction (image coords,
  y down: increasing angle = visually clockwise), i.e. ``direction``
  'cw'. The complementary sweep is reported as ``alternativeSweepDeg``
  for arcs whose visual direction could be ccw (ambiguity noted).
- ``sweepDeg`` == ``coverageDeg``: angular support of the ink. If
  coverage >= ``full_circle_min_coverage`` the result is a full circle
  (``isFullCircle`` True) — an arc is never promoted to a full circle
  without coverage justification.
- ``sweepKind`` 'shorter' (coverage <= 180 deg) or 'longer'.
- Tangency candidates at both endpoints: anchor segments (from line
  detection, dicts with p1/p2) whose endpoint is within
  ``tangent_endpoint_tolerance`` of the arc endpoint are tested against
  the analytic tangent direction (perpendicular to the radius);
  ``angleDeltaDeg`` within ``tangent_angle_tolerance`` marks tangency.

Input contract
--------------
``fit_arc(points=SUSPECT_PTS)`` or ``fit_arc(image=img,
region_mask=mask, ...)``; ``points``: Nx2 float ndarray of edge/chain
pixels (x, y). ``neighbor_segments``: list of segment dicts {p1, p2}.

Output: plain dict ``ArcCandidate`` {type, cx, cy, r, startAngleDeg,
endAngleDeg, sweepDeg, coverageDeg, direction, sweepKind,
alternativeSweepDeg, directionNote, residualRms, confidence,
memberCount, isFullCircle, tangentCandidates, evidencePoints}.
"""
from __future__ import annotations

import numpy as np

__all__ = ["fit_arc", "DEFAULT_PARAMS", "_unit_vector", "ink_mask"]

DEFAULT_PARAMS = {
    "radius_min": 8.0,
    "radius_max": None,
    "inlier_tolerance": 2.5,
    "full_circle_min_coverage": 350.0,
    "ransac_iterations": 600,
    "tangent_endpoint_tolerance": 4.0,
    "tangent_angle_tolerance": 8.0,
    "seed": 31337,
}


def _unit_vector(v):
    n = float(np.hypot(v[0], v[1]))
    return (np.asarray(v, float) / n) if n > 1e-12 else np.array([1.0, 0.0])


def ink_mask(image, excluded_mask=None, region_mask=None):
    """Boolean ink mask (True = dark stroke); see circle_fitting docstring;
    region_mask (if given) restricts the analysis region."""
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
        # binary: dark pixels are ink (0/1 or 0/255)
        lo = int(vals.min())
        ink = (a == lo) if vals.size == 2 else np.zeros_like(a, bool)
    else:
        # simple midpoint threshold; callers may pass binary instead
        thr = (int(vals.min()) + int(vals.max())) // 2
        ink = a <= thr
    if region_mask is not None:
        ink = ink & np.asarray(region_mask, bool)
    return ink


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
    t = np.sort(np.mod(np.asarray(thetas_deg, float), 360.0))
    if len(t) < 2:
        return 0.0, None, None
    gaps = np.diff(np.concatenate([t, [t[0] + 360.0]]))
    gi = int(np.argmax(gaps))
    start = float(t[(gi + 1) % len(t)])
    end = float(t[gi])
    return float(360.0 - gaps[gi]), start, end


def fit_arc(points=None, image=None, region_mask=None, neighbor_segments=None,
            **overrides):
    """Analytic arc fit; see module docstring for contract."""
    params = dict(DEFAULT_PARAMS)
    params.update(overrides)
    if points is None:
        if image is None:
            raise ValueError("fit_arc needs points= or image=")
        ys, xs = np.nonzero(ink_mask(image, region_mask=region_mask))
        pts_all = np.stack([xs, ys], axis=1).astype(float)
    else:
        pts_all = np.asarray(points, float).reshape(-1, 2)
    if len(pts_all) < 10:
        return None

    parser = np.random.default_rng(params["seed"])
    n = len(pts_all)
    r_max = float(params["radius_max"] or 1.5 * max(
        np.ptp(pts_all[:, 0]), np.ptp(pts_all[:, 1]), 50.0))
    r_min = float(params["radius_min"])
    tol = float(params["inlier_tolerance"])

    best = None
    for _ in range(int(params["ransac_iterations"])):
        i, j, k = parser.choice(n, 3, replace=False)
        P = pts_all[[i, j, k]]
        d01 = np.hypot(*(P[0] - P[1]))
        d12 = np.hypot(*(P[1] - P[2]))
        d20 = np.hypot(*(P[2] - P[0]))
        if min(d01, d12, d20) < 12.0 or max(d01, d12, d20) > 3.0 * r_max:
            continue
        fit = _kasa_circle(P)
        if fit is None:
            continue
        c, r = fit
        if not (r_min <= r <= r_max):
            continue
        dist = np.hypot(pts_all[:, 0] - c[0], pts_all[:, 1] - c[1])
        inl = np.abs(dist - r) <= tol
        cnt = int(inl.sum())
        if best is None or cnt > best[0]:
            best = (cnt, c, r, inl)
    if best is None:
        return None
    cnt, c, r, inl = best
    for _ in range(2):
        pts_in = pts_all[inl]
        f = _kasa_circle(pts_in)
        c2, r2 = f if f is not None else (c, r)
        c2, r2 = _gauss_newton_circle(c2, r2, pts_in)
        dist = np.hypot(pts_all[:, 0] - c2[0], pts_all[:, 1] - c2[1])
        inl = np.abs(dist - r2) <= tol
        if int(inl.sum()) < 10:
            break
        c, r = c2, r2
    pts_in = pts_all[inl]
    resid = np.abs(np.hypot(pts_in[:, 0] - c[0], pts_in[:, 1] - c[1]) - r)
    rms = float(np.sqrt(np.mean(resid ** 2))) if len(resid) else 99.0
    thetas = np.degrees(np.arctan2(pts_in[:, 1] - c[1], pts_in[:, 0] - c[0]))
    coverage, _gs, _ge = _angular_coverage(thetas)

    is_full = coverage >= float(params["full_circle_min_coverage"])

    def boundary_point(theta):
        rad = np.radians(theta)
        return c + r * np.array([np.cos(rad), np.sin(rad)])

    tangent_candidates = []
    if neighbor_segments and not is_full:
        # recompute exact pair boundary thetas via largest-gap
        thetas_sorted = np.sort(np.mod(np.asarray(thetas, float), 360.0))
        gaps = np.diff(np.concatenate([thetas_sorted, [thetas_sorted[0] + 360.0]]))
        gi = int(np.argmax(gaps))
        bound = [float(thetas_sorted[(gi + 1) % len(thetas_sorted)]), float(thetas_sorted[gi])]
        for theta in bound:
            rad = np.radians(theta)
            pb = boundary_point(theta)
            tv = np.array([-np.sin(rad), np.cos(rad)])  # increasing-angle tangent
            for seg in neighbor_segments:
                sp = [np.asarray(seg['p1'], float), np.asarray(seg['p2'], float)]
                near = [i2 for i2, q in enumerate(sp)
                        if np.hypot(*(q - pb)) <= float(params["tangent_endpoint_tolerance"])]
                if not near:
                    continue
                q0, q1 = sp[(near[0] + 1) % 2], sp[near[0]]
                uv = _unit_vector(q1 - q0)
                delta = float(np.degrees(np.arccos(np.clip(abs(np.dot(tv, uv)), -1.0, 1.0))))
                tangent_candidates.append({
                    "endpoint": [round(float(pb[0]), 2), round(float(pb[1]), 2)],
                    "boundaryAngleDeg": round(theta, 2),
                    "tangentAngleDeg": round(float(np.degrees(np.arctan2(tv[1], tv[0]))), 2),
                    "neighborAngleDeg": round(float(np.degrees(np.arctan2(uv[1], uv[0]))), 2),
                    "angleDeltaDeg": round(delta, 2),
                    "isTangent": delta <= float(params["tangent_angle_tolerance"]),
                })

    # confidence relative to expected ink length of this sweep
    expected = 0.5 * 2.0 * np.pi * r * (coverage / 360.0)
    conf = float(np.exp(-rms / 1.5) * min(1.0, cnt / max(expected, 15.0)))
    ev = pts_in if len(pts_in) <= 120 else pts_in[
        np.random.RandomState(5).choice(len(pts_in), 120, replace=False)]
    out = {
        "type": "arc",
        "cx": round(float(c[0]), 2), "cy": round(float(c[1]), 2),
        "r": round(float(r), 3),
        "startAngleDeg": None, "endAngleDeg": None,
        "sweepDeg": round(coverage, 1),
        "coverageDeg": round(coverage, 1),
        "alternativeSweepDeg": round(360.0 - coverage, 1),
        "direction": None if is_full else "cw",
        "directionNote": ("increasing angle in image coords (y down) is "
                          "visually clockwise; the complementary ccw sweep "
                          "is reported as alternativeSweepDeg"),
        "sweepKind": "longer" if coverage > 180.0 else "shorter",
        "residualRms": round(rms, 3),
        "confidence": round(conf, 3),
        "memberCount": int(cnt),
        "isFullCircle": bool(is_full),
        "tangentCandidates": tangent_candidates,
        "evidencePoints": [[round(float(p[0]), 2), round(float(p[1]), 2)]
                           for p in ev],
    }
    if is_full:
        out["startAngleDeg"], out["endAngleDeg"] = 0.0, round(coverage, 1)
    else:
        thetas_sorted = np.sort(np.mod(np.asarray(thetas, float), 360.0))
        gaps = np.diff(np.concatenate([thetas_sorted, [thetas_sorted[0] + 360.0]]))
        gi = int(np.argmax(gaps))
        out["startAngleDeg"] = round(float(thetas_sorted[(gi + 1) % len(thetas_sorted)]), 2)
        out["endAngleDeg"] = round(float(thetas_sorted[gi]), 2)
    return out
