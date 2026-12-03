/**
 * Zero-Dependency AutoCAD DXF Cut-Length, Bulge-Arc, Pierce-Count & Open-Loop Auditor
 *
 * Designed for browser-local and Node.js laser cutting / CNC quoting pipelines.
 * Reference implementation accompanying LaserQuote Studio (https://lasercuttingcostcalculator.com/).
 *
 * Supported entities:
 *   LINE, CIRCLE, ARC, LWPOLYLINE (with group-code 42 bulge arcs),
 *   POLYLINE/VERTEX/SEQEND, and rational NURBS SPLINE (Cox-de Boor).
 *
 * Topology audit:
 *   - $INSUNITS detection with fail-closed unitUncertain flag on unitless DXFs
 *   - Overlapping duplicate segment & closed-loop deduplication (<= 0.05 mm)
 *   - 0.05 mm spatial-grid endpoint snapping & 2-core graph chaining
 *   - Point-in-polygon outer vs. inner hole classification & pierce counting
 */

export type UnitOverride = "auto" | "mm" | "in";

export interface Point2D {
  x: number;
  y: number;
}

export interface BoundingBoxMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  widthMm: number;
  heightMm: number;
  areaMm2: number;
}

export type ContourRole = "outer" | "inner" | "open";

export interface CadContour {
  id: string;
  role: ContourRole;
  isClosed: boolean;
  nestingDepth: number;
  lengthMm: number;
  piercePoint: Point2D;
  points: Point2D[];
  bbox: BoundingBoxMm;
}

export interface DxfPair {
  code: number;
  value: string;
}

export interface DxfAuditResult {
  fileName: string;
  detectedUnit: string;
  appliedUnitScaleToMm: number;
  unitUncertain: boolean;
  canQuote: boolean;
  blockingReasons: string[];
  cutLengthMm: number;
  outerCutLengthMm: number;
  innerCutLengthMm: number;
  openCutLengthMm: number;
  pierceCount: number;
  closedContourCount: number;
  openContourCount: number;
  duplicateSegmentCount: number;
  entityCount: number;
  bbox: BoundingBoxMm;
  contours: CadContour[];
  warnings: string[];
}

export interface LaserCostParams {
  cutSpeedMmPerMin: number;
  pierceTimeSec: number;
  costPerPierceUsd: number;
  shopHourlyRateUsd: number;
  pricePerM2Usd: number;
  nestGapMm?: number;
  scrapPercent?: number;
  setupFeeUsd?: number;
  quantity?: number;
  markupMode?: "markup" | "margin";
  markupPercent?: number;
}

export interface LaserCostEstimate {
  quantity: number;
  nestedAreaM2PerPart: number;
  materialCostPerPartUsd: number;
  cutTimeSecPerPart: number;
  pierceTimeSecPerPart: number;
  machineTimeSecPerPart: number;
  machineCostPerPartUsd: number;
  pierceConsumablePerPartUsd: number;
  setupSharePerPartUsd: number;
  directShopCostPerPartUsd: number;
  quotedUnitPriceUsd: number;
  quotedLineTotalUsd: number;
  grossProfitUsd: number;
  effectiveMarginPercent: number;
}

interface PolyVertex {
  x: number;
  y: number;
  bulge: number;
}

interface RawSegment {
  points: Point2D[];
  lengthMm: number;
  forceClosed: boolean;
}

interface DxfEntityRecord {
  type: string;
  pairs: DxfPair[];
  children?: DxfEntityRecord[];
}

export const ENDPOINT_TOLERANCE_MM = 0.05;

const INSUNITS_MAP: Record<number, { unit: string; mmScale: number }> = {
  1: { unit: "in", mmScale: 25.4 },
  2: { unit: "ft", mmScale: 304.8 },
  4: { unit: "mm", mmScale: 1.0 },
  5: { unit: "cm", mmScale: 10.0 },
  6: { unit: "m", mmScale: 1000.0 },
  9: { unit: "mil", mmScale: 0.0254 },
  13: { unit: "um", mmScale: 0.001 },
  14: { unit: "dm", mmScale: 100.0 },
};

function dist(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function polylineLength(points: Point2D[]): number {
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    sum += dist(points[i - 1], points[i]);
  }
  return sum;
}

function pointToSegmentDist(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-18) return dist(p, a);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function minDistPointToPolyline(p: Point2D, poly: Point2D[], isClosed: boolean): number {
  if (poly.length === 0) return Infinity;
  if (poly.length === 1) return dist(p, poly[0]);
  let minD = Infinity;
  for (let i = 1; i < poly.length; i++) {
    const d = pointToSegmentDist(p, poly[i - 1], poly[i]);
    if (d < minD) minD = d;
    if (minD <= 1e-7) return 0;
  }
  if (isClosed && dist(poly[0], poly[poly.length - 1]) > 1e-6) {
    const dClose = pointToSegmentDist(p, poly[poly.length - 1], poly[0]);
    if (dClose < minD) minD = dClose;
  }
  return minD;
}

function sampleArcLengthPoints(points: Point2D[], sampleCount = 32): Point2D[] {
  if (points.length <= 1) return [...points];
  const cumLen: number[] = [0];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += dist(points[i - 1], points[i]);
    cumLen.push(total);
  }
  if (total < 1e-9) return [points[0]];

  const out: Point2D[] = [...points];
  let segIdx = 0;
  for (let s = 0; s < sampleCount; s++) {
    const target = (s / sampleCount) * total;
    while (segIdx + 1 < cumLen.length - 1 && cumLen[segIdx + 1] < target) {
      segIdx++;
    }
    const segStart = cumLen[segIdx];
    const segSpan = cumLen[segIdx + 1] - segStart;
    const t = segSpan > 1e-12 ? (target - segStart) / segSpan : 0;
    out.push({
      x: points[segIdx].x + (points[segIdx + 1].x - points[segIdx].x) * t,
      y: points[segIdx].y + (points[segIdx + 1].y - points[segIdx].y) * t,
    });
  }
  return out;
}

