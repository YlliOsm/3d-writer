"""TraceForge native document schema v1 — the project's source of truth (SPEC §6, ADR-003).

Notable points:
- Envelope: ``{schemaVersion: '1', document: Document}``.
- Drawing coordinates are **millimeters, origin bottom-left, +Y up** (see coords.py).
- Cross-links: entities keep their source evidence (page/region/pixel refs);
  constraints reference entities; dimensions may become driving constraints.
- Stable ids are validated for uniqueness across entities/constraints/dimensions.
- ``build_demo_document`` shows a full round-trippable example used by tests.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

SCHEMA_VERSION = "1"

# T3 fix: cap per-object history lists (SourcePage.processingHistory,
# Provenance.editedHistory) so stored documents cannot grow without bound;
# the newest entries are kept (the lists are append-ordered).
HISTORY_MAX_ENTRIES = 200

# NOTE on entity types: SPEC §2 lists point/line/polyline/arc/circle/ellipse/
# spline + text; annotation narrative text lives in Dimensions (typed) — see
# the lane handoff notes: raw 'text-file-in-inline-annotations' was resolved to
# a single 'text' entity type covering inline annotations.
EntityType = Literal["point", "line", "polyline", "arc", "circle", "ellipse", "spline", "text"]

ConstraintType = Literal[
    "coincident", "horizontal", "vertical", "parallel", "perpendicular",
    "tangent-line-arc", "tangent-arc-arc", "concentric", "equal-length",
    "equal-radius", "fixed-length", "radius", "diameter", "h-distance",
    "v-distance", "point-distance", "angle", "fixed-point",
]

SolverStatus = Literal["unconstrained", "fully-constrained", "inconsistent", "failed"]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


# ---------------------------------------------------------------- envelope --
class DocumentEnvelope(_Strict):
    """Top-level serialization unit (one project's geometry document)."""

    schemaVersion: Literal["1"] = SCHEMA_VERSION
    document: "Document"


# -------------------------------------------------------------- primitives --
class Position(_Strict):
    x: float
    y: float


class Dims(_Strict):
    w: float
    h: float


class Rect2(_Strict):
    x: float
    y: float
    width: float
    height: float


class SourceEvidence(_Strict):
    """Where an entity/dimension comes from (SPEC §2: observation vs interpretation)."""

    pageId: str
    regionId: str | None = None
    pixelRef: list[float] | None = None  # [x_px, y_px] in source raster coords


class Provenance(_Strict):
    """Provenance tracked end to end (SPEC §9: auto-inferred vs solver vs manually-edited)."""

    origin: Literal["detect", "user", "solver", "manual"] = "detect"
    edited: bool = False
    editedHistory: list[str] = Field(default_factory=list)  # free-form audit trail

    @field_validator("editedHistory")
    @classmethod
    def _cap_edited_history(cls, v: list[str]) -> list[str]:
        # T3 finding: unbounded audit trail grows the stored payload
        # monotonically. Cap at HISTORY_MAX_ENTRIES, keeping the newest.
        return v[-HISTORY_MAX_ENTRIES:]


# ---------------------------------------------------------------- layers ----
class Layer(_Strict):
    id: str
    name: str
    kind: str = "main"  # e.g. main/hidden/centerline/construction/hatch/annotation
    visible: bool = True
    exportable: bool = True
    locked: bool = False


# Layer defaults: every fresh document ships with these (LANE RT-BACK template
# kit: frame / title-block / annotation layers for template entities).
DEFAULT_LAYERS: list[Layer] = [
    Layer(id="l-main", name="Main geometry", kind="main"),
    Layer(id="l-construction", name="Construction", kind="construction"),
    Layer(id="l-frame", name="Frame", kind="annotation"),
    Layer(id="l-titleblock", name="Title block", kind="annotation"),
    Layer(id="l-annotation", name="Tables & annotations", kind="annotation"),
]


# ---------------------------------------------------------------- geometry --
class PointGeometry(_Strict):
    type: Literal["point"]
    x: float
    y: float


class LineGeometry(_Strict):
    type: Literal["line"]
    x1: float
    y1: float
    x2: float
    y2: float


class PolylineGeometry(_Strict):
    type: Literal["polyline"]
    points: list[list[float]] = Field(min_length=2)

    @field_validator("points")
    @classmethod
    def _pairs(cls, v: list[list[float]]) -> list[list[float]]:
        if not all(len(p) == 2 for p in v):
            raise ValueError("polyline points must be [x, y] pairs in drawing mm")
        return [ [float(p[0]), float(p[1])] for p in v ]


class ArcGeometry(_Strict):
    type: Literal["arc"]
    cx: float
    cy: float
    r: float = Field(gt=0)
    startAngleDeg: float
    endAngleDeg: float
    direction: Literal["cw", "ccw"]


class CircleGeometry(_Strict):
    type: Literal["circle"]
    cx: float
    cy: float
    r: float = Field(gt=0)


class EllipseGeometry(_Strict):
    type: Literal["ellipse"]
    cx: float
    cy: float
    rx: float = Field(gt=0)
    ry: float = Field(gt=0)
    rotationDeg: float = 0.0


class SplineGeometry(_Strict):
    type: Literal["spline"]
    points: list[list[float]] = Field(min_length=2)
    degree: int = Field(default=3, ge=1, le=3)
    closed: bool = False


class TextGeometry(_Strict):
    type: Literal["text"]
    x: float
    y: float
    text: str = ""
    heightMm: float = 3.5
    rotationDeg: float = 0.0


Geometry = Annotated[
    PointGeometry | LineGeometry | PolylineGeometry | ArcGeometry
    | CircleGeometry | EllipseGeometry | SplineGeometry | TextGeometry,
    Field(discriminator="type"),
]

# ---------------------------------------------------------------- entities --
class Stroke(_Strict):
    width: float = Field(default=0.7, gt=0)  # mm
    dash: Literal["solid", "dash", "dashdot", "dot"] = "solid"
    color: str | None = None


class Entity(_Strict):
    id: str = Field(min_length=1)
    type: EntityType
    geometry: Geometry
    layerId: str | None = None
    stroke: Stroke = Field(default_factory=Stroke)
    construction: bool = False
    locked: bool = False
    confidence: float = Field(default=0.0, ge=0, le=1)
    reviewStatus: Literal["pending", "approved", "rejected", "flagged"] = "pending"
    sourceEvidence: SourceEvidence | None = None
    provenance: Provenance = Field(default_factory=Provenance)
    constraints: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def _geometry_type_matches(self) -> "Entity":
        if self.type != self.geometry.type:
            raise ValueError(f"entity.type {self.type!r} != geometry.type {self.geometry.type!r}")
        return self


# --------------------------------------------------------------- constraints
class Constraint(_Strict):
    id: str = Field(min_length=1)
    type: ConstraintType
    entityIds: list[str] = Field(min_length=1)
    parameter: dict[str, float] | None = None  # target value(s), e.g. {"length": 60}
    status: Literal["driving", "reference"] = "driving"
    enabled: bool = True
    solverStatus: SolverStatus | None = None
    residual: float | None = Field(default=None, ge=0)


# --------------------------------------------------------------- dimensions
class Dimension(_Strict):
    id: str = Field(min_length=1)
    type: Literal["linear", "radius", "diameter", "angle", "tolerance"]
    rawOcrText: str | None = None
    parsedValue: float | None = None
    unit: str = "mm"
    position: Position  # drawing mm
    orientation: float | None = None  # degrees (text/leader orientation)
    associatedEntityIds: list[str] = Field(default_factory=list)
    confidence: float = Field(default=0.0, ge=0, le=1)
    verified: bool = False
    status: Literal["driving", "reference"] = "reference"
    sourceEvidence: SourceEvidence | None = None


# ------------------------------------------------------------- source pages
class Rectification(_Strict):
    """Homography matrix; convention: **rectified-px -> source-px** (ADR coords)."""

    matrix3x3: list[list[float]]
    method: str = "affine"
    quality: float | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _matrix_shape(self) -> "Rectification":
        if len(self.matrix3x3) != 3 or any(len(r) != 3 for r in self.matrix3x3):
            raise ValueError("matrix3x3 must be a 3x3 matrix of numbers")
        return self


class CalibrationReference(_Strict):
    """One verified scale reference (SPEC §7)."""

    endpointsApx: list[list[float]] = Field(min_length=2, max_length=2)
    endpointsBpx: list[list[float]] = Field(min_length=2, max_length=2)
    declaredValueMm: float = Field(gt=0)
    residualMm: float | None = Field(default=None, ge=0)
    status: Literal["pending", "verified", "rejected", "flagged"] = "pending"


class Calibration(_Strict):
    """Pixels <-> drawing mapping, uniform or anisotropic (SPEC §7)."""

    scaleUnits: str = "mm"
    basis: Literal["vector", "anisotropic"] = "vector"
    scaleMmPerPx: float | None = Field(default=None, gt=0)
    scaleX: float | None = Field(default=None, gt=0)
    scaleY: float | None = Field(default=None, gt=0)
    references: list[CalibrationReference] = Field(default_factory=list)
    residualsMm: list[float] = Field(default_factory=list)

    @model_validator(mode="after")
    def _scales(self) -> "Calibration":
        if self.basis == "anisotropic" and (self.scaleX is None) != (self.scaleY is None):
            raise ValueError("anisotropic calibration needs both scaleX and scaleY")
        return self


class ProcessingEvent(_Strict):
    """One applied processing stage (SPEC: pipeline stages with history)."""

    stage: str
    at: datetime | None = None
    params: dict[str, Any] = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list)


