import { decodeGrib2ToLevels, HALF_NAN, type LevelGrid, type ModelGrid } from '@edgewarn/web-utils/grib2';
import { componentAlias, composeTransforms } from '../catalog.ts';
import type { ModelSelector } from '../configs/types.ts';
import type { ModelFieldRead } from '../field.ts';
import { projectionFor, type GridProjection } from '../projection/index.ts';
import { ModelHttpError, ModelMissing } from './errors.ts';
import type { SourceAdapter, SourceContext, SourceReadRequest } from './types.ts';

/** ECCC's GeoMet OGC endpoint. It answers `Access-Control-Allow-Origin: *`, so a browser reads it directly. */
const GEOMET_WCS = 'https://geo.weather.gc.ca/geomet';

/** In a coverage id, the hours of a `window` selector's accumulation (`RDPS_10km_Precip-Accum{h}h`). */
const WINDOW_TOKEN = '{h}';
/** Accumulation windows GeoMet publishes, in hours. */
const WINDOW_HOURS: ReadonlySet<number> = new Set([1, 3, 6, 12, 24]);
/** GeoMet answers a coverage it lacks for that run or time with HTTP 200 and an XML exception, not a 404. */
const MISSING_CODES = /code="(NoMatch|InvalidLayersParameter|InvalidParameterValue)"/;
/** Cell-index maps kept (one per model, level and GeoMet grid); HRDPS's finest is 13 MB. */
const INDEX_MAP_ENTRIES = 4;

const indexMaps = new Map<string, Int32Array>();
const declaredProjections = new Map<string, GridProjection>();

const isoOf = (ms: number) => new Date(ms).toISOString().slice(0, 19) + 'Z';

/**
 * One coverage at one valid time of one run, as GRIB2. GeoMet reprojects GEM's rotated grids onto regular lat/lon and,
 * left alone, returns as many cells as the native grid has; `size` asks for fewer, so a coarse level downloads
 * a quarter or a sixteenth of the bytes. The request carries no custom header, so a browser sends no preflight.
 */
export function geometCoverageUrl(
    coverageId: string,
    initMs: number,
    validMs: number,
    size?: { nx: number; ny: number },
): string {
    const params = new URLSearchParams({
        service: 'WCS',
        version: '2.0.1',
        request: 'GetCoverage',
        coverageId,
        format: 'application/x-grib2',
        DIM_REFERENCE_TIME: isoOf(initMs),
        TIME: isoOf(validMs),
    });
    if (size) params.set('SCALESIZE', `long(${size.nx}),lat(${size.ny})`);
    return `${GEOMET_WCS}?${params}`;
}

const isGrib = (b: Uint8Array) =>
    b.length >= 4 && b[0] === 0x47 && b[1] === 0x52 && b[2] === 0x49 && b[3] === 0x42;

async function fetchCoverage(
    url: string,
    coverageId: string,
    ctx: SourceContext,
): Promise<{ bytes: Uint8Array; fetched: number }> {
    const { fetcher, signal, priority } = ctx;
    const hit = await fetcher.opts.cache.get(url);
    if (hit) return { bytes: hit, fetched: 0 };
    ctx.check();
    const res = await fetcher.slot(() => (fetcher.opts.fetch ?? fetch)(url, { signal }), priority);
    if (!res.ok) throw new ModelHttpError(res.status, url);
    const bytes = new Uint8Array(await res.arrayBuffer());
    ctx.check();
    fetcher.stats.requests++;
    fetcher.stats.bytesFetched += bytes.length;
    if (!isGrib(bytes)) {
        const text = new TextDecoder().decode(bytes.subarray(0, 2048));
        if (MISSING_CODES.test(text))
            throw new ModelMissing(`GeoMet has no ${coverageId} for this run and time`);
        throw new Error(`GeoMet answered ${coverageId} with something other than GRIB2`);
    }
    await fetcher.opts.cache.put(url, bytes, signal, priority);
    return { bytes, fetched: bytes.length };
}

/** The message's run: the section 1 reference time, ms since the epoch. */
function referenceMs(msg: Uint8Array): number {
    const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
    const p = 16;
    if (msg.length < p + 21 || msg[p + 4] !== 1)
        throw new Error('GeoMet GRIB2 message does not start with section 1');
    return Date.UTC(
        view.getUint16(p + 12),
        msg[p + 14] - 1,
        msg[p + 15],
        msg[p + 16],
        msg[p + 17],
        msg[p + 18],
    );
}

function declaredProjection(req: SourceReadRequest): GridProjection {
    let proj = declaredProjections.get(req.dataset.id);
    if (!proj) declaredProjections.set(req.dataset.id, (proj = projectionFor(req.dataset.grid)));
    return proj;
}

/**
 * For each cell of the requested level of the declared grid, the index of the GeoMet cell holding its centre (-1 when
 * off GeoMet's grid). A level-`f` cell stands for an `f` x `f` block of native cells, so its centre is the block's.
 * Nearest neighbour: GeoMet already resampled the native grid once, and a second smoothing would blur it further.
 */
