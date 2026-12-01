import { pointInGeometry } from '../geo/point-in-polygon.ts';
import { parseIemTime } from './clients/iem-products.ts';
import type { StormBasedWarning } from './clients/iem-products.ts';
import type { LSRFeature, SPCStormReportFeature } from './clients/types.ts';
import type { TimeRange } from '../time/listing.ts';

/**
 * Queries over storm reports and warning polygons, with no requests: which reports fall inside an area
 * or a time window, which warnings were in effect at a place and time, and how a set of warnings verified
 * against the reports (hits, lead times, unwarned reports). Reports from IEM's local storm reports and
 * from SPC's daily lists are first brought to one shape.
 */

export type StormReportKind = 'tornado' | 'hail' | 'wind' | 'flood' | 'other';

export interface StormReport {
    id: string;
    kind: StormReportKind;
    /** The source's own type text (`TSTM WND GST`, `HAIL`, `Tornado`). */
    typeText: string;
    timeMs: number;
    lat: number;
    lon: number;
    /** Hail size, inches. */
    hailIn: number | null;
    /** Measured or estimated gust, knots. */
    windKt: number | null;
    /** Wind damage reported without a speed. */
    damage: boolean;
    /** Where the report came from (`Trained Spotter`, `SPC`). */
    source: string;
    remark: string | null;
}

const KT_PER_MPH = 0.868976;

/** IEM local storm report type codes. */
const LSR_KIND: Record<string, StormReportKind> = {
    T: 'tornado',
    C: 'tornado', // funnel cloud
    W: 'tornado', // waterspout
    H: 'hail',
    G: 'wind', // thunderstorm wind gust
    D: 'wind', // thunderstorm wind damage
    M: 'wind', // marine thunderstorm wind
    N: 'wind', // non-thunderstorm wind gust
    O: 'wind', // non-thunderstorm wind damage
    F: 'flood', // flash flood
    E: 'flood', // flood
};

/** An IEM local storm report in the common shape; null when it has no time. */
export function lsrToReport(feature: LSRFeature): StormReport | null {
    const p = feature.properties;
    const timeMs = parseIemTime(p.valid);
    if (timeMs === null) return null;
    const code = p.type.trim().toUpperCase();
    let kind = LSR_KIND[code] ?? 'other';
    const text = p.typetext.toUpperCase();
    // Funnel clouds are not tornadoes for verification; keep them apart.
    if (code === 'C' || /FUNNEL/.test(text)) kind = 'other';
    const unit = (p.unit ?? '').toUpperCase();
    const mag = p.magf;
    const windKt =
        kind === 'wind' && mag !== null && mag > 0 ? (unit === 'MPH' ? mag * KT_PER_MPH : mag) : null;
    return {
        id: feature.id,
        kind,
        typeText: p.typetext,
        timeMs,
        lat: p.lat,
        lon: p.lon,
        hailIn: kind === 'hail' && mag !== null && mag > 0 ? mag : null,
        windKt,
        damage: kind === 'wind' && (code === 'D' || code === 'O' || /DMG|DAMAGE/.test(text)),
        source: p.source,
        remark: p.remark,
    };
}

/**
 * An SPC daily report in the common shape. SPC lists only `HHMM`, so `dayMs` gives the convective day:
 * any time on the calendar day the list is filed under. Times before 12 UTC belong to the next day.
 */
export function spcToReport(feature: SPCStormReportFeature, dayMs: number): StormReport | null {
    const p = feature.properties;
    const m = /^(\d{2})(\d{2})$/.exec(p.valid);
    if (!m || +m[1] > 23 || +m[2] > 59) return null;
    const day = new Date(dayMs);
    const base = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
    const timeMs = base + (+m[1] < 12 ? 86_400_000 : 0) + (+m[1] * 60 + +m[2]) * 60_000;
    const magnitude = Number.parseFloat(p.magnitude ?? '');
    return {
        id: feature.id,
        kind: p.reportType,
        typeText: p.reportTypeLabel,
        timeMs,
        lat: p.lat,
        lon: p.lon,
        hailIn: p.reportType === 'hail' && Number.isFinite(magnitude) ? magnitude : null,
        windKt: p.reportType === 'wind' && Number.isFinite(magnitude) ? magnitude * KT_PER_MPH : null,
        damage: p.reportType === 'wind' && !Number.isFinite(magnitude),
        source: 'SPC',
        remark: p.comments,
    };
}