function pointAtHalfPolyline(points: Point2D[]): Point2D {
  if (points.length === 0) return { x: 0, y: 0 };
  if (points.length === 1) return points[0];
  const total = polylineLength(points);
  if (total < 1e-9) return points[0];
  const half = total * 0.5;
  let acc = 0;
  for (let i = 1; i < points.length; i++) {
    const segLen = dist(points[i - 1], points[i]);
    if (acc + segLen >= half && segLen > 1e-12) {
      const t = (half - acc) / segLen;
      return {
        x: points[i - 1].x + (points[i].x - points[i - 1].x) * t,
        y: points[i - 1].y + (points[i].y - points[i - 1].y) * t,
      };
    }
    acc += segLen;
  }
  return points[Math.floor(points.length / 2)];
}

export function computeBoundingBox(points: Point2D[]): BoundingBoxMm {
  if (points.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, widthMm: 0, heightMm: 0, areaMm2: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, widthMm: 0, heightMm: 0, areaMm2: 0 };
  }
  const widthMm = Math.max(0, maxX - minX);
  const heightMm = Math.max(0, maxY - minY);
  return { minX, minY, maxX, maxY, widthMm, heightMm, areaMm2: widthMm * heightMm };
}

function isPointInsidePolygon(pt: Point2D, poly: Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-18) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Evaluates an AutoCAD DXF polyline bulge segment (group code 42) where:
 *   bulge = tan(includedAngle / 4)
 * Returns the exact analytical arc length plus tessellated points for bbox & topology checks.
 */
export function evaluateBulgeSegment(
  p1: Point2D,
  p2: Point2D,
  bulge: number
): { exactLength: number; points: Point2D[] } {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-9) return { exactLength: 0, points: [p1] };
  if (Math.abs(bulge) < 1e-8) return { exactLength: chord, points: [p1, p2] };

  const theta = 4 * Math.atan(Math.abs(bulge));
  const sinHalf = Math.sin(theta * 0.5);
  const radius = sinHalf > 1e-12 ? chord / (2 * sinHalf) : chord * 0.5;
  const exactLength = radius * theta;

  const mx = (p1.x + p2.x) * 0.5;
  const my = (p1.y + p2.y) * 0.5;
  const k = (1 - bulge * bulge) / (4 * bulge);
  const cx = mx - dy * k;
  const cy = my + dx * k;

  const startAngle = Math.atan2(p1.y - cy, p1.x - cx);
  const signedSweep = 4 * Math.atan(bulge);
  const steps = Math.max(8, Math.min(96, Math.ceil((theta * 180) / Math.PI / 5)));

  const pts: Point2D[] = [p1];
  for (let i = 1; i < steps; i++) {
    const ang = startAngle + signedSweep * (i / steps);
    pts.push({
      x: cx + radius * Math.cos(ang),
      y: cy + radius * Math.sin(ang),
    });
  }
  pts.push(p2);

  return { exactLength, points: pts };
}

/**
 * Evaluates a point on a rational B-spline (NURBS) using Cox-de Boor recursion.
 */
export function evaluateBSplinePoint(
  degree: number,
  controlPoints: Point2D[],
  knots: number[],
  weights: number[],
  t: number
): Point2D {
  const n = controlPoints.length - 1;
  const p = Math.min(degree, n);
  const tMin = knots[p];
  const tMax = knots[n + 1];
  const u = Math.min(Math.max(t, tMin), tMax);

  let k = p;
  if (u >= tMax - 1e-12) {
    k = n;
    while (k > p && Math.abs(knots[k] - knots[k + 1]) < 1e-12) k--;
  } else {
    for (let i = p; i <= n; i++) {
      if (u >= knots[i] && u < knots[i + 1]) {
        k = i;
        break;
      }
    }
  }

  const d: Array<{ x: number; y: number; w: number }> = [];
  for (let j = 0; j <= p; j++) {
    const idx = Math.min(Math.max(k - p + j, 0), n);
    const w = weights[idx] && weights[idx] > 0 ? weights[idx] : 1;
    d.push({ x: controlPoints[idx].x * w, y: controlPoints[idx].y * w, w });
  }

  for (let r = 1; r <= p; r++) {
    for (let j = p; j >= r; j--) {
      const denom = knots[j + 1 + k - r] - knots[j + k - p];
      const alpha = Math.abs(denom) > 1e-12 ? (u - knots[j + k - p]) / denom : 0;
      d[j] = {
        x: (1 - alpha) * d[j - 1].x + alpha * d[j].x,
        y: (1 - alpha) * d[j - 1].y + alpha * d[j].y,
        w: (1 - alpha) * d[j - 1].w + alpha * d[j].w,
      };
    }
  }

  const wFinal = Math.abs(d[p].w) > 1e-12 ? d[p].w : 1;
  return { x: d[p].x / wFinal, y: d[p].y / wFinal };
}

/**
 * Tokenizes ASCII DXF text into (groupCode, value) pairs.
 */
export function tokenizeDxf(dxfText: string): DxfPair[] {
  const lines = dxfText.split(/\r?\n/);
  const pairs: DxfPair[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const codeStr = lines[i].trim();
    if (codeStr === "") continue;
    const code = Number.parseInt(codeStr, 10);
    if (Number.isNaN(code)) continue;
    pairs.push({ code, value: lines[i + 1].trim() });
  }
  return pairs;
}

