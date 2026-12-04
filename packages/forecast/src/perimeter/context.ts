/**
 * The shared per-cycle context: built once per cycle in the worker, passed by reference to every PointPerimeter.
 * Everything that does not depend on the site happens here: field decoding, the SPR 6-min mean, footprints,
 * motion spread and realizations, GLM and gust attribution, confirmations and CAP supersession.
 */
import { f16bits } from './f16.ts';
import {
    absentField,
    fieldView,
    latLonGrid,
    scanCells,
    U8_MISSING,
    type FieldEncoding,
    type FieldInput,
    type FieldView,
    type LatLonGridSpec,
} from './field.ts';
import {
    convexHull,
    dilate,
    haversineKm,
    localFrame,
    localPolygon,
    pointInPolygon,
    ringToLocal,
    type LocalPolygon,
} from './geometry.ts';
import { validatePolicy, type Policy } from './policy.ts';
import { fnv1a32, gaussian, xoshiro128ss } from './prng.ts';
import type {
    AbiTriggers,
    Confirmation,
    ConvectiveSub,
    CycleContext,
    EpochMs,
    FeedInputs,
    FeedName,
    FeedStatus,
    Footprint,
    GaugeObs,
    GlmGroup,
    GustReport,
    Lsr,
    NwsProduct,
    ProbSevere,
    RrfsFieldName,
    RrfsSlice,
    Site,
    StormObject,
    StormObjectInput,
    TileSet,
} from './types.ts';

/** Stored encoding of every field the engines read (board section I). */
export const FIELDS = {
    refl: { kind: 'f16', unit: 'dBZ' },
    refl_m10: { kind: 'f16', unit: 'dBZ' },
    mesh: { kind: 'f16', unit: 'mm' },
    spr: { kind: 'f16', unit: 'mm/h' },
    spr_mean6: { kind: 'f16', unit: 'mm/h' },
    spt: { kind: 'u8', unit: 'category' },
    stormprob: { kind: 'f16', unit: 'percent' },
    azshear_track: { kind: 'f16', unit: '10⁻³ s⁻¹' },
    qpe_ffg_ref_1h: { kind: 'f16', unit: 'ratio' },
    qpe_ffg_ref_3h: { kind: 'f16', unit: 'ratio' },
    qpe_ffg_ref_6h: { kind: 'f16', unit: 'ratio' },
    flash_mus: { kind: 'f16', unit: 'm³ s⁻¹ km⁻²' },
} as const satisfies Record<string, FieldEncoding>;
export type FieldName = keyof typeof FIELDS;

export const FEED_NAMES: readonly FeedName[] = [
    'cap',
    'storm_objects',
    'probsevere',
    'stormprob',
    'mrms',
    'glm',
    'flash',
    'ffg',
    'usgs',
    'nwps',
    'rrfs',
    'abi',
    'surface_obs',
    'lsr',
    'spc_reports',
];

const MS_TO_KM_MIN = 0.06;
const MIN_MS = 60_000;
const RRFS_UNIT: FieldEncoding = { kind: 'f16', unit: 'native' };

function checkEncoding(name: string, input: FieldInput): void {
    const want = (FIELDS as Record<string, FieldEncoding>)[name];
    if (want && (want.kind !== input.encoding.kind || want.unit !== input.encoding.unit))
        throw new Error(
            `field ${name}: stored as ${input.encoding.kind} ${input.encoding.unit}, expected ${want.kind} ${want.unit}`,
        );
}

/** SPR 6-min mean of the frames, SPT-gated to liquid codes, computed in float64 and re-encoded once. */
function sprMean(
    frames: readonly FieldInput[],
    spt: FieldView,
    policy: Policy,
    cycleTime: number,
): FieldInput {
    const newest = frames[frames.length - 1];
    const views = frames.map((f, i) => fieldView(`spr${i}`, f, cycleTime));
    const liquid = new Set(policy.sptLiquidCodes);
    const tiles = newest.tiles.map((t) => {
        const data = new Uint16Array(t.rows * t.cols);
        for (let r = 0; r < t.rows; r++)
            for (let c = 0; c < t.cols; c++) {
                const row = t.row0 + r;
                const col = t.col0 + c;
                const code = spt.get(row, col);
                let sum = 0;
                for (const v of views) sum += v.get(row, col);
                const value =
                    Number.isNaN(sum) || Number.isNaN(code) ? NaN : liquid.has(code) ? sum / views.length : 0;
                data[r * t.cols + c] = f16bits(value);
            }
        return { row0: t.row0, col0: t.col0, rows: t.rows, cols: t.cols, data };
    });
    return {
        grid: newest.grid,
        encoding: FIELDS.spr_mean6,
        validTime: Math.min(...frames.map((f) => f.validTime), cycleTime - spt.ageS * 1000),
        tiles,
    };
}