class SourcePage(_Strict):
    id: str
    ref: str  # store source_ref / raster file:// ref
    originalDims: Dims  # original scan dims (px or pt-level info)
    rasterDims: Dims  # processed raster dims (px)
    rasterDpi: float | None = Field(default=None, gt=0)
    crop: Rect2 | None = None
    rectification: Rectification | None = None
    calibration: Calibration | None = None
    preprocessingSettings: dict[str, Any] = Field(default_factory=dict)
    processingHistory: list[ProcessingEvent] = Field(default_factory=list)

    @field_validator("processingHistory")
    @classmethod
    def _cap_processing_history(cls, v: list[ProcessingEvent]) -> list[ProcessingEvent]:
        # T3 finding: one ProcessingEvent per applied stage grows without
        # bound over a long editing session. Cap at HISTORY_MAX_ENTRIES,
        # keeping the newest events (the list is append-ordered).
        return v[-HISTORY_MAX_ENTRIES:]


# --------------------------------------------------------- machine profiles
class Machine(_Strict):
    """Ported field-for-field from 3d-writer ``MachineConfig`` (src/types.ts)."""

    bedWidth: float = Field(gt=0)
    bedHeight: float = Field(gt=0)
    margin: float = Field(default=0, ge=0)
    safeZ: float = 0.0
    drawZ: float = 0.0
    travelRate: float = Field(default=3000, gt=0)
    drawRate: float = Field(default=1500, gt=0)
    origin: Literal["bottom-left", "top-left"] = "bottom-left"
    autoHome: bool = False
    penUpCommand: str = "M5"
    penDownCommand: str = "M3 S1000"
    safeMode: bool = True


