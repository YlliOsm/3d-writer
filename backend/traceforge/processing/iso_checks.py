"""ISO 128/129 layer-semantic checks (LANE R5-ISO, RESTRATEGY R5).

Stateless, READ-ONLY validation of committed document entities against the
ISO 128/129 drafting conventions the project encodes:

- every entity references a layer that exists (entity -> layerId link);
- entities on a ``centerline``-kind layer carry the dash-dot center style;
- entities on a ``hidden``-kind layer carry the dashed hidden style;
- per-layer stroke style/color consistency for geometry-classified entities
  (line / circle / arc / polyline), per the layer documentation.

Output: a structured findings list ``[{"code", "severity", "message", ...}]``
with severity in ``info | warn | error`` plus per-severity counters. No
auto-mutation: documents are never touched, findings are report-only.
"""

from __future__ import annotations

from typing import Any, Iterable

__all__ = ["run_iso_checks", "SEVERITIES", "GEOMETRY_ENTITY_TYPES"]

SEVERITIES = ("info", "warn", "error")

GEOMETRY_ENTITY_TYPES = frozenset({"line", "circle", "arc", "polyline"})

CENTER_DASHES = frozenset({"dashdot"})
HIDDEN_DASHES = frozenset({"dash"})


def _document_root(data: Any) -> dict:
    """Accept a full envelope ({"schemaVersion", "document"}) or the inner
    document dict with entities/layers."""
    if isinstance(data, dict) and isinstance(data.get("document"), dict):
        return data["document"]
    if hasattr(data, "document") and getattr(data, "document") is not None:
        root = getattr(data, "document")
        return root if isinstance(root, dict) else {
            k: getattr(root, k, []) for k in ("entities", "layers")
        }
    return data if isinstance(data, dict) else {}


def _as_layer(layer: Any) -> dict:
    if isinstance(layer, dict):
        return layer
    return {
        "id": getattr(layer, "id", None),
        "kind": getattr(layer, "kind", "main"),
    }


def _as_entity(ent: Any) -> dict:
    if isinstance(ent, dict):
        return ent
    return {
        "id": getattr(ent, "id", None),
        "type": getattr(ent, "type", None),
        "layerId": getattr(ent, "layerId", None),
        "stroke": getattr(ent, "stroke", None),
    }


def _stroke_of(ent: dict) -> dict:
    stroke = ent.get("stroke")
    if stroke is None and not isinstance(ent, dict):
        stroke = getattr(ent, "stroke", None)
    if isinstance(stroke, dict):
        return stroke
    if stroke is not None and hasattr(stroke, "dash"):
        return {"dash": getattr(stroke, "dash", "solid"),
                "color": getattr(stroke, "color", None)}
    return {"dash": "solid", "color": None}


def run_iso_checks(document: dict) -> dict[str, Any]:
    """Validate a committed document (envelope or inner dict) structurally.

    Returns ``{"findings": [...], "counters": {"info": n, "warn": n,
    "error": n}}``. Read-only: the input is never modified.

    Finding shape: ``{"code", "severity", "message"}`` plus ``entityId`` /
    ``layerId`` when the finding targets one entity / layer.
    """
    root = _document_root(document)
    layers = [_as_layer(l) for l in root.get("layers", []) or []]
    entities = [_as_entity(e) for e in root.get("entities", []) or []]
    layer_by_id = {str(l.get("id")): l for l in layers if l.get("id") is not None}

    findings: list[dict[str, Any]] = []
    style_by_layer: dict[str, set[tuple]] = {}
    style_flagged: set[str] = set()   # entity ids with kind-dictated style warns

    for ent in entities:
        eid = str(ent.get("id"))
        layer_id = ent.get("layerId")
        stroke = _stroke_of(ent)
        dash = str(stroke.get("dash") or "solid")
        color = stroke.get("color")

        if layer_id is None:
            findings.append({
                "code": "missing-layer-id", "severity": "warn",
                "entityId": eid,
                "message": f"entity {eid!r} has no layerId (ISO 128/129: every entity belongs to a layer)",
            })
            continue
        layer = layer_by_id.get(str(layer_id))
        if layer is None:
            findings.append({
                "code": "unknown-layer-id", "severity": "error",
                "entityId": eid, "layerId": layer_id,
                "message": f"entity {eid!r} references unknown layer {layer_id!r}",
            })
            continue

        kind = str(layer.get("kind") or "main")
        if kind == "centerline" and dash not in CENTER_DASHES:
            findings.append({
                "code": "centerline-style", "severity": "warn",
                "entityId": eid, "layerId": layer_id,
                "message": (f"entity {eid!r} on center layer {layer_id!r} uses "
                            f"dash={dash!r}; ISO center style is 'dashdot'"),
            })
            style_flagged.add(eid)
        if kind == "hidden" and dash not in HIDDEN_DASHES:
            findings.append({
                "code": "hidden-style", "severity": "warn",
                "entityId": eid, "layerId": layer_id,
                "message": (f"entity {eid!r} on hidden layer {layer_id!r} uses "
                            f"dash={dash!r}; ISO hidden style is 'dash'"),
            })
            style_flagged.add(eid)
        # kind-dictated layers are settled by the two rules above; the
        # free-style consistency check runs on the remaining geometry layers
        if (str(ent.get("type")) in GEOMETRY_ENTITY_TYPES
                and kind not in ("centerline", "hidden") and eid not in style_flagged):
            style_by_layer.setdefault(str(layer_id), set()).add((dash, color))

    for layer_id, styles in sorted(style_by_layer.items()):
        if len(styles) > 1:
            pretty = ", ".join(sorted(f"dash={d!r},color={c!r}" for d, c in styles))
            findings.append({
                "code": "layer-style-inconsistency", "severity": "info",
                "layerId": layer_id,
                "message": (f"layer {layer_id!r} mixes stroke profiles across "
                            f"line/circle/arc entities ({pretty}); ISO line-width "
                            "per line-use convention expects a consistent profile"),
            })

    rank = {"info": 0, "warn": 1, "error": 2}
    findings.sort(key=lambda f: (rank.get(f["severity"], 9), f["code"],
                                 f.get("entityId") or "", f.get("layerId") or ""))
    counters = {s: 0 for s in SEVERITIES}
    for f in findings:
        counters[f["severity"]] += 1
    return {"findings": findings, "counters": counters}