/** Track standard error of the motion (m/s): larger axis SE of a least-squares fit over the last centroids. */
function trackSeMs(input: StormObjectInput, policy: Policy): number | null {
    const pts = input.track.slice(-policy.trackFitScans);
    if (pts.length < policy.minTrackScans) return null;
    const frame = localFrame(input.lat, input.lon);
    const t = pts.map((p) => (p.time - pts[0].time) / 1000);
    const xy = pts.map((p) => frame.toXY(p.lat, p.lon));
    const n = pts.length;
    const tMean = t.reduce((a, b) => a + b, 0) / n;
    const sxx = t.reduce((a, b) => a + (b - tMean) ** 2, 0);
    if (sxx === 0 || n < 3) return null;
    let worst = 0;
    for (const axis of [0, 1]) {
        const v = xy.map((p) => p[axis]);
        const vMean = v.reduce((a, b) => a + b, 0) / n;
        const slope = t.reduce((a, ti, i) => a + (ti - tMean) * (v[i] - vMean), 0) / sxx;
        const ssr = t.reduce((a, ti, i) => a + (v[i] - (vMean + slope * (ti - tMean))) ** 2, 0);
        worst = Math.max(worst, Math.sqrt(ssr / (n - 2) / sxx) * 1000); // km/s -> m/s
    }
    return worst;
}

/** Hull of the cells (as squares) in `poly` whose value passes `keep`; null if none. */
function cellHull(view: FieldView, poly: LocalPolygon, keep: (v: number) => boolean): LocalPolygon | null {
    const pts: number[] = [];
    let half = 0;
    scanCells(view, poly, (v, row, col, x, y) => {
        if (!keep(v)) return;
        if (half === 0) {
            const [lat1, lon1] = view.grid.center(row + 1, col + 1);
            const [x1, y1] = poly.frame.toXY(lat1, lon1);
            half = Math.max(Math.abs(x1 - x), Math.abs(y1 - y)) / 2;
        }
        pts.push(x - half, y - half, x + half, y - half, x + half, y + half, x - half, y + half);
    });
    return pts.length ? localPolygon(poly.frame, convexHull(pts)) : null;
}

function searchRadiusKm(
    maxRadiusKm: number,
    speedKmMin: number,
    sigmaVKmMin: number,
    policy: Policy,
): number {
    return (
        policy.siteBufferKm +
        maxRadiusKm +
        policy.outflowLeadKm +
        (speedKmMin + policy.envelopeSigma * sigmaVKmMin) * policy.horizonMin
    );
}

function realizations(
    lineageRoot: string,
    cycleTime: number,
    sigmaVKmMin: number,
    policy: Policy,
): Float64Array {
    const seed = fnv1a32(`${lineageRoot}|${new Date(cycleTime).toISOString()}`);
    const normal = gaussian(xoshiro128ss(seed));
    const out = new Float64Array(policy.nRealizations * 4);
    for (let i = 0; i < out.length; i += 4) {
        out[i] = policy.sigma0Km * normal();
        out[i + 1] = policy.sigma0Km * normal();
        out[i + 2] = sigmaVKmMin * normal();
        out[i + 3] = sigmaVKmMin * normal();
    }
    return out;
}

interface Built {
    object: Omit<StormObject, 'confirmed'>;
    hull: LocalPolygon;
}