class MachineProfile(_Strict):
    id: str = Field(min_length=1)
    name: str
    description: str = ""
    source: Literal["bundled", "custom", "document"] = "custom"
    trusted: bool = False
    machine: Machine


# ------------------------------------------------------------- project/D ----
class Revision(_Strict):
    version: int
    at: datetime
    summary: str = ""


class Project(_Strict):
    id: str = Field(min_length=1)  # stable string id; API uses this as its key
    title: str
    createdAt: datetime
    updatedAt: datetime
    defaultUnits: str = "mm"
    pageDims: list[Dims] = Field(default_factory=list)
    sourceRefs: list[str] = Field(default_factory=list)
    revisionHistory: list[Revision] = Field(default_factory=list)


class Document(_Strict):
    units: str = "mm"
    coordinateSystem: Literal["drawing"] = "drawing"
    sourcePageId: str | None = None
    project: Project
    pages: list[SourcePage] = Field(default_factory=list)
    layers: list[Layer] = Field(default_factory=list)
    entities: list[Entity] = Field(default_factory=list)
    constraints: list[Constraint] = Field(default_factory=list)
    dimensions: list[Dimension] = Field(default_factory=list)
    machineProfiles: list[MachineProfile] = Field(default_factory=list)

    @model_validator(mode="after")
    def _stable_ids_unique(self) -> "Document":
        for field in ("entities", "constraints", "dimensions", "pages", "layers"):
            ids: list[str] = [getattr(item, "id") for item in getattr(self, field)]
            # T2-F6 fix: set-based duplicate detection (was `ids.count(i)`
            # per id — O(n²), a CPU-DoS vector on PUT /document).
            seen: set[str] = set()
            dups: set[str] = set()
            for i in ids:
                if i in seen:
                    dups.add(i)
                seen.add(i)
            if dups:
                raise ValueError(f"duplicate stable ids in {field}: {sorted(dups)}")
        return self


DocumentEnvelope.model_rebuild()


class UnsupportedSchemaVersion(ValueError):
    """Raised by :func:`migrate_document` when an unknown schemaVersion arrives."""


def migrate_document(payload: dict) -> dict:
    """Forward-migration hook (stub).

    v1 is the only valid version today. When schema v2 lands, add a chain of
    ``if v == 'x': upgrade()`` steps here so older documents keep loading.
    """
    version = payload.get("schemaVersion")
    if version == SCHEMA_VERSION:
        return payload
    raise UnsupportedSchemaVersion(f"document schemaVersion {version!r} not supported (expected {SCHEMA_VERSION!r})")


