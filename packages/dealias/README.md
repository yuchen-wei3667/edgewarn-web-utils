# @edgewarn/web-utils: dealias

Velocity dealiasing for one NEXRAD Level II sweep. Portable ESM with no runtime dependencies; no network,
workers or rendering.

```ts
import { CutAssembler, NexradDecoder } from '@edgewarn/web-utils/nexrad';
import { dealiasCut } from '@edgewarn/web-utils/dealias';

const assembler = new CutAssembler('VEL', 2); // 0.5° Doppler cut in most VCPs
const decoder = new NexradDecoder((radial) => assembler.accept(radial));
decoder.push(volumeBytes);
decoder.finish();

const field = assembler.snapshot();
const { velocity, folds } = dealiasCut(field); // m/s, rows in the order of field.azimuths
```

## API

- `dealiasCut(field)` takes a `VEL` `CutField` carrying `nyquistMps`, which Level II cuts do. Level III
  velocity is already dealiased and is rejected. Range-folded and missing gates are `NaN`.
- `dealiasSweep(input)` takes plain arrays: `velocity` (rows × gates, m/s, `NaN` = missing), `nyquist` per row,
  `wrap` for a full circle and optionally `azimuths`. Rows must be in azimuth order. Pass `azimuths` when you have
  them: without them the background wind is taken as calm.
- Both return `velocity`, `folds` (velocity = input + 2 · folds · Nyquist), `regions` and `groups`.

Both are synchronous. In Node on a desktop CPU a warm call on a 720 × 1192 sweep takes roughly 30–110 ms and adds
30–40 MB to the process at its peak. Call them from a worker where the main thread must stay responsive.

## Method

A uniform wind is fitted to the folded velocities themselves (folding does not change their phase, so no fold has to
be decided first) and subtracted. What is left is segmented into regions of similar velocity, which are merged along
their boundaries by a vote on the integer fold; a gate pair whose step is close to the Nyquist velocity, and so could
belong to either fold, counts little. Two echoes that touch at only a few gates and would end up more than half a
fold apart are not merged there. The echo covering the most azimuths is placed against the fitted wind, and the
others against the echoes already placed, nearest gates counting most.

## Mesocyclones and tornadic shear

Dealiasing only adds whole folds to single gates; it never smooths or filters velocities. A couplet can still come
out wrong: where the true step between adjacent gates is close to 2 × Nyquist, the folded values look continuous,
and one side of the couplet may stay folded. Around the strong couplets tested, about 9 in 10 aliased gates got the
radar processor's fold, against more than 99 in 100 over whole sweeps; some of the difference is the processor's own
errors. Check raw velocity before relying on a couplet's strength or absence.

## Limits

- One sweep at a time: no continuity with other tilts or the previous volume.
- The background wind is one uniform vector. When little of the sweep has echo, or the flow is far from uniform, a
  detached echo can come out off by a fold.
- Very low Nyquist cuts such as VCP 31 (about 11.6 m/s) are less reliable in strong wind: the two tested sweeps had
  95% and 97% of gates right, and small changes to the algorithm moved whole echoes in them by a fold.
- Accuracy has been measured against the radar processor's dealiased Level III velocity, not against ground
  truth.
