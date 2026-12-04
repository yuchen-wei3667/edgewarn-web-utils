# Forecast: point perimeter threat

`@edgewarn/web-utils/forecast` scores the threat to one site per cycle, as designed on the
"EdgeWARN Perimeter Threat Algorithm" board (sections A–J). Hazards: convective (hail, wind, tornado),
lightning, flash flood, rain and sub-severe nuisance, and convective initiation. Levels run from
0 Clear to 4 Emergency; `null` is UNKNOWN.

## Use

One `CycleContext` per cycle, shared read-only by every site; one `PointPerimeter` per site per cycle.

```ts
import { buildCycleContext, PointPerimeter, resumeOrFresh, validatePolicy } from '@edgewarn/web-utils/forecast';

const policy = validatePolicy(); // thresholds.ts values, checked and float16-rounded
const ctx = buildCycleContext(tiles, feeds, sites, policy);
for (const site of sites) {
    const prev = resumeOrFresh(await idb.get(site.siteId), ctx.cycleTime, policy);
    const { threat, next, records } = new PointPerimeter(site, ctx, prev, policy).evaluate();
    await idb.put(site.siteId, next); // PerimeterState is plain JSON
    postMessage(threat);
    uploadQueue.push(records); // Stage 6 verification log
}
```

The worker, IndexedDB and the upload queue belong to the app. `contextFromArrays(parts)` builds a
small context from plain arrays through the same path, for tests.

## Inputs

- `TileSet`: fields as Core serves them, float16 tiles (SPT 8-bit) on a `GridIndexer`, each in
  the stored unit listed in `FIELDS` (a different unit throws). The three latest SPR frames become
  the SPT-gated 6-min mean `spr_mean6`, stamped with the age of its oldest frame.
- `FeedInputs`: feed ages, storm objects with centroid tracks, ProbSevere, GLM groups, gauges,
  parsed CAP products, surface gusts, LSRs, RRFS frames and ABI cumulus triggers.

## Choices the board leaves open

- Critical and optional feeds per hazard: convective needs storm objects and MRMS; lightning GLM;
  flash flood MRMS and FFG; nuisance MRMS; initiation RRFS. ABI counts only in daytime.
- `PerimeterState.coneExit` holds 0 while a lineage is still in the cone, then its exit time.
- `PerimeterState.downgradeSince` is the clock for the 20-min forecast-tier downgrade hold.
- Footprints are convex hulls of their cells, and dilation is exact for the hull.
- Flood levels drop only when the gauge, MUS and basin-rain clear rules all hold.
- Only a regular lat/lon grid ships; GOES fixed grid and RRFS Lambert fit the `GridIndexer` interface.
