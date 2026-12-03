# dxf-cut-length-audit

Zero-dependency TypeScript & ESM reference implementation for auditing 2D AutoCAD ASCII DXF files before laser cutting, waterjet, or CNC plasma quoting.

Computes exact **cut path length** (including `LWPOLYLINE` group-code `42` bulge arcs and Cox–de Boor `SPLINE` sampling), **outer vs. inner contour classification**, **pierce count**, **bounding box**, **duplicate overlapping segment removal**, **`$INSUNITS` unit-safety checks**, and **open-contour gap detection (`> 0.05 mm`)**—with zero npm runtime dependencies.

> **Want a full browser UI with visual blueprint inspection, OCS extrusion normals, `BLOCK`/`INSERT` expansion, W3C SVG2 parsing, and multi-material Fiber/CO2 quoting?**
> Try the live zero-upload interactive tools built on this architecture, or read the full engineering walkthrough:
> - **[LaserQuote Studio — Laser Cutting Cost Calculator](https://lasercuttingcostcalculator.com/)**
> - **[DXF Cut Length & Perimeter Calculator](https://lasercuttingcostcalculator.com/dxf-cut-length-calculator/)**
> - **[Dev.to Engineering Deep-Dive: Parsing AutoCAD DXF Cut Paths, Bulge Arcs, NURBS Splines & Open Loops in the Browser](https://dev.to/kaiyilu/parsing-autocad-dxf-cut-paths-bulge-arcs-nurbs-splines-open-loops-in-the-browser-zero-fh3)**

---

## Quick Start (Node.js 20+)

No `npm install` or build step is required.

```bash
git clone https://github.com/kaiyilu/dxf-cut-length-audit.git
cd dxf-cut-length-audit

# Run the deterministic verification suite
node test/run-test.mjs

# Audit the included 120×80 mm filleted bracket fixture (with sample 3 mm mild steel quote)
node bin/dxf-audit.mjs examples/bracket-sample.dxf --quote

# Audit the open-loop + duplicate-line defect fixture
node bin/dxf-audit.mjs examples/open-loop-defect.dxf
```

### Example CLI Output

```text
File:             bracket-sample.dxf
Detected Unit:    mm (scale to mm: ×1)
Can Quote:        YES
Bounding Box:     120.00 × 80.00 mm
Total Cut Length: 523.36 mm
  Outer Perimeter:382.83 mm
  Inner Cutouts:  140.53 mm
Pierce Count:     4 (4 closed, 0 open)
Duplicates Cut:   0

Sample Quote (Qty 10, 3 mm Mild Steel @ 3400 mm/min, $105/hr):
  Cycle Time/Part: 11.44 s (cut 9.24 s + pierce 2.20 s)
  Unit Price:      $4.80 (Line Total: $48.00)
```

---

## Programmatic Usage (ESM / TypeScript)

Both `src/dxf-audit.mjs` (+ `src/dxf-audit.d.ts` declarations) and canonical TypeScript `src/dxf-audit.ts` are included and verified bit-for-bit identical in `test/run-test.mjs`.

```ts
import fs from "node:fs";
import { auditDxf, estimateLaserCost } from "./src/dxf-audit.mjs";

const dxfText = fs.readFileSync("./examples/bracket-sample.dxf", "utf8");
const audit = auditDxf(dxfText, {
  fileName: "bracket-sample.dxf",
  unitOverride: "auto", // "auto" | "mm" | "in"
});

if (!audit.canQuote) {
  console.error("Blocked:", audit.blockingReasons);
} else {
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
  console.log({ cutLengthMm: audit.cutLengthMm, pierces: audit.pierceCount, quote });
}
```

---

## Algorithm Summary

1. **DXF Group-Code Pair Tokenizer (`tokenizeDxf`)**: Reads ASCII DXF `(groupCode, value)` line pairs across `HEADER` (`$INSUNITS`) and `ENTITIES`, skipping hidden (`60 = 1`) and paper-space (`67 = 1`) geometry.
2. **Fail-Closed `$INSUNITS` Safety Gate**: Maps standard Autodesk `$INSUNITS` codes (`1 = in × 25.4`, `4 = mm × 1.0`, `5 = cm × 10`, `6 = m × 1000`, etc.) and flags `$INSUNITS = 0` or omitted headers with `unitUncertain: true` / `canQuote: false` so imperial drawings are never silently misquoted by `25.4×`.
3. **Exact Analytical Arc & Bulge Math (`evaluateBulgeSegment`)**:
   - `CIRCLE`: exact $2\pi r$.
   - `ARC`: exact $r \cdot \Delta\theta$ respecting AutoCAD counter-clockwise angle wrap (`50` → `51`).
   - `LWPOLYLINE` / `POLYLINE` bulge (`42`): $\text{bulge} = \tan(\theta / 4)$, so included angle $\theta = 4 \arctan(|\text{bulge}|)$, radius $R = \frac{\text{chord}}{2 \sin(\theta / 2)}$, and exact arc length $L = R\theta$ (without chord-approximation shrinkage).
   - `SPLINE`: rational Cox–de Boor B-spline evaluation (`evaluateBSplinePoint`) with clamped uniform knot fallback.
4. **Deduplication & `0.05 mm` Open-Loop Graph Chaining**:
   - Removes stacked duplicate segments (same or reversed orientation) via spatial bucketing + mutual point-to-segment congruence (`<= 0.05 mm`).
   - Snaps endpoints within `0.05 mm`, contracts degree-2 chains, peels degree-1 open paths (`openContourCount`), and extracts cycles on the 2-core (`closedContourCount`).
   - Classifies closed loops as `outer` (even nesting depth) or `inner` (odd nesting depth) via point-in-polygon ray casting; every continuous contour counts as `1` laser pierce.
5. **Cent-Exact Cycle-Time & Quote Model (`estimateLaserCost`)**: Separates nested blank area (including kerf/nest gap + scrap %), linear cut time, per-pierce dwell time, pierce consumables, and setup amortization while guaranteeing `quotedUnitPrice * quantity === quotedLineTotal` to `$0.00`.

---

## Supported Entities vs. Full Web Workbench

| Capability | `dxf-cut-length-audit` (this repo) | [LaserQuote Studio](https://lasercuttingcostcalculator.com/) (Full Browser App) |
| :--- | :---: | :---: |
| `LINE`, `CIRCLE`, `ARC`, `LWPOLYLINE`, `POLYLINE`, `SPLINE` | Yes | Yes |
| Exact group-code `42` bulge arcs | Yes | Yes |
| `$INSUNITS` unit-safety gate (`25.4×` guard) | Yes | Yes (codes `0..24`) |
| `0.05 mm` open-loop chaining & duplicate removal | Yes | Yes + visual red/cyan/emerald blueprint |
| `ELLIPSE`, `BLOCK`/`INSERT` arrays & OCS `210/220/230` normals | — | Yes |
| W3C SVG2 (`viewBox`, `<use>`, CSS visibility) | — | Yes |
| Multi-part RFQ batch quoting & Fiber/CO2 presets | Single-part helper | Yes (free single-part + CSV/PDF export) |

---

## License

MIT © 2026 David Shen / Kaiyi Lu ([LaserQuote Studio](https://lasercuttingcostcalculator.com/))
