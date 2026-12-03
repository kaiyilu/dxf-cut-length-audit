#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { auditDxf, estimateLaserCost } from "../src/dxf-audit.mjs";

const args = process.argv.slice(2);
if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
  console.log(`Usage: dxf-audit <file.dxf> [--unit auto|mm|in] [--json] [--quote]

Audits 2D AutoCAD DXF cut path length, bulge arcs, pierce count,
bounding box, duplicate segments, and open-contour gaps (> 0.05 mm).`);
  process.exit(0);
}

const filePath = args.find((a) => !a.startsWith("-"));
if (!filePath) {
  console.error("Error: missing path to .dxf file.");
  process.exit(1);
}

const unitIdx = args.indexOf("--unit");
const unitOverride =
  unitIdx !== -1 && args[unitIdx + 1] ? args[unitIdx + 1].toLowerCase() : "auto";
const asJson = args.includes("--json");
const showQuote = args.includes("--quote");

const dxfText = fs.readFileSync(filePath, "utf8");
const audit = auditDxf(dxfText, {
  fileName: path.basename(filePath),
  unitOverride,
});

const quote = showQuote
  ? estimateLaserCost(audit, {
      cutSpeedMmPerMin: 3400, // 3 mm Mild Steel (3 kW Fiber)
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
    })
  : null;

if (asJson) {
  console.log(JSON.stringify(quote ? { audit, quote } : audit, null, 2));
  process.exit(0);
}

console.log(`File:             ${audit.fileName}`);
console.log(`Detected Unit:    ${audit.detectedUnit} (scale to mm: ×${audit.appliedUnitScaleToMm})`);
console.log(`Can Quote:        ${audit.canQuote ? "YES" : "NO — " + audit.blockingReasons.join("; ")}`);
console.log(
  `Bounding Box:     ${audit.bbox.widthMm.toFixed(2)} × ${audit.bbox.heightMm.toFixed(2)} mm`
);
console.log(`Total Cut Length: ${audit.cutLengthMm.toFixed(2)} mm`);
console.log(`  Outer Perimeter:${audit.outerCutLengthMm.toFixed(2)} mm`);
console.log(`  Inner Cutouts:  ${audit.innerCutLengthMm.toFixed(2)} mm`);
if (audit.openCutLengthMm > 0) {
  console.log(`  Open Paths:     ${audit.openCutLengthMm.toFixed(2)} mm`);
}
console.log(`Pierce Count:     ${audit.pierceCount} (${audit.closedContourCount} closed, ${audit.openContourCount} open)`);
console.log(`Duplicates Cut:   ${audit.duplicateSegmentCount}`);
if (audit.warnings.length > 0) {
  console.log(`Warnings:`);
  for (const w of audit.warnings) console.log(`  - ${w}`);
}
if (quote) {
  console.log(
    `\nSample Quote (Qty ${quote.quantity}, 3 mm Mild Steel @ 3400 mm/min, $105/hr):`
  );
  console.log(`  Cycle Time/Part: ${quote.machineTimeSecPerPart.toFixed(2)} s (cut ${quote.cutTimeSecPerPart.toFixed(2)} s + pierce ${quote.pierceTimeSecPerPart.toFixed(2)} s)`);
  console.log(`  Unit Price:      $${quote.quotedUnitPriceUsd.toFixed(2)} (Line Total: $${quote.quotedLineTotalUsd.toFixed(2)})`);
}