function indexMap(req: SourceReadRequest, factor: number, source: ModelGrid): Int32Array {
    const sourceProj = projectionFor(source);
    const key = `${req.dataset.id}|${factor}|${sourceProj.key}`;
    const kept = indexMaps.get(key);
    if (kept) {
        indexMaps.delete(key);
        indexMaps.set(key, kept);
        return kept;
    }
    const declared = declaredProjection(req);
    const { nx, ny } = req.dataset.grid;
    const lnx = Math.ceil(nx / factor),
        lny = Math.ceil(ny / factor);
    const half = (factor - 1) / 2;
    const wraps = source.projection === 'latlon' && Math.abs(source.nx * source.dlon - 360) < 1e-3;
    const map = new Int32Array(lnx * lny);
    for (let r = 0; r < lny; r++) {
        const j = Math.min(r * factor + half, ny - 1);
        for (let c = 0; c < lnx; c++) {
            const i = Math.min(c * factor + half, nx - 1);
            const [lat, lon] = declared.inverse(i, j);
            const [si, sj] = sourceProj.forward(lat, lon);
            let ci = Math.round(si);
            const cj = Math.round(sj);
            if (wraps) ci = ((ci % source.nx) + source.nx) % source.nx;
            map[r * lnx + c] =
                ci >= 0 && ci < source.nx && cj >= 0 && cj < source.ny ? cj * source.nx + ci : -1;
        }
    }
    indexMaps.set(key, map);
    while (indexMaps.size > INDEX_MAP_ENTRIES) indexMaps.delete(indexMaps.keys().next().value!);
    return map;
}

/** The accumulation window of a `window` selector, in hours: its own length, or the gap since the previous step. */
function windowHours(req: SourceReadRequest, sel: ModelSelector): number {
    if (sel.windowMinutes) return sel.windowMinutes / 60;
    const steps = req.dataset.stepsFor(new Date(req.initMs).getUTCHours());
    const at = steps.indexOf(req.minutes);
    return at > 0 ? (req.minutes - steps[at - 1]) / 60 : 0;
}

/** The coverage id a selector reads, or null when GeoMet publishes none for its window. */
function coverageIdFor(req: SourceReadRequest, sel: ModelSelector, template: string): string | null {
    if (!template.includes(WINDOW_TOKEN)) return template;
    const hours = sel.timing === 'window' ? windowHours(req, sel) : 0;
    return WINDOW_HOURS.has(hours) ? template.replace(WINDOW_TOKEN, String(hours)) : null;
}

async function readSelector(
    req: SourceReadRequest,
    sel: ModelSelector,
    ctx: SourceContext,
): Promise<{ level: LevelGrid; read: ModelFieldRead; fetched: number }> {
    const alias = componentAlias(req.dataset, sel);
    if (!alias)
        throw new Error(`${req.dataset.label} names no GeoMet coverage for ${sel.variable} at ${sel.level}`);
    if (sel.timing !== 'instant' && req.minutes <= 0)
        throw new ModelMissing('An accumulation has no value at the analysis');
    const coverageId = coverageIdFor(req, sel, alias.variable);
    if (!coverageId) throw new ModelMissing(`GeoMet publishes no ${sel.variable} for this window`);
    const factor = req.dataset.factors[req.level];
    const { nx, ny } = req.dataset.grid;
    const lnx = Math.ceil(nx / factor),
        lny = Math.ceil(ny / factor);
    const url = geometCoverageUrl(
        coverageId,
        req.initMs,
        req.initMs + req.minutes * 60_000,
        factor > 1 ? { nx: lnx, ny: lny } : undefined,
    );
    const { bytes, fetched } = await fetchCoverage(url, coverageId, ctx);
    // Asked for a run it no longer keeps, GeoMet silently answers with another one.
    if (referenceMs(bytes) !== req.initMs)
        throw new ModelMissing(`GeoMet no longer holds the ${isoOf(req.initMs)} run of ${coverageId}`);
    const { grid, levels } = decodeGrib2ToLevels(bytes, {
        levels: [0],
        factors: [1],
        transform: composeTransforms(alias.transform, sel.transform),
        validMax: sel.validMax,
    });
    const source = levels[0].data;
    const map = indexMap(req, factor, grid);
    const data = new Uint16Array(map.length);
    for (let k = 0; k < map.length; k++) data[k] = map[k] < 0 ? HALF_NAN : source[map[k]];
    return {
        level: { level: req.level, factor, nx: lnx, ny: lny, data },
        read: { url, start: 0, end: null },
        fetched,
    };
}

/**
 * The GeoMet half of a dataset: each selector is one coverage (its component alias's `variable`), sampled onto the
 * declared grid at the requested level, so it combines with inputs another source read.
 */
export const geometAdapter: SourceAdapter = {
    async readInputs(req, ctx) {
        const reads = await Promise.all(req.selectors.map((sel) => readSelector(req, sel, ctx)));
        return {
            grid: req.dataset.grid,
            levels: reads.map((r) => r.level),
            reads: reads.map((r) => r.read),
            fetched: reads.reduce((sum, r) => sum + r.fetched, 0),
        };
    },
};
