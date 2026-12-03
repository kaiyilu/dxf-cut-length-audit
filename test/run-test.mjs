import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditDxf,
  estimateLaserCost,
  evaluateBulgeSegment,
} from "../src/dxf-audit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function approxEqual(actual, expected, tol = 1e-3, label = "value") {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} ± ${tol}, got ${actual}`
  );
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log("Running dxf-cut-length-audit test suite...\n");

await test("1. Bracket fixture: bulge fillets + circles + stitched LINE/ARC slot", () => {
  const dxf = fs.readFileSync(path.join(rootDir, "examples/bracket-sample.dxf"), "utf8");
  const res = auditDxf(dxf, { fileName: "bracket-sample.dxf" });

  assert.equal(res.detectedUnit, "mm");
  assert.equal(res.appliedUnitScaleToMm, 1.0);
  assert.equal(res.unitUncertain, false);
  assert.equal(res.canQuote, true);

  // Analytical geometry:
  // Outer 120x80 bracket with 4x R10 fillets = 2*(100) + 2*(60) + 2*pi*10
  const expectedOuter = 200 + 120 + 2 * Math.PI * 10; // 382.831853...
  // Two R5 bolt holes = 2 * (2*pi*5)
  const expectedHoles = 2 * (2 * Math.PI * 5); // 62.831853...
  // Stitched central slot = 20 + pi*6 + 20 + pi*6
  const expectedSlot = 40 + 2 * Math.PI * 6; // 77.699111...
  const expectedInner = expectedHoles + expectedSlot;
  const expectedTotal = expectedOuter + expectedInner; // 523.362818...

  approxEqual(res.bbox.widthMm, 120.0, 1e-3, "bbox.widthMm");
  approxEqual(res.bbox.heightMm, 80.0, 1e-3, "bbox.heightMm");
  approxEqual(res.outerCutLengthMm, expectedOuter, 1e-3, "outerCutLengthMm");
  approxEqual(res.innerCutLengthMm, expectedInner, 1e-3, "innerCutLengthMm");
  approxEqual(res.cutLengthMm, expectedTotal, 1e-3, "cutLengthMm");

  assert.equal(res.closedContourCount, 4);
  assert.equal(res.openContourCount, 0);
  assert.equal(res.pierceCount, 4);
  assert.equal(res.duplicateSegmentCount, 0);

  const outerContours = res.contours.filter((c) => c.role === "outer");
  const innerContours = res.contours.filter((c) => c.role === "inner");
  assert.equal(outerContours.length, 1);
  assert.equal(innerContours.length, 3);
});

await test("2. Bulge arc exactness for quarter-circle (bulge = tan(pi/8)) and semicircle (bulge = 1)", () => {
  const b90 = Math.tan(Math.PI / 8);
  const quarter = evaluateBulgeSegment({ x: 10, y: 0 }, { x: 20, y: 10 }, b90);
  approxEqual(quarter.exactLength, (Math.PI / 2) * 10, 1e-6, "quarter arc length");

  const semi = evaluateBulgeSegment({ x: 0, y: 0 }, { x: 0, y: 20 }, 1.0);
  approxEqual(semi.exactLength, Math.PI * 10, 1e-6, "semicircle arc length");
});

await test("3. Open-loop defect (> 0.05 mm gap) + reverse duplicate line deduplication", () => {
  const dxf = fs.readFileSync(path.join(rootDir, "examples/open-loop-defect.dxf"), "utf8");
  const res = auditDxf(dxf, { fileName: "open-loop-defect.dxf" });

  // 100 + 50 + 100 + 49.60 = 299.60 mm (duplicate bottom edge removed)
  approxEqual(res.cutLengthMm, 299.6, 1e-3, "deduped open cutLengthMm");
  assert.equal(res.duplicateSegmentCount, 1);
  assert.equal(res.closedContourCount, 0);
  assert.equal(res.openContourCount, 1);
  assert.equal(res.pierceCount, 1);
  assert.ok(res.warnings.some((w) => w.includes("unclosed open contour")));
});