function parseEntityList(
  pairs: DxfPair[],
  startIdx: number,
  stopMarkers: Set<string>
): { entities: DxfEntityRecord[]; nextIdx: number } {
  const entities: DxfEntityRecord[] = [];
  let i = startIdx;

  while (i < pairs.length) {
    if (pairs[i].code === 0) {
      const marker = pairs[i].value.toUpperCase();
      if (stopMarkers.has(marker)) {
        return { entities, nextIdx: i };
      }

      i++;
      const entPairs: DxfPair[] = [];
      while (i < pairs.length && pairs[i].code !== 0) {
        entPairs.push(pairs[i]);
        i++;
      }

      if (marker === "POLYLINE") {
        const vertices: DxfEntityRecord[] = [];
        while (i < pairs.length) {
          if (pairs[i].code === 0) {
            const subType = pairs[i].value.toUpperCase();
            i++;
            const subPairs: DxfPair[] = [];
            while (i < pairs.length && pairs[i].code !== 0) {
              subPairs.push(pairs[i]);
              i++;
            }
            if (subType === "VERTEX") {
              vertices.push({ type: "VERTEX", pairs: subPairs });
            } else if (subType === "SEQEND") {
              break;
            }
          } else {
            i++;
          }
        }
        entities.push({ type: "POLYLINE", pairs: entPairs, children: vertices });
      } else {
        entities.push({ type: marker, pairs: entPairs });
      }
    } else {
      i++;
    }
  }

  return { entities, nextIdx: i };
}

function buildPolySegment(
  vertices: PolyVertex[],
  isClosedFlag: boolean,
  unitScaleToMm: number
): RawSegment | null {
  if (vertices.length < 2) return null;
  const segCount = isClosedFlag ? vertices.length : vertices.length - 1;
  let totalLenMm = 0;
  const sampled: Point2D[] = [];

  for (let i = 0; i < segCount; i++) {
    const v1 = vertices[i];
    const v2 = vertices[(i + 1) % vertices.length];
    const mp1 = { x: v1.x * unitScaleToMm, y: v1.y * unitScaleToMm };
    const mp2 = { x: v2.x * unitScaleToMm, y: v2.y * unitScaleToMm };
    const seg = evaluateBulgeSegment(mp1, mp2, v1.bulge);
    totalLenMm += seg.exactLength;
    if (sampled.length === 0) sampled.push(...seg.points);
    else sampled.push(...seg.points.slice(1));
  }

  if (totalLenMm < 1e-6 || sampled.length < 2) return null;

  const closedByCoincidence =
    !isClosedFlag &&
    sampled.length >= 3 &&
    dist(sampled[0], sampled[sampled.length - 1]) <= ENDPOINT_TOLERANCE_MM;

  return {
    points: sampled,
    lengthMm: totalLenMm,
    forceClosed: isClosedFlag || closedByCoincidence,
  };
}

interface OpenEdgeMeta {
  points: Point2D[];
  lengthMm: number;
  start: Point2D;
  end: Point2D;
  mid: Point2D;
  bbox: BoundingBoxMm;
}

function arePolylinesCongruent(ptsA: Point2D[], ptsB: Point2D[], isClosed: boolean): boolean {
  const sampleCount = isClosed ? 48 : 24;
  const samplesA = sampleArcLengthPoints(ptsA, sampleCount);
  for (const p of samplesA) {
    if (minDistPointToPolyline(p, ptsB, isClosed) > ENDPOINT_TOLERANCE_MM) return false;
  }
  const samplesB = sampleArcLengthPoints(ptsB, sampleCount);
  for (const q of samplesB) {
    if (minDistPointToPolyline(q, ptsA, isClosed) > ENDPOINT_TOLERANCE_MM) return false;
  }
  return true;
}

function deduplicateOpenSegments(
  pool: Array<{ points: Point2D[]; lengthMm: number }>
): { unique: OpenEdgeMeta[]; duplicateCount: number } {
  const unique: OpenEdgeMeta[] = [];
  const buckets = new Map<string, number[]>();
  let duplicateCount = 0;
  const cellSize = 1.0;

  for (const item of pool) {
    const start = item.points[0];
    const end = item.points[item.points.length - 1];
    const mid = pointAtHalfPolyline(item.points);
    const bbox = computeBoundingBox(item.points);
    const bx = Math.floor(bbox.minX / cellSize);
    const by = Math.floor(bbox.minY / cellSize);

    let isDup = false;
    for (let dx = -1; dx <= 1 && !isDup; dx++) {
      for (let dy = -1; dy <= 1 && !isDup; dy++) {
        const list = buckets.get(`${bx + dx},${by + dy}`);
        if (!list) continue;
        for (const candIdx of list) {
          const cand = unique[candIdx];
          if (Math.abs(cand.lengthMm - item.lengthMm) > ENDPOINT_TOLERANCE_MM * 3) continue;
          const sameDir =
            dist(start, cand.start) <= ENDPOINT_TOLERANCE_MM &&
            dist(end, cand.end) <= ENDPOINT_TOLERANCE_MM;
          const revDir =
            dist(start, cand.end) <= ENDPOINT_TOLERANCE_MM &&
            dist(end, cand.start) <= ENDPOINT_TOLERANCE_MM;
          if (
            (sameDir || revDir) &&
            dist(mid, cand.mid) <= ENDPOINT_TOLERANCE_MM * 1.5 &&
            arePolylinesCongruent(item.points, cand.points, false)
          ) {
            isDup = true;
            break;
          }
        }
      }
    }

    if (isDup) {
      duplicateCount++;
    } else {
      const idx = unique.length;
      unique.push({ points: item.points, lengthMm: item.lengthMm, start, end, mid, bbox });
      const key = `${bx},${by}`;
      const existing = buckets.get(key);
      if (existing) existing.push(idx);
      else buckets.set(key, [idx]);
    }
  }

  return { unique, duplicateCount };
}

function deduplicateClosedLoops(
  loops: Array<{ points: Point2D[]; lengthMm: number }>
): { unique: Array<{ points: Point2D[]; lengthMm: number }>; duplicateCount: number } {
  const unique: Array<{ points: Point2D[]; lengthMm: number; bbox: BoundingBoxMm }> = [];
  let duplicateCount = 0;

  for (const loop of loops) {
    const bbox = computeBoundingBox(loop.points);
    let isDup = false;
    for (const cand of unique) {
      if (
        Math.abs(cand.lengthMm - loop.lengthMm) > ENDPOINT_TOLERANCE_MM * 4 ||
        Math.abs(cand.bbox.minX - bbox.minX) > ENDPOINT_TOLERANCE_MM ||
        Math.abs(cand.bbox.maxX - bbox.maxX) > ENDPOINT_TOLERANCE_MM ||
        Math.abs(cand.bbox.minY - bbox.minY) > ENDPOINT_TOLERANCE_MM ||
        Math.abs(cand.bbox.maxY - bbox.maxY) > ENDPOINT_TOLERANCE_MM
      ) {
        continue;
      }
      if (arePolylinesCongruent(loop.points, cand.points, true)) {
        isDup = true;
        break;
      }
    }
    if (isDup) duplicateCount++;
    else unique.push({ points: loop.points, lengthMm: loop.lengthMm, bbox });
  }

  return {
    unique: unique.map((u) => ({ points: u.points, lengthMm: u.lengthMm })),
    duplicateCount,
  };
}