# ------------------------------------------------------------ demo builder --
def _now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def bundled_grbl_profile() -> MachineProfile:
    """The bundled GRBL pen-plotter default profile (schema defaults).

    Used as the fallback machine profile when a gcode export job names no
    ``machineProfileId`` and the document carries no machine profiles, and as
    the demo document's profile. Safe-mode is on and the macros are the GRBL
    pen-up/down vocabulary (allowlist-sanctioned).
    """
    return MachineProfile(
        id="grbl-a3",
        name="GRBL pen plotter (A3)",
        description="Generic GRBL pen/plotter, bundled default",
        source="bundled",
        trusted=True,
        machine=Machine(bedWidth=420, bedHeight=297, margin=5, safeZ=10, drawZ=1, travelRate=3000, drawRate=1500),
    )


def build_demo_document(
    project_id: str = "demo-doc",
    title: str = "Demo document",
    now: datetime | None = None,
) -> DocumentEnvelope:
    """Build a fully-valid demo document exercising schema v1 (SPEC §6).

    Includes a source page with rectification + calibration, example layers,
    one entity per primary geometry type (line, polyline, circle, arc, point),
    a constraint, a typed dimension, and a bundled GRBL machine profile.
    """
    ts = _now() if now is None else now

    project = Project(
        id=project_id,
        title=title,
        createdAt=ts,
        updatedAt=ts,
        pageDims=[Dims(w=595.3, h=841.7)],
        sourceRefs=["raster:demo/page-1.png"],
    )
    page = SourcePage(
        id="page-1",
        ref="raster:demo/page-1.png",
        originalDims=Dims(w=595.3, h=841.7),
        rasterDims=Dims(w=1240, h=1754),
        rasterDpi=150.0,
        rectification=Rectification(matrix3x3=[[1, 0, 0], [0, 1, 0], [0, 0, 1]], method="affine", quality=0.98),
        calibration=Calibration(
            scaleUnits="mm",
            basis="anisotropic",
            scaleX=0.15,
            scaleY=0.15,
            references=[
                CalibrationReference(
                    endpointsApx=[[120.0, 1400.0], [360.0, 300.0]],
                    endpointsBpx=[[120.0, 1400.0], [360.0, 300.0]],
                    declaredValueMm=60.0,
                    residualMm=0.05,
                    status="verified",
                )
            ],
            residualsMm=[0.05],
        ),
    )
    evidence = SourceEvidence(pageId="page-1", pixelRef=[124, 556])
    entities = [
        Entity(id="e-line-1", type="line", geometry=LineGeometry(type="line", x1=10, y1=10, x2=100, y2=10),
               layerId="l-main", confidence=0.93, sourceEvidence=evidence, provenance=Provenance(origin="detect")),
        Entity(id="e-circle-1", type="circle", geometry=CircleGeometry(type="circle", cx=60, cy=140, r=25),
               layerId="l-main", confidence=0.9),
        Entity(id="e-arc-1", type="arc",
               geometry=ArcGeometry(type="arc", cx=120, cy=60, r=11, startAngleDeg=0, endAngleDeg=90, direction="ccw"),
               layerId="l-main", confidence=0.85),
        Entity(id="e-poly-1", type="polyline",
               geometry=PolylineGeometry(type="polyline", points=[[10, 130], [10, 60], [60, 60]]),
               layerId="l-main", confidence=0.88),
        Entity(id="e-point-1", type="point", geometry=PointGeometry(type="point", x=120, y=60),
               layerId="l-construction", construction=True),
    ]
    layers = [
        Layer(id="l-main", name="Main geometry", kind="main"),
        Layer(id="l-construction", name="Construction", kind="construction", visible=False, exportable=False),
    ]
    constraints = [
        Constraint(id="c-conc-1", type="concentric", entityIds=["e-circle-1", "e-arc-1"], status="driving"),
    ]
    dimensions = [
        Dimension(
            id="dim-1",
            type="linear",
            rawOcrText="150",
            parsedValue=150.0,
            unit="mm",
            position=Position(x=60, y=170),
            orientation=0.0,
            associatedEntityIds=["e-line-1"],
            confidence=0.97,
            verified=True,
            status="driving",
        ),
        Dimension(
            id="dim-2",
            type="radius",
            rawOcrText="R11",
            parsedValue=11.0,
            unit="mm",
            position=Position(x=136, y=66),
            orientation=-45.0,
            associatedEntityIds=["e-arc-1"],
            confidence=0.9,
            verified=False,
        ),
    ]
    profile = bundled_grbl_profile()
    doc = Document(
        units="mm",
        coordinateSystem="drawing",
        sourcePageId="page-1",
        project=project,
        pages=[page],
        layers=layers,
        entities=entities,
        constraints=constraints,
        dimensions=dimensions,
        machineProfiles=[profile],
    )
    return DocumentEnvelope(schemaVersion=SCHEMA_VERSION, document=doc)