await test("4. Tolerance boundary: 0.03 mm micro-gap snaps closed into 1 closed contour", () => {
  const microGapDxf = [
    "0", "SECTION", "2", "HEADER", "9", "$INSUNITS", "70", "4", "0", "ENDSEC",
    "0", "SECTION", "2", "ENTITIES",
    "0", "LINE", "8", "0", "10", "0", "20", "0", "11", "40", "21", "0",
    "0", "LINE", "8", "0", "10", "40", "20", "0", "11", "40", "21", "40",
    "0", "LINE", "8", "0", "10", "40", "20", "40", "11", "0", "21", "40",
    "0", "LINE", "8", "0", "10", "0", "20", "40", "11", "0", "21", "0.03",
    "0", "ENDSEC", "0", "EOF",
  ].join("\n");

  const res = auditDxf(microGapDxf);
  assert.equal(res.closedContourCount, 1);
  assert.equal(res.openContourCount, 0);
  assert.equal(res.pierceCount, 1);
  approxEqual(res.cutLengthMm, 159.97, 1e-3, "snapped perimeter");
});

await test("5. Unit safety gate: $INSUNITS=0 blocks quoting until confirmed; $INSUNITS=1 scales ×25.4", () => {
  const unitlessDxf = [
    "0", "SECTION", "2", "HEADER", "9", "$INSUNITS", "70", "0", "0", "ENDSEC",
    "0", "SECTION", "2", "ENTITIES",
    "0", "LWPOLYLINE", "8", "0", "70", "1",
    "10", "0", "20", "0",
    "10", "4", "20", "0",
    "10", "4", "20", "2",
    "10", "0", "20", "2",
    "0", "ENDSEC", "0", "EOF",
  ].join("\n");

  const blocked = auditDxf(unitlessDxf);
  assert.equal(blocked.detectedUnit, "unitless");
  assert.equal(blocked.unitUncertain, true);
  assert.equal(blocked.canQuote, false);

  const confirmedIn = auditDxf(unitlessDxf, { unitOverride: "in" });
  assert.equal(confirmedIn.unitUncertain, false);
  assert.equal(confirmedIn.canQuote, true);
  approxEqual(confirmedIn.bbox.widthMm, 101.6, 1e-3, "4 in -> 101.6 mm");
  approxEqual(confirmedIn.cutLengthMm, 12 * 25.4, 1e-3, "12 in -> 304.8 mm");

  const imperialDxf = unitlessDxf.replace("$INSUNITS\n70\n0", "$INSUNITS\n70\n1");
  const autoIn = auditDxf(imperialDxf);
  assert.equal(autoIn.detectedUnit, "in");
  assert.equal(autoIn.canQuote, true);
  approxEqual(autoIn.cutLengthMm, 304.8, 1e-3, "auto $INSUNITS=1");
});

await test("6. Cent-exact cycle time & quote estimation", () => {
  const dxf = fs.readFileSync(path.join(rootDir, "examples/bracket-sample.dxf"), "utf8");
  const audit = auditDxf(dxf);
  const quote = estimateLaserCost(audit, {
    cutSpeedMmPerMin: 3400,
    pierceTimeSec: 0.55,
    costPerPierceUsd: 0.05,
    shopHourlyRateUsd: 105,
    pricePerM2Usd: 42,
    nestGapMm: 6,
    scrapPercent: 15,
    setupFeeUsd: 25,
    quantity: 10,
    markupMode: "markup",
    markupPercent: 35,
  });

  // Cut time = (523.3628 / 3400) * 60 = 9.2358 s; pierce = 4 * 0.55 = 2.20 s
  approxEqual(quote.cutTimeSecPerPart, (audit.cutLengthMm / 3400) * 60, 1e-4, "cutTimeSec");
  approxEqual(quote.pierceTimeSecPerPart, 2.2, 1e-6, "pierceTimeSec");
  assert.equal(
    Math.round(quote.quotedLineTotalUsd * 100),
    Math.round(quote.quotedUnitPriceUsd * 100) * quote.quantity,
    "unitPrice * qty must reconcile to the exact cent"
  );
});

await test("7. TypeScript source (src/dxf-audit.ts) parity check on Node 22.6+", async () => {
  const major = Number.parseInt(process.versions.node.split(".")[0], 10);
  if (major >= 22) {
    const tsMod = await import("../src/dxf-audit.ts");
    const dxf = fs.readFileSync(path.join(rootDir, "examples/bracket-sample.dxf"), "utf8");
    const mjsRes = auditDxf(dxf, { fileName: "bracket-sample.dxf" });
    const tsRes = tsMod.auditDxf(dxf, { fileName: "bracket-sample.dxf" });
    assert.deepEqual(tsRes, mjsRes);
  }
});

console.log(`\nAll ${passed} tests passed.`);