function chainOpenSegmentsGraph(edgesMeta: OpenEdgeMeta[]): {
  closedFromGraph: Array<{ points: Point2D[]; lengthMm: number }>;
  openFromGraph: Array<{ points: Point2D[]; lengthMm: number }>;
} {
  const closedFromGraph: Array<{ points: Point2D[]; lengthMm: number }> = [];
  const openFromGraph: Array<{ points: Point2D[]; lengthMm: number }> = [];
  if (edgesMeta.length === 0) return { closedFromGraph, openFromGraph };

  const vertices: Array<{
    id: number;
    pos: Point2D;
    incident: Array<{ edgeId: number; atStart: boolean }>;
  }> = [];
  const grid = new Map<string, number[]>();
  const cell = ENDPOINT_TOLERANCE_MM;

  function snapPoint(pt: Point2D): number {
    const gx = Math.floor(pt.x / cell);
    const gy = Math.floor(pt.y / cell);
    let bestId = -1;
    let bestD = ENDPOINT_TOLERANCE_MM;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = grid.get(`${gx + dx},${gy + dy}`);
        if (!list) continue;
        for (const vid of list) {
          const d = dist(pt, vertices[vid].pos);
          if (d <= bestD) {
            bestD = d;
            bestId = vid;
          }
        }
      }
    }

    if (bestId !== -1) return bestId;
    const id = vertices.length;
    vertices.push({ id, pos: pt, incident: [] });
    const key = `${gx},${gy}`;
    const arr = grid.get(key);
    if (arr) arr.push(id);
    else grid.set(key, [id]);
    return id;
  }

  const edges: Array<{
    id: number;
    u: number;
    v: number;
    points: Point2D[];
    lengthMm: number;
    used: boolean;
  }> = [];

  for (const m of edgesMeta) {
    const u = snapPoint(m.start);
    const v = snapPoint(m.end);
    if (u === v) {
      if (m.lengthMm > ENDPOINT_TOLERANCE_MM * 2 && m.points.length >= 4) {
        const pts = [...m.points];
        if (dist(pts[0], pts[pts.length - 1]) > 1e-6) pts.push(pts[0]);
        closedFromGraph.push({ points: pts, lengthMm: m.lengthMm });
      } else if (m.lengthMm > 1e-5) {
        openFromGraph.push({ points: m.points, lengthMm: m.lengthMm });
      }
      continue;
    }

    const eid = edges.length;
    edges.push({ id: eid, u, v, points: m.points, lengthMm: m.lengthMm, used: false });
    vertices[u].incident.push({ edgeId: eid, atStart: true });
    vertices[v].incident.push({ edgeId: eid, atStart: false });
  }

  const deg = (vid: number) => vertices[vid].incident.length;
  const orientedEdgePoints = (edge: (typeof edges)[number], fromVertex: number) =>
    edge.u === fromVertex ? edge.points : [...edge.points].reverse();

  const superEdges: Array<{
    id: number;
    u: number;
    v: number;
    points: Point2D[];
    lengthMm: number;
    removed: boolean;
  }> = [];

  // 1. Contract chains starting from non-degree-2 vertices (endpoints & junctions)
  for (const v of vertices) {
    if (deg(v.id) === 2) continue;
    for (const inc of v.incident) {
      const firstEdge = edges[inc.edgeId];
      if (firstEdge.used) continue;
      firstEdge.used = true;

      const chainPts = [...orientedEdgePoints(firstEdge, v.id)];
      let chainLen = firstEdge.lengthMm;
      let pieceCount = 1;
      let curr = firstEdge.u === v.id ? firstEdge.v : firstEdge.u;

      while (deg(curr) === 2) {
        const nextRef = vertices[curr].incident.find((r) => !edges[r.edgeId].used);
        if (!nextRef) break;
        const nextEdge = edges[nextRef.edgeId];
        nextEdge.used = true;
        const pts = orientedEdgePoints(nextEdge, curr);
        chainPts.push(...pts.slice(1));
        chainLen += nextEdge.lengthMm;
        pieceCount++;
        curr = nextEdge.u === curr ? nextEdge.v : nextEdge.u;
      }

      if (
        curr === v.id &&
        (pieceCount >= 2 || chainPts.length >= 4) &&
        chainLen > ENDPOINT_TOLERANCE_MM * 2
      ) {
        if (dist(chainPts[0], chainPts[chainPts.length - 1]) > 1e-6) chainPts.push(chainPts[0]);
        closedFromGraph.push({ points: chainPts, lengthMm: chainLen });
      } else {
        superEdges.push({
          id: superEdges.length,
          u: v.id,
          v: curr,
          points: chainPts,
          lengthMm: chainLen,
          removed: false,
        });
      }
    }
  }

  // 2. Trace pure degree-2 cycles (disconnected closed loops built from LINE/ARC segments)
  for (const edge of edges) {
    if (edge.used) continue;
    edge.used = true;
    const startVid = edge.u;
    const chainPts = [...edge.points];
    let chainLen = edge.lengthMm;
    let pieceCount = 1;
    let curr = edge.v;

    while (curr !== startVid) {
      const nextRef = vertices[curr].incident.find((r) => !edges[r.edgeId].used);
      if (!nextRef) break;
      const nextEdge = edges[nextRef.edgeId];
      nextEdge.used = true;
      const pts = orientedEdgePoints(nextEdge, curr);
      chainPts.push(...pts.slice(1));
      chainLen += nextEdge.lengthMm;
      pieceCount++;
      curr = nextEdge.u === curr ? nextEdge.v : nextEdge.u;
    }

    if (
      curr === startVid &&
      (pieceCount >= 2 || chainPts.length >= 4) &&
      chainLen > ENDPOINT_TOLERANCE_MM * 2
    ) {
      if (dist(chainPts[0], chainPts[chainPts.length - 1]) > 1e-6) chainPts.push(chainPts[0]);
      closedFromGraph.push({ points: chainPts, lengthMm: chainLen });
    } else {
      openFromGraph.push({ points: chainPts, lengthMm: chainLen });
    }
  }

  // 3. Peel degree-1 leaves (open paths) and extract any remaining 2-core cycles
  if (superEdges.length > 0) {
    const adj = new Map<number, number[]>();
    for (const se of superEdges) {
      if (!adj.has(se.u)) adj.set(se.u, []);
      if (!adj.has(se.v)) adj.set(se.v, []);
      adj.get(se.u)!.push(se.id);
      adj.get(se.v)!.push(se.id);
    }

    const activeIncident = (vid: number) =>
      (adj.get(vid) || []).filter((id) => !superEdges[id].removed);

    const peelLeaves = () => {
      const queue: number[] = [];
      for (const vid of adj.keys()) {
        if (activeIncident(vid).length === 1) queue.push(vid);
      }
      while (queue.length > 0) {
        const vid = queue.shift()!;
        const inc = activeIncident(vid);
        if (inc.length !== 1) continue;
        const se = superEdges[inc[0]];
        se.removed = true;
        openFromGraph.push({ points: se.points, lengthMm: se.lengthMm });
        const other = se.u === vid ? se.v : se.u;
        if (activeIncident(other).length === 1) queue.push(other);
      }
    };

    peelLeaves();

    for (const seed of superEdges) {
      if (seed.removed) continue;
      const prevEdge = new Map<number, { seId: number; fromVid: number }>();
      const visitedV = new Set<number>([seed.v]);
      const bfs: number[] = [seed.v];
      let found = false;

      while (bfs.length > 0 && !found) {
        const cur = bfs.shift()!;
        for (const seId of activeIncident(cur)) {
          if (seId === seed.id) continue;
          const cand = superEdges[seId];
          const nxt = cand.u === cur ? cand.v : cand.u;
          if (visitedV.has(nxt)) continue;
          visitedV.add(nxt);
          prevEdge.set(nxt, { seId, fromVid: cur });
          if (nxt === seed.u) {
            found = true;
            break;
          }
          bfs.push(nxt);
        }
      }

      if (found) {
        seed.removed = true;
        const cycleSuperIds: Array<{ seId: number; fromVid: number }> = [
          { seId: seed.id, fromVid: seed.u },
        ];
        const backSteps: Array<{ seId: number; fromVid: number }> = [];
        let trace = seed.u;
        while (trace !== seed.v) {
          const step = prevEdge.get(trace)!;
          superEdges[step.seId].removed = true;
          backSteps.push({ seId: step.seId, fromVid: step.fromVid });
          trace = step.fromVid;
        }
        backSteps.reverse();
        cycleSuperIds.push(...backSteps);

        let stitchedPts: Point2D[] = [];
        let stitchedLen = 0;
        for (const step of cycleSuperIds) {
          const se = superEdges[step.seId];
          const pts = se.u === step.fromVid ? se.points : [...se.points].reverse();
          if (stitchedPts.length === 0) stitchedPts = [...pts];
          else stitchedPts.push(...pts.slice(1));
          stitchedLen += se.lengthMm;
        }
        if (dist(stitchedPts[0], stitchedPts[stitchedPts.length - 1]) > 1e-6) {
          stitchedPts.push(stitchedPts[0]);
        }
        closedFromGraph.push({ points: stitchedPts, lengthMm: stitchedLen });
        peelLeaves();
      } else {
        seed.removed = true;
        openFromGraph.push({ points: seed.points, lengthMm: seed.lengthMm });
        peelLeaves();
      }
    }
  }

  return { closedFromGraph, openFromGraph };
}