function buildObject(
    input: StormObjectInput,
    field: (name: FieldName) => FieldView,
    probSevere: ProbSevere | null,
    sites: readonly Site[],
    cycleTime: number,
    policy: Policy,
): Built | null {
    const frame = localFrame(input.lat, input.lon);
    const polygon = ringToLocal(frame, input.polygon);
    const hull = localPolygon(frame, convexHull(polygon.xy));
    let maxRadiusKm = 0;
    for (let i = 0; i < polygon.xy.length; i += 2)
        maxRadiusKm = Math.max(maxRadiusKm, Math.hypot(polygon.xy[i], polygon.xy[i + 1]));
    const se = trackSeMs(input, policy);
    const sigmaVMs = se === null ? policy.sigmaVPriorMs : Math.max(se, policy.sigmaVFloorMs);
    const uKmMin = input.uMs * MS_TO_KM_MIN;
    const vKmMin = input.vMs * MS_TO_KM_MIN;
    const sigmaVKmMin = sigmaVMs * MS_TO_KM_MIN;
    const reach = searchRadiusKm(maxRadiusKm, Math.hypot(uKmMin, vKmMin), sigmaVKmMin, policy);
    if (sites.length && !sites.some((s) => haversineKm(s.lat, s.lon, input.lat, input.lon) <= reach))
        return null;

    const core = cellHull(field('refl'), polygon, (v) => v >= policy.coreDbz);
    const fallback: Footprint = core ? { source: 'core', poly: core } : { source: 'polygon', poly: hull };
    const mesh = cellHull(field('mesh'), polygon, (v) => v >= policy.meshHailMm);
    const rotation = cellHull(field('azshear_track'), polygon, (v) => v >= policy.rotationAzShear);
    const rain = cellHull(field('spr_mean6'), polygon, (v) => v > policy.rainHeavyMmH);
    const hailParts = [
        cellHull(field('spt'), polygon, (code) => code === policy.sptHailCode),
        cellHull(field('mesh'), polygon, (v) => v > policy.hailMeshMinMm),
    ].filter((p): p is LocalPolygon => p !== null);
    const hailPossible = hailParts.length
        ? localPolygon(frame, convexHull(Float64Array.from(hailParts.flatMap((p) => [...p.xy]))))
        : null;

    return {
        hull,
        object: {
            id: input.id,
            lineageRoot: input.lineageRoot,
            lat: input.lat,
            lon: input.lon,
            polygon: input.polygon,
            uKmMin,
            vKmMin,
            trackScans: input.track.length,
            sigmaVKmMin,
            maxRadiusKm,
            frame,
            probSevere,
            footprints: {
                hail: mesh ? { source: 'mesh', poly: mesh } : fallback,
                wind: { source: 'outflow', poly: dilate(hull, policy.outflowLeadKm) },
                tornado: rotation ? { source: 'rotation', poly: rotation } : fallback,
                rain: rain ? { source: 'rain', poly: rain } : null,
                hailPossible: hailPossible ? { source: 'hail_possible', poly: hailPossible } : null,
            },
            realizations: realizations(input.lineageRoot, cycleTime, sigmaVKmMin, policy),
        },
    };
}

/** The object whose dilated polygon holds the point, nearest centroid first; null if none. */
function attribute(
    lat: number,
    lon: number,
    polys: readonly { id: string; poly: LocalPolygon }[],
): string | null {
    let best: string | null = null;
    let bestKm = Infinity;
    for (const { id, poly } of polys) {
        const [x, y] = poly.frame.toXY(lat, lon);
        if (!pointInPolygon(poly, x, y, true)) continue;
        const d = Math.hypot(x, y);
        if (d < bestKm) {
            bestKm = d;
            best = id;
        }
    }
    return best;
}

const INACTIVE_ACTIONS = new Set(['CAN', 'EXP', 'UPG']);

/** Active products only: cancelled, expired and upgraded-away entries dropped, the latest per VTEC key kept. */
function resolveNws(products: readonly NwsProduct[], cycleTime: number): NwsProduct[] {
    const byKey = new Map<string, NwsProduct>();
    for (const p of products) {
        if (INACTIVE_ACTIONS.has(p.action) || p.expires <= cycleTime) byKey.delete(p.key);
        else byKey.set(p.key, p);
    }
    return [...byKey.values()];
}

