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

export declare const ENDPOINT_TOLERANCE_MM: number;
export declare function computeBoundingBox(points: Point2D[]): BoundingBoxMm;
export declare function evaluateBulgeSegment(
  p1: Point2D,
  p2: Point2D,
  bulge: number
): { exactLength: number; points: Point2D[] };
export declare function evaluateBSplinePoint(
  degree: number,
  controlPoints: Point2D[],
  knots: number[],
  weights: number[],
  t: number
): Point2D;
export declare function tokenizeDxf(dxfText: string): DxfPair[];
export declare function auditDxf(
  dxfText: string,
  options?: { fileName?: string; unitOverride?: UnitOverride }
): DxfAuditResult;
export declare function estimateLaserCost(
  audit: Pick<DxfAuditResult, "cutLengthMm" | "pierceCount" | "bbox">,
  params: LaserCostParams
): LaserCostEstimate;