/**
 * Parses an ASCII DXF string and audits cut length, pierce count, bounding box,
 * duplicate overlapping segments, unit safety, and unclosed open contours.
 */
export function auditDxf(
  dxfText: string,
  options: { fileName?: string; unitOverride?: UnitOverride } = {}
): DxfAuditResult {
  const fileName = options.fileName ?? "part.dxf";
  const unitOverride: UnitOverride = options.unitOverride ?? "auto";
  const pairs = tokenizeDxf(dxfText);
  const warnings: string[] = [];

  let detectedUnit = "unitless";
  let headerScaleToMm = 1.0;
  let modelEntities: DxfEntityRecord[] = [];
  let foundSections = false;

  let i = 0;
  while (i < pairs.length) {
    if (pairs[i].code === 0 && pairs[i].value.toUpperCase() === "SECTION") {
      foundSections = true;
      i++;
      let sectionName = "";
      if (i < pairs.length && pairs[i].code === 2) {
        sectionName = pairs[i].value.toUpperCase();
        i++;
      }

      if (sectionName === "HEADER") {
        while (i < pairs.length) {
          if (pairs[i].code === 0 && pairs[i].value.toUpperCase() === "ENDSEC") {
            i++;
            break;
          }
          if (pairs[i].code === 9 && pairs[i].value.toUpperCase() === "$INSUNITS") {
            i++;
            while (i < pairs.length && pairs[i].code !== 9 && pairs[i].code !== 0) {
              if (pairs[i].code === 70) {
                const insCode = Number.parseInt(pairs[i].value, 10);
                const mapped = INSUNITS_MAP[insCode];
                if (mapped) {
                  detectedUnit = mapped.unit;
                  headerScaleToMm = mapped.mmScale;
                } else {
                  detectedUnit = "unitless";
                  headerScaleToMm = 1.0;
                }
              }
              i++;
            }
            continue;
          }
          i++;
        }
      } else if (sectionName === "ENTITIES") {
        const parsed = parseEntityList(pairs, i, new Set(["ENDSEC", "EOF"]));
        modelEntities = modelEntities.concat(parsed.entities);
        i = parsed.nextIdx;
        if (i < pairs.length && pairs[i].code === 0 && pairs[i].value.toUpperCase() === "ENDSEC") {
          i++;
        }
      } else {
        while (i < pairs.length) {
          if (pairs[i].code === 0 && pairs[i].value.toUpperCase() === "ENDSEC") {
            i++;
            break;
          }
          i++;
        }
      }
    } else {
      i++;
    }
  }

  if (!foundSections && pairs.length > 0) {
    modelEntities = parseEntityList(pairs, 0, new Set(["EOF"])).entities;
  }

  let appliedUnitScaleToMm = headerScaleToMm;
  let unitUncertain = detectedUnit === "unitless" && unitOverride === "auto";
  if (unitOverride === "mm") {
    appliedUnitScaleToMm = 1.0;
    unitUncertain = false;
  } else if (unitOverride === "in") {
    appliedUnitScaleToMm = 25.4;
    unitUncertain = false;
  }

  if (unitUncertain) {
    warnings.push(
      "DXF header omits $INSUNITS or sets $INSUNITS=0 (unitless). Confirm mm vs. inches before quoting."
    );
  }

  const rawSegments: RawSegment[] = [];
  let entityCount = 0;

  for (const ent of modelEntities) {
    let paperSpace = false;
    let hidden = false;
    for (const p of ent.pairs) {
      if (p.code === 67 && Number.parseInt(p.value, 10) === 1) paperSpace = true;
      if (p.code === 60 && Number.parseInt(p.value, 10) === 1) hidden = true;
    }
    if (paperSpace || hidden) continue;

    switch (ent.type) {
      case "LINE": {
        let x1 = 0;
        let y1 = 0;
        let x2 = 0;
        let y2 = 0;
        for (const p of ent.pairs) {
          if (p.code === 10) x1 = Number.parseFloat(p.value) || 0;
          else if (p.code === 20) y1 = Number.parseFloat(p.value) || 0;
          else if (p.code === 11) x2 = Number.parseFloat(p.value) || 0;
          else if (p.code === 21) y2 = Number.parseFloat(p.value) || 0;
        }
        const mp1 = { x: x1 * appliedUnitScaleToMm, y: y1 * appliedUnitScaleToMm };
        const mp2 = { x: x2 * appliedUnitScaleToMm, y: y2 * appliedUnitScaleToMm };
        const len = dist(mp1, mp2);
        if (len > 1e-6) {
          entityCount++;
          rawSegments.push({ points: [mp1, mp2], lengthMm: len, forceClosed: false });
        }
        break;
      }

      case "CIRCLE": {
        let cx = 0;
        let cy = 0;
        let r = 0;
        for (const p of ent.pairs) {
          if (p.code === 10) cx = Number.parseFloat(p.value) || 0;
          else if (p.code === 20) cy = Number.parseFloat(p.value) || 0;
          else if (p.code === 40) r = Number.parseFloat(p.value) || 0;
        }
        if (r <= 1e-8) break;
        entityCount++;
        const steps = 64;
        const pts: Point2D[] = [];
        for (let s = 0; s <= steps; s++) {
          const ang = (s / steps) * Math.PI * 2;
          pts.push({
            x: (cx + r * Math.cos(ang)) * appliedUnitScaleToMm,
            y: (cy + r * Math.sin(ang)) * appliedUnitScaleToMm,
          });
        }
        rawSegments.push({
          points: pts,
          lengthMm: 2 * Math.PI * r * appliedUnitScaleToMm,
          forceClosed: true,
        });
        break;
      }

      case "ARC": {
        let cx = 0;
        let cy = 0;
        let r = 0;
        let startDeg = 0;
        let endDeg = 360;
        for (const p of ent.pairs) {
          if (p.code === 10) cx = Number.parseFloat(p.value) || 0;
          else if (p.code === 20) cy = Number.parseFloat(p.value) || 0;
          else if (p.code === 40) r = Number.parseFloat(p.value) || 0;
          else if (p.code === 50) startDeg = Number.parseFloat(p.value) || 0;
          else if (p.code === 51) endDeg = Number.parseFloat(p.value) || 0;
        }
        if (r <= 1e-8) break;
        entityCount++;
        let deltaDeg = (((endDeg - startDeg) % 360) + 360) % 360;
        if (deltaDeg < 1e-7) deltaDeg = 360;
        const startRad = (startDeg * Math.PI) / 180;
        const deltaRad = (deltaDeg * Math.PI) / 180;
        const steps = Math.max(12, Math.min(128, Math.ceil(deltaDeg / 4)));
        const pts: Point2D[] = [];
        for (let s = 0; s <= steps; s++) {
          const ang = startRad + (s / steps) * deltaRad;
          pts.push({
            x: (cx + r * Math.cos(ang)) * appliedUnitScaleToMm,
            y: (cy + r * Math.sin(ang)) * appliedUnitScaleToMm,
          });
        }
        rawSegments.push({
          points: pts,
          lengthMm: r * deltaRad * appliedUnitScaleToMm,
          forceClosed: deltaDeg >= 359.999,
        });
        break;
      }

      case "LWPOLYLINE": {
        let flags = 0;
        let defaultBulge = 0;
        const vertices: PolyVertex[] = [];
        let cur: PolyVertex | null = null;
        for (const p of ent.pairs) {
          if (p.code === 70) flags = Number.parseInt(p.value, 10) || 0;
          else if (p.code === 42 && !cur) defaultBulge = Number.parseFloat(p.value) || 0;
          else if (p.code === 10) {
            if (cur) vertices.push(cur);
            cur = { x: Number.parseFloat(p.value) || 0, y: 0, bulge: defaultBulge };
          } else if (p.code === 20 && cur) {
            cur.y = Number.parseFloat(p.value) || 0;
          } else if (p.code === 42 && cur) {
            cur.bulge = Number.parseFloat(p.value) || 0;
          }
        }
        if (cur) vertices.push(cur);
        const seg = buildPolySegment(vertices, (flags & 1) === 1, appliedUnitScaleToMm);
        if (seg) {
          entityCount++;
          rawSegments.push(seg);
        }
        break;
      }

      case "POLYLINE": {
        let flags = 0;
        for (const p of ent.pairs) {
          if (p.code === 70) flags = Number.parseInt(p.value, 10) || 0;
        }
        const vertices: PolyVertex[] = [];
        for (const child of ent.children || []) {
          let vx = 0;
          let vy = 0;
          let vBulge = 0;
          let vFlags = 0;
          for (const p of child.pairs) {
            if (p.code === 10) vx = Number.parseFloat(p.value) || 0;
            else if (p.code === 20) vy = Number.parseFloat(p.value) || 0;
            else if (p.code === 42) vBulge = Number.parseFloat(p.value) || 0;
            else if (p.code === 70) vFlags = Number.parseInt(p.value, 10) || 0;
          }
          if ((vFlags & 16) !== 0) continue;
          vertices.push({ x: vx, y: vy, bulge: vBulge });
        }
        const seg = buildPolySegment(vertices, (flags & 1) === 1, appliedUnitScaleToMm);
        if (seg) {
          entityCount++;
          rawSegments.push(seg);
        }
        break;
      }

      case "SPLINE": {
        let flags = 0;
        let degree = 3;
        const knots: number[] = [];
        const weights: number[] = [];
        const controlPts: Point2D[] = [];
        const fitPts: Point2D[] = [];
        let curCtrl: Point2D | null = null;
        let curFit: Point2D | null = null;

        for (const p of ent.pairs) {
          if (p.code === 70) flags = Number.parseInt(p.value, 10) || 0;
          else if (p.code === 71) degree = Number.parseInt(p.value, 10) || 3;
          else if (p.code === 40) knots.push(Number.parseFloat(p.value) || 0);
          else if (p.code === 41) weights.push(Number.parseFloat(p.value) || 1);
          else if (p.code === 10) {
            if (curCtrl) controlPts.push(curCtrl);
            curCtrl = { x: Number.parseFloat(p.value) || 0, y: 0 };
          } else if (p.code === 20 && curCtrl) {
            curCtrl.y = Number.parseFloat(p.value) || 0;
          } else if (p.code === 11) {
            if (curFit) fitPts.push(curFit);
            curFit = { x: Number.parseFloat(p.value) || 0, y: 0 };
          } else if (p.code === 21 && curFit) {
            curFit.y = Number.parseFloat(p.value) || 0;
          }
        }
        if (curCtrl) controlPts.push(curCtrl);
        if (curFit) fitPts.push(curFit);

        let localPts: Point2D[] = [];
        if (controlPts.length >= 2) {
          const p = Math.min(degree, controlPts.length - 1);
          let validKnots = knots;
          if (validKnots.length < controlPts.length + p + 1) {
            validKnots = [];
            const total = controlPts.length + p + 1;
            for (let k = 0; k < total; k++) {
              if (k <= p) validKnots.push(0);
              else if (k >= total - p - 1) validKnots.push(1);
              else validKnots.push((k - p) / (total - 2 * p - 1));
            }
          }
          const tMin = validKnots[p];
          const tMax = validKnots[controlPts.length];
          const samples = Math.max(64, controlPts.length * 20);
          for (let s = 0; s <= samples; s++) {
            const t = tMin + (s / samples) * (tMax - tMin);
            localPts.push(evaluateBSplinePoint(p, controlPts, validKnots, weights, t));
          }
        } else if (fitPts.length >= 2) {
          localPts = fitPts;
        }

        if (localPts.length >= 2) {
          const pts = localPts.map((pt) => ({
            x: pt.x * appliedUnitScaleToMm,
            y: pt.y * appliedUnitScaleToMm,
          }));
          const len = polylineLength(pts);
          if (len > 1e-6) {
            entityCount++;
            rawSegments.push({
              points: pts,
              lengthMm: len,
              forceClosed:
                (flags & 1) === 1 ||
                (pts.length >= 4 && dist(pts[0], pts[pts.length - 1]) <= ENDPOINT_TOLERANCE_MM),
            });
          }
        }
        break;
      }

      default:
        break;
    }
  }

  const closedCandidates: Array<{ points: Point2D[]; lengthMm: number }> = [];
  const openCandidates: Array<{ points: Point2D[]; lengthMm: number }> = [];
  for (const seg of rawSegments) {
    if (seg.forceClosed) closedCandidates.push({ points: seg.points, lengthMm: seg.lengthMm });
    else openCandidates.push({ points: seg.points, lengthMm: seg.lengthMm });
  }

  const dedupOpen = deduplicateOpenSegments(openCandidates);
  const { closedFromGraph, openFromGraph } = chainOpenSegmentsGraph(dedupOpen.unique);
  const dedupClosed = deduplicateClosedLoops(closedCandidates.concat(closedFromGraph));
  const duplicateSegmentCount = dedupOpen.duplicateCount + dedupClosed.duplicateCount;

  const closedStructs = dedupClosed.unique.map((c, idx) => ({
    id: `closed-${idx + 1}`,
    isClosed: true,
    lengthMm: c.lengthMm,
    points: c.points,
    piercePoint: c.points[0],
    bbox: computeBoundingBox(c.points),
  }));

  const contours: CadContour[] = closedStructs.map((c, idx) => {
    const testPt =
      c.points.length >= 2
        ? { x: (c.points[0].x + c.points[1].x) * 0.5, y: (c.points[0].y + c.points[1].y) * 0.5 }
        : c.points[0];

    let depth = 0;
    for (let j = 0; j < closedStructs.length; j++) {
      if (idx === j) continue;
      const outerCand = closedStructs[j];
      if (outerCand.bbox.areaMm2 <= c.bbox.areaMm2 + 1e-6) continue;
      if (
        testPt.x < outerCand.bbox.minX ||
        testPt.x > outerCand.bbox.maxX ||
        testPt.y < outerCand.bbox.minY ||
        testPt.y > outerCand.bbox.maxY
      ) {
        continue;
      }
      if (isPointInsidePolygon(testPt, outerCand.points)) depth++;
    }

    return {
      ...c,
      nestingDepth: depth,
      role: depth % 2 === 0 ? "outer" : "inner",
    };
  });

  openFromGraph.forEach((o, idx) => {
    contours.push({
      id: `open-${idx + 1}`,
      role: "open",
      isClosed: false,
      nestingDepth: 0,
      lengthMm: o.lengthMm,
      points: o.points,
      piercePoint: o.points[0],
      bbox: computeBoundingBox(o.points),
    });
  });

  let cutLengthMm = 0;
  let outerCutLengthMm = 0;
  let innerCutLengthMm = 0;
  let openCutLengthMm = 0;
  const allPoints: Point2D[] = [];

  for (const c of contours) {
    cutLengthMm += c.lengthMm;
    if (c.role === "outer") outerCutLengthMm += c.lengthMm;
    else if (c.role === "inner") innerCutLengthMm += c.lengthMm;
    else openCutLengthMm += c.lengthMm;
    for (const pt of c.points) allPoints.push(pt);
  }

  const closedContourCount = closedStructs.length;
  const openContourCount = openFromGraph.length;
  const pierceCount = closedContourCount + openContourCount;

  if (duplicateSegmentCount > 0) {
    warnings.push(
      `Removed ${duplicateSegmentCount} overlapping duplicate cut segment${duplicateSegmentCount === 1 ? "" : "s"}.`
    );
  }
  if (openContourCount > 0) {
    warnings.push(
      `${openContourCount} unclosed open contour${openContourCount === 1 ? "" : "s"} detected (> ${ENDPOINT_TOLERANCE_MM} mm gap).`
    );
  }

  const blockingReasons: string[] = [];
  if (cutLengthMm <= 1e-5 || contours.length === 0) {
    blockingReasons.push("No cuttable 2D vector geometry found.");
  }
  if (unitUncertain) {
    blockingReasons.push("Drawing units are unspecified ($INSUNITS=0)—confirm mm or inches.");
  }

  return {
    fileName,
    detectedUnit,
    appliedUnitScaleToMm,
    unitUncertain,
    canQuote: blockingReasons.length === 0,
    blockingReasons,
    cutLengthMm,
    outerCutLengthMm,
    innerCutLengthMm,
    openCutLengthMm,
    pierceCount,
    closedContourCount,
    openContourCount,
    duplicateSegmentCount,
    entityCount,
    bbox: computeBoundingBox(allPoints),
    contours,
    warnings,
  };
}