function confirmations(
    obj: Omit<StormObject, 'confirmed'>,
    lsrs: readonly Lsr[],
    gusts: readonly GustReport[],
    nws: readonly NwsProduct[],
    since: EpochMs,
    policy: Policy,
): Record<ConvectiveSub, Confirmation | null> {
    const out: Record<ConvectiveSub, Confirmation | null> = { hail: null, wind: null, tornado: null };
    const set = (sub: ConvectiveSub, c: Confirmation) => {
        if (!out[sub] || out[sub].time < c.time) out[sub] = c;
    };
    for (const r of lsrs)
        if (
            r.objectId === obj.id &&
            r.time >= since &&
            (r.type === 'hail' || r.type === 'wind' || r.type === 'tornado')
        )
            set(r.type, {
                by: 'lsr',
                time: r.time,
                detail: `${r.type} LSR${r.magnitude === null ? '' : ` ${r.magnitude}`}`,
            });
    for (const g of gusts)
        if (g.objectId === obj.id && g.time >= since && g.gustKt >= policy.gustSevereKt)
            set('wind', { by: 'gust', time: g.time, detail: `${g.stationId} ${g.gustKt} kt` });
    for (const p of nws) {
        if (!p.polygon) continue;
        const poly = ringToLocal(obj.frame, p.polygon);
        if (!pointInPolygon(poly, 0, 0, true)) continue;
        const observed = (s: string | null) => s?.toUpperCase() === 'OBSERVED';
        if (observed(p.tornadoDetection))
            set('tornado', { by: 'nws', time: since, detail: `${p.key} tornado OBSERVED` });
        if (observed(p.hailThreat)) set('hail', { by: 'nws', time: since, detail: `${p.key} hail OBSERVED` });
        if (observed(p.windThreat)) set('wind', { by: 'nws', time: since, detail: `${p.key} wind OBSERVED` });
    }
    return out;
}

/** Builds the shared context for one cycle. `sites` bounds the work: objects that can reach none are dropped. */
export function buildCycleContext(
    tiles: TileSet,
    feeds: FeedInputs,
    sites: readonly Site[],
    policy: Policy,
): CycleContext {
    const cycleTime = feeds.cycleTime;
    const views = new Map<string, FieldView>();
    for (const [name, input] of Object.entries(tiles.fields)) {
        checkEncoding(name, input);
        views.set(name, fieldView(name, input, cycleTime));
    }
    const field = (name: string): FieldView =>
        views.get(name) ?? absentField(name, (FIELDS as Record<string, FieldEncoding>)[name] ?? RRFS_UNIT);
    if (!views.has('spr_mean6') && tiles.sprFrames.length >= policy.rainFrames && views.has('spt')) {
        const frames = tiles.sprFrames.slice(-policy.rainFrames);
        for (const f of frames) checkEncoding('spr', f);
        views.set(
            'spr_mean6',
            fieldView('spr_mean6', sprMean(frames, field('spt'), policy, cycleTime), cycleTime),
        );
    }

    const feedStatus: Record<string, FeedStatus> = {};
    for (const name of FEED_NAMES) feedStatus[name] = { ageS: feeds.ages[name] ?? Infinity };

    const built = feeds.objects
        .map((o) => buildObject(o, field, feeds.probSevere[o.id] ?? null, sites, cycleTime, policy))
        .filter((b): b is Built => b !== null);
    const leadPolys = built.map((b) => ({ id: b.object.id, poly: b.object.footprints.wind.poly }));
    const glmPolys = built.map((b) => ({ id: b.object.id, poly: dilate(b.hull, policy.glmAssignDilateKm) }));

    const glm: GlmGroup[] = feeds.glm.map((g) => ({ ...g, objectId: attribute(g.lat, g.lon, glmPolys) }));
    const gusts: GustReport[] = feeds.gusts.map((g) => ({
        ...g,
        objectId: attribute(g.lat, g.lon, leadPolys),
    }));
    const lsrs: Lsr[] = feeds.lsrs.map((r) => ({ ...r, objectId: attribute(r.lat, r.lon, leadPolys) }));
    const nws = resolveNws(feeds.nws, cycleTime);
    const since = cycleTime - policy.confirmationMaxAgeMin * MIN_MS;
    const objects: StormObject[] = built.map((b) => ({
        ...b.object,
        confirmed: confirmations(b.object, lsrs, gusts, nws, since, policy),
    }));

    let rrfs: RrfsSlice | null = null;
    if (feeds.rrfs)
        rrfs = {
            frames: feeds.rrfs.frames.map((f) => {
                const fields = {} as Record<RrfsFieldName, FieldView>;
                for (const [name, input] of Object.entries(f.fields) as [RrfsFieldName, FieldInput][])
                    fields[name] = fieldView(name, input, cycleTime);
                return { validTime: f.validTime, fields };
            }),
        };

    return {
        cycleTime,
        feeds: feedStatus,
        field,
        objects,
        glm: { groups: glm },
        gauges: feeds.gauges,
        nws,
        gusts,
        lsrs,
        rrfs,
        abi: feeds.abi,
    };
}

