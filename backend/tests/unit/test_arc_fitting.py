"""S5 ground-truth tests: analytic arc fitting + endpoint tangency (lane B3).

Analytic reconstruction (circle fit + angular extent), never contour tracing.
"""
import cv2
import numpy as np
import pytest

from traceforge.processing import arc_fitting as af
from primitives_fixtures import circular_angle_diff, ink_points, white_canvas


def _arc_image(cx=400, cy=300, r=100, start=0, end=270, thickness=2):
    img = white_canvas()
    cv2.ellipse(img, (int(cx), int(cy)), (int(r), int(r)), 0, start, end, 0, thickness, cv2.LINE_8)
    return img


def test_270deg_arc_recovered_as_arc():
    img = _arc_image(400, 300, 100, 0, 270)
    arc = af.fit_arc(points=ink_points(img))
    assert arc['type'] == 'arc'
    assert arc['isFullCircle'] is False
    assert 265.0 <= arc['sweepDeg'] <= 275.0, arc
    boundary = {arc['startAngleDeg'] % 360.0, arc['endAngleDeg'] % 360.0}
    for ang in (0.0, 270.0):
        assert min(circular_angle_diff(b, ang) for b in boundary) <= 5.0, (boundary, ang)
    assert arc['sweepKind'] == 'longer'
    assert arc['direction'] == 'cw'
    assert abs(arc['cx'] - 400) <= 3.0 and abs(arc['cy'] - 300) <= 3.0
    assert abs(arc['r'] - 100) <= 0.02 * 100
    assert arc['residualRms'] <= 1.5
    assert arc['confidence'] > 0.55
    assert arc['coverageDeg'] == pytest.approx(arc['sweepDeg'])


def test_60deg_shorter_sweep_arc():
    img = _arc_image(400, 300, 90, 10, 70)
    arc = af.fit_arc(points=ink_points(img))
    assert 55.0 <= arc['sweepDeg'] <= 65.0, arc
    boundary = {arc['startAngleDeg'] % 360.0, arc['endAngleDeg'] % 360.0}
    for ang in (10.0, 70.0):
        assert min(circular_angle_diff(b, ang) for b in boundary) <= 5.0, (boundary, ang)
    assert arc['sweepKind'] == 'shorter'
    assert arc['isFullCircle'] is False


def test_full_circle_points_reported_as_full_circle():
    img = white_canvas()
    cv2.circle(img, (400, 300), 90, 0, 2, cv2.LINE_8)
    arc = af.fit_arc(points=ink_points(img))
    assert arc['isFullCircle'] is True
    assert arc['sweepDeg'] >= 350.0, arc


def test_fit_arc_image_and_region_mask_inputs():
    img = _arc_image(400, 300, 100, 0, 270)
    region = np.zeros(img.shape, bool)
    region[150:450, 250:550] = True
    via_points = af.fit_arc(points=ink_points(img))
    via_region = af.fit_arc(image=img, region_mask=region)
    assert abs(via_points['r'] - via_region['r']) < 0.5
    assert abs(via_points['sweepDeg'] - via_region['sweepDeg']) < 2.0


def test_endpoint_tangency_detection():
    img = _arc_image(400, 300, 90, 190, 350)
    pts = ink_points(img)
    c = np.array([400.0, 300.0])
    r = 90.0
    # exact tangent/normal directions at the two boundary angles
    tangents = {}
    for ang in (190.0, 350.0):
        rad = np.radians(ang)
        p = c + r * np.array([np.cos(rad), np.sin(rad)])
        tv = np.array([-np.sin(rad), np.cos(rad)])  # increasing-angle (cw) tangent
        tangents[ang] = (p, tv)
    p190, t190 = tangents[190.0]
    p350, t350 = tangents[350.0]
    a, b = af._unit_vector(t190)
    tangent_seg = {'p1': [p190[0], p190[1]], 'p2': [p190[0] + 40.0 * a, p190[1] + 40.0 * b]}
    nv = np.array([-t190[1], t190[0]])  # perpendicular (not tangent)
    a2, b2 = af._unit_vector(nv)
    offend_seg = {'p1': [p350[0], p350[1]], 'p2': [p350[0] + 40.0 * a2, p350[1] + 40.0 * b2]}
    arc = af.fit_arc(points=pts, neighbor_segments=[tangent_seg, offend_seg])
    tcs = arc['tangentCandidates']
    assert len(tcs) >= 2, tcs
    hit = [tc for tc in tcs if tc['isTangent']]
    assert len(hit) == 1, tcs
    assert hit[0]['angleDeltaDeg'] <= 8.0
    assert hit[0]['endpoint'] is not None
