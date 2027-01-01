"""Programmatic synthetic drawing fixtures for B2 unit tests (numpy/cv2)."""
import numpy as np
import cv2


def white_page_on_dark(width=640, height=480, margin=60) -> np.ndarray:
    """Photographed-page look: white sheet with content, dark support."""
    img = np.full((height, width), 40, dtype=np.uint8)
    img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    img[margin:height - margin, margin:width - margin] = (245, 245, 245)
    return img


def draw_grid(img: np.ndarray, start, end, step, color=(0, 0, 0), thickness=2):
    x0, y0 = start
    x1, y1 = end
    for x in range(x0, x1 + 1, step):
        cv2.line(img, (x, y0), (x, y1), color, thickness)
    for y in range(y0, y1 + 1, step):
        cv2.line(img, (x0, y), (x1, y), color, thickness)


def rotate_page(img: np.ndarray, deg_vis_ccw: float) -> np.ndarray:
    """Rotate the page visually CCW by deg (with y-down display)."""
    h, w = img.shape[:2]
    m = cv2.getRotationMatrix2D((w / 2, h / 2), deg_vis_ccw, 1.0)
    return cv2.warpAffine(img, m, (w, h), borderValue=(40, 40, 40))


def perspective_displace(img: np.ndarray, quad: np.ndarray) -> np.ndarray:
    """Warp the full image so its corners land on `quad` (4x2 TL,TR,BR,BL)."""
    h, w = img.shape[:2]
    src = np.array([[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]], dtype=np.float32)
    m = cv2.getPerspectiveTransform(src, quad.astype(np.float32))
    out_w = int(np.ceil(quad[:, 0].max())) + 2
    out_h = int(np.ceil(quad[:, 1].max())) + 2
    return cv2.warpPerspective(img, m, (out_w, out_h), borderValue=(60, 60, 60))


def a4_grid_page() -> np.ndarray:
    """A4-aspect synthetic page with a reference grid + text-free content."""
    w, h = 800, 1131  # A4 ratio
    img = np.full((h, w), 255, dtype=np.uint8)
    draw_grid(img, (50, 50), (w - 51, h - 51), 100, color=(0, 0, 0), thickness=2)
    img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    return img