/** A report severe by the NWS criteria: any tornado, hail of 1 inch or more, wind of 50 kt or more or wind damage. */
export function isSevereReport(r: StormReport): boolean {
    if (r.kind === 'tornado') return true;
    if (r.kind === 'hail') return (r.hailIn ?? 0) >= 1;
    if (r.kind === 'wind') return r.damage || (r.windKt ?? 0) >= 49.5;
    return false;
}

/** A GeoJSON area, `[lon, lat]` rings. */
export type QueryArea =
    | { type: 'Polygon'; coordinates: number[][][] }
    | { type: 'MultiPolygon'; coordinates: number[][][][] }
    | { west: number; south: number; east: number; north: number };

function inArea(area: QueryArea, lat: number, lon: number): boolean {
    if ('type' in area) return pointInGeometry(lat, lon, area as Parameters<typeof pointInGeometry>[2]);
    if (lat < area.south || lat > area.north) return false;
    return area.west <= area.east
        ? lon >= area.west && lon <= area.east
        : lon >= area.west || lon <= area.east;
}

export interface ReportFilter {
    area?: QueryArea;
    /** Start inclusive, end exclusive. */
    range?: TimeRange;
    kinds?: readonly StormReportKind[];
    /** Only reports meeting the severe criteria. */
    severeOnly?: boolean;
}

/** Reports matching every condition given, oldest first. */
export function filterReports(reports: readonly StormReport[], filter: ReportFilter): StormReport[] {
    return reports
        .filter(
            (r) =>
                (!filter.range || (r.timeMs >= filter.range.startMs && r.timeMs < filter.range.endMs)) &&
                (!filter.kinds || filter.kinds.includes(r.kind)) &&
                (!filter.severeOnly || isSevereReport(r)) &&
                (!filter.area || inArea(filter.area, r.lat, r.lon)),
        )
        .sort((a, b) => a.timeMs - b.timeMs);
}

/** When a warning polygon took and lost effect, falling back to the product's issue and expiry times. */
export function warningSpan(w: StormBasedWarning): { startMs: number; endMs: number } | null {
    const startMs = w.polygonBeginMs ?? w.issuedMs;
    const endMs = w.polygonEndMs ?? w.expiresMs;
    return startMs === null || endMs === null ? null : { startMs, endMs };
}

/** True when `lat`, `lon` lies in the warning's polygon. */
export function warningContains(w: StormBasedWarning, lat: number, lon: number): boolean {
    return pointInGeometry(lat, lon, { type: 'MultiPolygon', coordinates: w.coordinates } as Parameters<
        typeof pointInGeometry
    >[2]);
}

/** Warnings whose polygon held a place at a time (start inclusive, end exclusive), optionally of some phenomena. */
export function warningsAt(
    warnings: readonly StormBasedWarning[],
    lat: number,
    lon: number,
    timeMs: number,
    phenomena?: readonly string[],
): StormBasedWarning[] {
    return warnings.filter((w) => {
        if (phenomena && !phenomena.includes(w.phenomena)) return false;
        const span = warningSpan(w);
        return !!span && timeMs >= span.startMs && timeMs < span.endMs && warningContains(w, lat, lon);
    });
}

/** Which report kinds verify each warning type (tornado, severe thunderstorm, flash flood, marine). */
export const VERIFYING_KINDS: Readonly<Record<string, readonly StormReportKind[]>> = {
    TO: ['tornado'],
    SV: ['tornado', 'hail', 'wind'],
    FF: ['flood'],
    MA: ['tornado', 'hail', 'wind'],
};

export interface VerifyOptions {
    /** Minutes after a polygon ends that a report still counts (reports are often timed late). Default 0. */
    graceMinutes?: number;
    /** Count only reports meeting the severe criteria (floods always count). Default true. */
    severeOnly?: boolean;
}

export interface WarningVerification {
    warning: StormBasedWarning;
    /** Verifying reports inside the polygon while it was in effect, oldest first. */
    reports: StormReport[];
    verified: boolean;
    /** Minutes from the polygon's start to the first verifying report; null when unverified. */
    leadMinutes: number | null;
}

