/**
 * Pure geometry helpers for canvas coordinate conversion and hit-testing.
 */

export function imgToScreen([x, y], view) {
  return [x * view.s + view.x, y * view.s + view.y];
}

export function screenToImg(x, y, view, img) {
  const ix = (x - view.x) / view.s;
  const iy = (y - view.y) / view.s;
  if (!img) return [ix, iy];
  return [
    Math.max(0, Math.min(img.width, ix)),
    Math.max(0, Math.min(img.height, iy)),
  ];
}

export function rectFromCorners([ax, ay], [bx, by]) {
  const minX = Math.min(ax, bx);
  const maxX = Math.max(ax, bx);
  const minY = Math.min(ay, by);
  const maxY = Math.max(ay, by);
  return [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
  ];
}

export function isNearPoint(imgPt, screenPt, view, radius = 9) {
  const [sx, sy] = imgToScreen(imgPt, view);
  return Math.hypot(sx - screenPt[0], sy - screenPt[1]) < radius;
}

/**
 * Ray-casting point-in-polygon check in image coordinates.
 */
export function pointInPolygon([x, y], points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    const intersects = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/**
 * Unsigned polygon area via the shoelace formula (image coordinates).
 */
export function polygonArea(points) {
  let area = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    area += points[j][0] * points[i][1] - points[i][0] * points[j][1];
  }
  return Math.abs(area) * 0.5;
}

/**
 * Top-left anchor point for badge placement.
 */
export function polygonAnchor(points) {
  if (!points.length) return [0, 0];
  let best = points[0];
  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    if (p[1] < best[1] || (p[1] === best[1] && p[0] < best[0])) {
      best = p;
    }
  }
  return best;
}

/**
 * Normalize a 4-point polygon into clockwise order starting from top-left
 * (TL -> TR -> BR -> BL) as expected by PaddleOCR detection models.
 * Polygons with != 4 points are returned unchanged.
 */
export function orderQuadClockwise(points) {
  if (!Array.isArray(points) || points.length !== 4) {
    return points.map(([x, y]) => [x, y]);
  }

  let cx = 0;
  let cy = 0;
  for (const [x, y] of points) {
    cx += x;
    cy += y;
  }
  cx /= 4;
  cy /= 4;

  // In screen/image coords (y grows downward), increasing atan2 angle is clockwise
  const sorted = points
    .map(([x, y]) => ({ pt: [x, y], angle: Math.atan2(y - cy, x - cx) }))
    .sort((a, b) => a.angle - b.angle)
    .map((entry) => entry.pt);

  // Rotate so the top-left corner (smallest x + y) is first
  let tlIdx = 0;
  let bestSum = Infinity;
  for (let i = 0; i < sorted.length; i++) {
    const sum = sorted[i][0] + sorted[i][1];
    if (sum < bestSum) {
      bestSum = sum;
      tlIdx = i;
    }
  }

  return [
    sorted[tlIdx],
    sorted[(tlIdx + 1) % 4],
    sorted[(tlIdx + 2) % 4],
    sorted[(tlIdx + 3) % 4],
  ];
}

/**
 * Compute midpoint of segment [a, b] in image coordinates.
 */
export function midpoint([ax, ay], [bx, by]) {
  return [(ax + bx) / 2, (ay + by) / 2];
}

