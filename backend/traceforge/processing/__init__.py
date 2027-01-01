"""TraceForge image-processing pipeline — stages S1–S4 (lane B2).

Pure processing code only: every function here takes/returns plain
``numpy`` arrays, strings, and small typed dataclasses with documented
fields.  Nothing in this package imports ``traceforge.app`` /
``traceforge.store`` / ``traceforge.schema`` — layers B1+ compose these
stages into the app/job machinery.

Modules
-------
ingestion         S1 : load PDF / PNG / JPEG / TIFF into a `SourceImage`.
page_detection    S2 : page-border quad, orientation (skew) estimate, deskew.
rectification     S2 : perspective rectification (rectified-px -> source-px
                       matrix, per ARCHITECTURE coordinate contract).
preprocessing     S3 : grayscale / illumination / denoise / binarize /
                       morphology chain with per-stage previews.
region_segmentation S4 : ink components -> TYPED region hypotheses
                       (main-geometry, dimension, text, centerline, ...).

Conventions shared by the whole package
---------------------------------------
* Color images are **BGR uint8** (OpenCV convention), grayscale uint8.
* "Ink" (drawing marks) is always the *dark* side of the image; binary
  masks use 255 = ink, 0 = paper.
* Errors are typed subclasses of :class:`SourceError` etc.; see each
  module's docstring.
* Every source↔output link is preserved by explicit matrices/points —
  no in-place mutation of caller-owned arrays (inputs are copied).
"""

__all__ = [
    "ingestion",
    "page_detection",
    "rectification",
    "preprocessing",
    "region_segmentation",
    "constraint_solver",
    "validation",
    "calibration",
]