const counts = (r: StormReport, kinds: readonly StormReportKind[], severeOnly: boolean) =>
    kinds.includes(r.kind) && (!severeOnly || r.kind === 'flood' || isSevereReport(r));

/**
 * Each warning with the reports that verify it. Polygons of one VTEC event are judged separately, as
 * each is a forecast of its own; join them by `eventKey` to verify whole events.
 */
export function verifyWarnings(
    warnings: readonly StormBasedWarning[],
    reports: readonly StormReport[],
    opts: VerifyOptions = {},
): WarningVerification[] {
    const grace = (opts.graceMinutes ?? 0) * 60_000;
    const severeOnly = opts.severeOnly ?? true;
    const sorted = [...reports].sort((a, b) => a.timeMs - b.timeMs);
    return warnings.map((warning) => {
        const kinds = VERIFYING_KINDS[warning.phenomena] ?? [];
        const span = warningSpan(warning);
        const hits = span
            ? sorted.filter(
                  (r) =>
                      counts(r, kinds, severeOnly) &&
                      r.timeMs >= span.startMs &&
                      r.timeMs < span.endMs + grace &&
                      warningContains(warning, r.lat, r.lon),
              )
            : [];
        return {
            warning,
            reports: hits,
            verified: hits.length > 0,
            leadMinutes: hits.length && span ? Math.max(0, (hits[0].timeMs - span.startMs) / 60_000) : null,
        };
    });
}

/**
 * Severe reports that no warning of a verifying type covered at their place and time: the misses.
 * Floods are judged against flash flood warnings, the rest against tornado and severe thunderstorm ones.
 */
export function unwarnedReports(
    reports: readonly StormReport[],
    warnings: readonly StormBasedWarning[],
    opts: VerifyOptions = {},
): StormReport[] {
    const severeOnly = opts.severeOnly ?? true;
    const grace = (opts.graceMinutes ?? 0) * 60_000;
    return reports
        .filter((r) => r.kind !== 'other' && (!severeOnly || r.kind === 'flood' || isSevereReport(r)))
        .filter(
            (r) =>
                !warnings.some((w) => {
                    if (!(VERIFYING_KINDS[w.phenomena] ?? []).includes(r.kind)) return false;
                    const span = warningSpan(w);
                    return (
                        !!span &&
                        r.timeMs >= span.startMs &&
                        r.timeMs < span.endMs + grace &&
                        warningContains(w, r.lat, r.lon)
                    );
                }),
        )
        .sort((a, b) => a.timeMs - b.timeMs);
}

export interface VerificationSummary {
    warnings: number;
    verified: number;
    /** Share of warnings verified (1 - false alarm ratio); null with no warnings. */
    successRatio: number | null;
    /** Severe reports in total and how many fell in a warning. */
    reports: number;
    warned: number;
    /** Probability of detection: share of severe reports that were warned; null with no reports. */
    pod: number | null;
    /** Mean lead time of verified warnings, minutes. */
    meanLeadMinutes: number | null;
}

/** Counts over a set of warnings and reports, as the NWS scores them. */
export function verificationSummary(
    warnings: readonly StormBasedWarning[],
    reports: readonly StormReport[],
    opts: VerifyOptions = {},
): VerificationSummary {
    const results = verifyWarnings(warnings, reports, opts);
    const verified = results.filter((r) => r.verified);
    const severeOnly = opts.severeOnly ?? true;
    const relevant = reports.filter(
        (r) => r.kind !== 'other' && (!severeOnly || r.kind === 'flood' || isSevereReport(r)),
    );
    const missed = unwarnedReports(relevant, warnings, opts).length;
    const leads = verified.map((r) => r.leadMinutes ?? 0);
    return {
        warnings: results.length,
        verified: verified.length,
        successRatio: results.length ? verified.length / results.length : null,
        reports: relevant.length,
        warned: relevant.length - missed,
        pod: relevant.length ? (relevant.length - missed) / relevant.length : null,
        meanLeadMinutes: leads.length ? leads.reduce((a, b) => a + b, 0) / leads.length : null,
    };
}