/**
 * Computes cent-exact single-part laser cutting cycle time and shop quote breakdown.
 */
export function estimateLaserCost(
  audit: Pick<DxfAuditResult, "cutLengthMm" | "pierceCount" | "bbox">,
  params: LaserCostParams
): LaserCostEstimate {
  const quantity = Math.max(1, Math.round(params.quantity ?? 1));
  const nestGapMm = Math.max(0, params.nestGapMm ?? 6);
  const scrapPercent = Math.max(0, params.scrapPercent ?? 15);
  const setupFeeUsd = Math.max(0, params.setupFeeUsd ?? 0);
  const markupMode = params.markupMode ?? "markup";
  const markupPercent = Math.max(0, params.markupPercent ?? 35);

  const blankW = audit.bbox.widthMm > 0 ? audit.bbox.widthMm + nestGapMm : 0;
  const blankH = audit.bbox.heightMm > 0 ? audit.bbox.heightMm + nestGapMm : 0;
  const nestedAreaM2PerPart = ((blankW * blankH) / 1_000_000) * (1 + scrapPercent / 100);
  const materialCostPerPartUsd = nestedAreaM2PerPart * Math.max(0, params.pricePerM2Usd);

  const safeSpeed = Math.max(0.5, params.cutSpeedMmPerMin);
  const cutTimeSecPerPart = (audit.cutLengthMm / safeSpeed) * 60;
  const pierceTimeSecPerPart = audit.pierceCount * Math.max(0, params.pierceTimeSec);
  const machineTimeSecPerPart = cutTimeSecPerPart + pierceTimeSecPerPart;

  const machineCostPerPartUsd = machineTimeSecPerPart * (Math.max(0, params.shopHourlyRateUsd) / 3600);
  const pierceConsumablePerPartUsd = audit.pierceCount * Math.max(0, params.costPerPierceUsd);
  const setupSharePerPartUsd = setupFeeUsd / quantity;

  const directShopCostPerPartUsd =
    materialCostPerPartUsd +
    machineCostPerPartUsd +
    pierceConsumablePerPartUsd +
    setupSharePerPartUsd;

  const totalDirectShopCostCents = Math.round(directShopCostPerPartUsd * quantity * 100);
  const rawSuggestedUnitUsd =
    markupMode === "margin"
      ? directShopCostPerPartUsd / (1 - Math.min(95, markupPercent) / 100)
      : directShopCostPerPartUsd * (1 + markupPercent / 100);

  const quotedUnitPriceCents = Math.round(rawSuggestedUnitUsd * 100);
  const quotedLineTotalCents = quotedUnitPriceCents * quantity;
  const grossProfitCents = quotedLineTotalCents - totalDirectShopCostCents;
  const effectiveMarginPercent =
    quotedLineTotalCents > 0 ? (grossProfitCents / quotedLineTotalCents) * 100 : 0;

  return {
    quantity,
    nestedAreaM2PerPart,
    materialCostPerPartUsd,
    cutTimeSecPerPart,
    pierceTimeSecPerPart,
    machineTimeSecPerPart,
    machineCostPerPartUsd,
    pierceConsumablePerPartUsd,
    setupSharePerPartUsd,
    directShopCostPerPartUsd,
    quotedUnitPriceUsd: quotedUnitPriceCents / 100,
    quotedLineTotalUsd: quotedLineTotalCents / 100,
    grossProfitUsd: grossProfitCents / 100,
    effectiveMarginPercent,
  };
}