/** Plain-array inputs for tests: decoded values over one lat/lon grid, NaN = missing. */
export interface TestParts {
    readonly cycleTime: EpochMs;
    readonly grid: LatLonGridSpec;
    readonly fields?: Readonly<Record<string, ArrayLike<number>>>;
    /** Age of each field's oldest input frame, s; default 0. */
    readonly fieldAgesS?: Readonly<Record<string, number>>;
    /** SPR frames, newest last. */
    readonly sprFrames?: readonly ArrayLike<number>[];
    /** Feed ages, s; every feed defaults to 0 (fresh). */
    readonly ages?: Readonly<Partial<Record<FeedName, number>>>;
    readonly objects?: readonly StormObjectInput[];
    readonly probSevere?: Readonly<Record<string, ProbSevere>>;
    readonly glm?: readonly Omit<GlmGroup, 'objectId'>[];
    readonly gauges?: Readonly<Record<string, GaugeObs>>;
    readonly nws?: readonly NwsProduct[];
    readonly gusts?: readonly Omit<GustReport, 'objectId'>[];
    readonly lsrs?: readonly Omit<Lsr, 'objectId'>[];
    readonly rrfs?:
        | readonly {
              readonly validTime: EpochMs;
              readonly fields: Readonly<Partial<Record<RrfsFieldName, ArrayLike<number>>>>;
          }[]
        | null;
    readonly abi?: AbiTriggers | null;
    readonly sites?: readonly Site[];
    /** Default: validatePolicy(). */
    readonly policy?: Policy;
}

/** Builds a small context from plain arrays through the same path as buildCycleContext. */
export function contextFromArrays(parts: TestParts): CycleContext {
    const policy = parts.policy ?? validatePolicy();
    const grid = latLonGrid(parts.grid);
    const size = parts.grid.rows * parts.grid.cols;
    const encode = (name: string, values: ArrayLike<number>, validTime: number): FieldInput => {
        if (values.length !== size)
            throw new Error(`field ${name}: ${values.length} values for a ${size}-cell grid`);
        const encoding = (FIELDS as Record<string, FieldEncoding>)[name] ?? RRFS_UNIT;
        const data =
            encoding.kind === 'u8'
                ? Uint8Array.from(values, (v) => (Number.isNaN(v) ? U8_MISSING : v))
                : Uint16Array.from(values, (v) => f16bits(v));
        return {
            grid,
            encoding,
            validTime,
            tiles: [{ row0: 0, col0: 0, rows: parts.grid.rows, cols: parts.grid.cols, data }],
        };
    };
    const at = (name: string) => parts.cycleTime - (parts.fieldAgesS?.[name] ?? 0) * 1000;
    const fields: Record<string, FieldInput> = {};
    for (const [name, values] of Object.entries(parts.fields ?? {}))
        fields[name] = encode(name, values, at(name));
    const sprFrames = (parts.sprFrames ?? []).map((values) => encode('spr', values, at('spr')));
    const ages: Partial<Record<FeedName, number>> = {};
    for (const name of FEED_NAMES) ages[name] = parts.ages?.[name] ?? 0;
    const rrfs = parts.rrfs
        ? {
              frames: parts.rrfs.map((f) => {
                  const out = {} as Record<RrfsFieldName, FieldInput>;
                  for (const [name, values] of Object.entries(f.fields) as [
                      RrfsFieldName,
                      ArrayLike<number>,
                  ][])
                      out[name] = encode(name, values, f.validTime);
                  return { validTime: f.validTime, fields: out };
              }),
          }
        : null;
    return buildCycleContext(
        { fields, sprFrames },
        {
            cycleTime: parts.cycleTime,
            ages,
            objects: parts.objects ?? [],
            probSevere: parts.probSevere ?? {},
            glm: parts.glm ?? [],
            gauges: parts.gauges ?? {},
            nws: parts.nws ?? [],
            gusts: parts.gusts ?? [],
            lsrs: parts.lsrs ?? [],
            rrfs,
            abi: parts.abi ?? null,
        },
        parts.sites ?? [],
        policy,
    );
}
