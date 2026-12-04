// edgewarn-web-utils: src/perimeter/PointPerimeter.ts
// Runs client-side in one Web Worker (perimeter.worker.ts). The browser holds
// only float16 tiles around the user's sites; EdgeWARN-Core serves them.
import { solarPosition } from '@edgewarn/web-utils/geo';
import { scanCells, subsetView, type FieldView } from './field.ts';
import {
    dilate,
    disk,
    haversineKm,
    initialBearingDeg,
    localFrame,
    pointInPolygon,
    ringToLocal,
    type LocalFrame,
    type LocalPolygon,
} from './geometry.ts';
import { policyHash, type Policy } from './policy.ts';
import { ariIngested, MI_KM } from './thresholds.ts';
import {
    type Certainty,
    type ConvectiveSub,
    type CycleContext,
    type Driver,
    type EpochMs,
    type Evaluation,
    type FeedName,
    type FloodClearTrackers,
    type GaugeObs,
    type GlmGroup,
    type Hazard,
    type HazardResult,
    type Level,
    type LevelOrUnknown,
    type NwsFloor,
    type NwsProduct,
    type PerimeterState,
    type RrfsFieldName,
    type RrfsSlice,
    type Site,
    type SiteThreat,
    type StateDelta,
    type StormObject,
    type VerificationRecord,
} from './types.ts';

/** Bump when engine logic changes; goes into every Stage 6 record next to the thresholds hash. */
export const PERIMETER_CODE_VERSION = '1';

const MIN_MS = 60_000;
const HOUR_S = 3600;
const SUBS: readonly ConvectiveSub[] = ['hail', 'wind', 'tornado'];
const QPE_FFG_FIELD: Record<number, string> = {
    1: 'qpe_ffg_ref_1h',
    3: 'qpe_ffg_ref_3h',
    6: 'qpe_ffg_ref_6h',
};

/** Feeds a hazard cannot be scored without (STALE), and feeds that only add to it (PARTIAL). */
const CRITICAL: Record<Hazard, readonly FeedName[]> = {
    convective: ['storm_objects', 'mrms'],
    lightning: ['glm'],
    flash_flood: ['mrms', 'ffg'],
    nuisance: ['mrms'],
    initiation: ['rrfs'],
};
const OPTIONAL: Record<Hazard, readonly FeedName[]> = {
    convective: ['probsevere', 'stormprob', 'lsr', 'spc_reports', 'surface_obs'],
    lightning: ['mrms', 'storm_objects'],
    flash_flood: ['flash', 'usgs', 'nwps'],
    nuisance: ['storm_objects', 'probsevere', 'rrfs'],
    initiation: ['abi'],
};

type GaugeCategory = 'action' | 'minor' | 'moderate' | 'major';
const GAUGE_ORDER: readonly GaugeCategory[] = ['action', 'minor', 'moderate', 'major'];
const atLeast = (cat: GaugeCategory | null, want: GaugeCategory) =>
    cat !== null && GAUGE_ORDER.indexOf(cat) >= GAUGE_ORDER.indexOf(want);

interface FloodSignals {
    readonly ratios: readonly number[];
    readonly ratio: number;
    readonly masked: boolean;
    readonly mus: number;
    readonly gauges: readonly {
        readonly obs: GaugeObs;
        readonly cat: GaugeCategory | null;
        readonly stage: number;
    }[];
    readonly gaugeMax: GaugeCategory | null;
}

/** Max skipping NaN; NaN if every value is NaN. */
const maxKnown = (values: readonly number[]) =>
    values.reduce((a, b) => (Number.isNaN(b) ? a : Number.isNaN(a) || b > a ? b : a), NaN);

function median(sorted: readonly number[]): number {
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** A clean state for a site seen for the first time, or one whose saved state is too old to resume. */
export function freshState(): PerimeterState {
    return {
        cycleTimes: [],
        shown: {},
        pendingUpgrade: {},
        heldSince: {},
        downgradeSince: {},
        coneExit: {},
        lightningLastLe10: null,
        lightningFreshSince: null,
        floodClear: {
            heldLevel: 0,
            musBelowRuns: 0,
            lastMus: null,
            lastFlashRun: null,
            rainClearSince: null,
        },
        nwsActive: {},
    };
}

/** Resumes saved state unless it is older than maxStaleHoldMin (then it is discarded, not resumed). */
export function resumeOrFresh(
    saved: PerimeterState | null | undefined,
    cycleTime: EpochMs,
    policy: Policy,
): PerimeterState {
    const last = saved?.cycleTimes.at(-1);
    if (
        !saved ||
        last === undefined ||
        last > cycleTime ||
        cycleTime - last > policy.maxStaleHoldMin * MIN_MS
    )
        return freshState();
    return saved;
}

/** One site × one cycle. evaluate() is a pure function of (site, ctx, state, policy). */
export class PointPerimeter {
    readonly site: Site;
    readonly ctx: CycleContext;
    readonly state: Readonly<PerimeterState>;
    readonly policy: Policy;
    private readonly frame: LocalFrame; // azimuthal equidistant, km
    private readonly candidates: readonly StormObject[];
    private readonly buffer: LocalPolygon;
    private readonly basin: LocalPolygon;
    private readonly sweeps = new Map<LocalPolygon, { pHit: number; etaMin: number | null }>();
    private readonly views = new Map<string, FieldView>();
    private readonly disks = new Map<number, LocalPolygon>();
    private readonly sitePositions = new Map<StormObject, [number, number]>();
    private flood: FloodSignals | null = null;

    constructor(site: Site, ctx: CycleContext, state: Readonly<PerimeterState>, policy: Policy) {
        this.site = site;
        this.ctx = ctx;
        this.state = state;
        this.policy = policy;
        this.frame = localFrame(site.lat, site.lon);
        this.buffer = this.disk(policy.siteBufferKm);
        const basin = site.reachGeometry?.basin;
        this.basin = basin && basin.length >= 3 ? ringToLocal(this.frame, basin) : this.buffer;
        this.candidates = ctx.objects.filter((o) => this.inSearchZone(o));
    }

    // Stage 1: freshness
    private feedLimitS(name: FeedName): number {
        const p = this.policy;
        const limitsMin: Record<FeedName, number> = {
            cap: p.ageCapMin,
            storm_objects: p.ageStormObjectsMin,
            probsevere: p.ageProbSevereMin,
            stormprob: p.ageStormProbMin,
            mrms: p.ageMrmsMin,
            glm: p.ageGlmMin,
            flash: p.ageFlashMin,
            ffg: p.ageFfgH * 60,
            usgs: p.ageUsgsGaugeH * 60,
            nwps: p.ageNwpsH * 60,
            rrfs: p.ageRrfsH * 60,
            abi: p.ageAbiMin,
            surface_obs: p.ageSurfaceObsFeedMin,
            lsr: p.ageLsrFeedMin,
            spc_reports: p.ageSpcReportsFeedMin,
        };
        return limitsMin[name] * 60;
    }

    private isFresh(name: FeedName): boolean {
        return (this.ctx.feeds[name]?.ageS ?? Infinity) <= this.feedLimitS(name);
    }

    private isDaytime(): boolean {
        const altitude = solarPosition(
            this.site.lat,
            this.site.lon,
            new Date(this.ctx.cycleTime),
        ).altitudeDeg;
        return 90 - altitude < this.policy.abiDaySolarZenithMaxDeg;
    }

    feedStatus(hazard: Hazard): 'FRESH' | 'PARTIAL' | 'STALE' {
        if (CRITICAL[hazard].some((f) => !this.isFresh(f))) return 'STALE';
        const optional = OPTIONAL[hazard].filter((f) => f !== 'abi' || this.isDaytime());
        return optional.some((f) => !this.isFresh(f)) ? 'PARTIAL' : 'FRESH';
    }

    // Stage 2: geometry
    distanceKm(lat: number, lon: number): number {
        return haversineKm(this.site.lat, this.site.lon, lat, lon);
    }

    bearingDeg(lat: number, lon: number): number {
        return initialBearingDeg(this.site.lat, this.site.lon, lat, lon);
    }

    inSearchZone(obj: StormObject): boolean {
        const p = this.policy;
        const speed = Math.hypot(obj.uKmMin, obj.vKmMin);
        const radius =
            p.siteBufferKm +
            obj.maxRadiusKm +
            p.outflowLeadKm +
            (speed + p.envelopeSigma * obj.sigmaVKmMin) * p.horizonMin;
        return this.distanceKm(obj.lat, obj.lon) <= radius;
    }

    motionSigmaKm(obj: StormObject, tMin: number): number {
        return Math.sqrt(this.policy.sigma0Km ** 2 + (obj.sigmaVKmMin * tMin) ** 2);
    }

    /** First minute ≤ withinMin at which the object's 3σ envelope comes within radiusKm of the site, or null. */
    envelopeReaches(obj: StormObject, radiusKm: number, withinMin: number): number | null {
        const p = this.policy;
        const [cx, cy] = this.frame.toXY(obj.lat, obj.lon);
        for (let t = 0; t <= withinMin; t += p.sweepStepMin) {
            const edge =
                Math.hypot(cx + obj.uKmMin * t, cy + obj.vKmMin * t) -
                obj.maxRadiusKm -
                p.envelopeSigma * this.motionSigmaKm(obj, t);
            if (edge <= radiusKm) return t;
        }
        return null;
    }

    private sitePos(obj: StormObject): [number, number] {
        let pos = this.sitePositions.get(obj);
        if (!pos) {
            pos = obj.frame.toXY(this.site.lat, this.site.lon);
            this.sitePositions.set(obj, pos);
        }
        return pos;
    }

    /**
     * Share of the object's realizations whose footprint, dilated by the site buffer, covers the site within the
     * object-path horizon, and the median first-cover minute among those that do.
     */
    sweep(obj: StormObject, footprint: LocalPolygon): { pHit: number; etaMin: number | null } {
        const cached = this.sweeps.get(footprint);
        if (cached) return cached;
        const p = this.policy;
        const area = dilate(footprint, p.siteBufferKm);
        const [sx, sy] = this.sitePos(obj);
        const steps = Math.floor(p.probsevereHorizonMin / p.sweepStepMin);
        const r = obj.realizations;
        const n = r.length / 4;
        const firsts: number[] = [];
        for (let i = 0; i < n; i++) {
            const u = obj.uKmMin + r[i * 4 + 2];
            const v = obj.vKmMin + r[i * 4 + 3];
            for (let k = 0; k <= steps; k++) {
                const t = k * p.sweepStepMin;
                if (pointInPolygon(area, sx - (r[i * 4] + u * t), sy - (r[i * 4 + 1] + v * t), true)) {
                    firsts.push(t);
                    break;
                }
            }
        }
        firsts.sort((a, b) => a - b);
        const out = { pHit: n ? firsts.length / n : 0, etaMin: firsts.length ? median(firsts) : null };
        this.sweeps.set(footprint, out);
        return out;
    }

    /** A lightning ring: tierMi + the GLM location pad u, in km. */
    lightningRingKm(tierMi: number): number {
        return tierMi * MI_KM + this.policy.glmUKm;
    }

    /** Point in polygon if the product has geometry (watches always by UGC), else UGC match. */
    covers(product: NwsProduct): boolean {
        if (product.polygon && product.polygon.length >= 3 && product.sig !== 'A')
            return pointInPolygon(
                ringToLocal(this.frame, product.polygon),
                0,
                0,
                this.policy.polygonEdgeInside,
            );
        return product.ugc.some((u) => this.site.ugc.includes(u));
    }

    /** The field restricted to the site buffer's cells. */
    bufferField(name: string): FieldView {
        const key = `buffer:${name}`;
        let view = this.views.get(key);
        if (!view) {
            const base = this.ctx.field(name);
            const cells: { row: number; col: number }[] = [];
            scanCells(base, this.buffer, (_v, row, col) => cells.push({ row, col }));
            view = subsetView(base, cells);
            this.views.set(key, view);
        }
        return view;
    }

    /** The field restricted to the reach's channel cells. */
    reachField(name: string): FieldView {
        const key = `reach:${name}`;
        let view = this.views.get(key);
        if (!view) {
            const base = this.ctx.field(name);
            const seen = new Set<string>();
            const cells: { row: number; col: number }[] = [];
            for (const [lon, lat] of this.site.reachGeometry?.channel ?? []) {
                const cell = base.grid.index(lat, lon);
                if (!cell || seen.has(`${cell.row},${cell.col}`)) continue;
                seen.add(`${cell.row},${cell.col}`);
                cells.push(cell);
            }
            view = subsetView(base, cells);
            this.views.set(key, view);
        }
        return view;
    }

    private disk(radiusKm: number): LocalPolygon {
        let poly = this.disks.get(radiusKm);
        if (!poly) {
            poly = disk(this.frame, 0, 0, radiusKm);
            this.disks.set(radiusKm, poly);
        }
        return poly;
    }

    private result(
        hazard: Hazard,
        engineLevel: LevelOrUnknown,
        fields: Partial<Omit<HazardResult, 'hazard' | 'engineLevel' | 'level'>> & {
            storm?: StormObject | null;
        } = {},
    ): HazardResult {
        const { storm, ...rest } = fields;
        const etaMin = rest.etaMin ?? null;
        const active = engineLevel !== null && engineLevel > 0;
        return {
            hazard,
            level: engineLevel,
            engineLevel,
            source: active ? ['EdgeWARN'] : [],
            etaMin,
            pSite: null,
            pObject: null,
            pField: null,
            urgency: active ? this.urgency(etaMin) : null,
            certainty: null,
            nwsTier: null,
            stormId: storm?.id ?? null,
            distanceMi: storm ? this.distanceKm(storm.lat, storm.lon) / MI_KM : null,
            bearingDeg: storm ? this.bearingDeg(storm.lat, storm.lon) : null,
            drivers: [],
            allClearTime: null,
            partial: false,
            tags: [],
            ...rest,
        };
    }

    private urgency(etaMin: number | null): 'Immediate' | 'Expected' {
        return etaMin !== null && etaMin <= this.policy.urgencyImmediateMin ? 'Immediate' : 'Expected';
    }

    // Stage 3: hazard engines (read state, never write it)

    /** 3a: hail, wind and tornado scored separately per object, the max returned with the winning sub-hazard. */
    convective(): [HazardResult, StateDelta] {
        const status = this.feedStatus('convective');
        if (status === 'STALE') return [this.result('convective', null), {}];
        const p = this.policy;
        const now = this.ctx.cycleTime;
        const probSevereFresh = this.isFresh('probsevere');
        const inCone = new Set<string>();
        let obj: { p: number; eta: number; storm: StormObject; sub: ConvectiveSub } | null = null;
        let conf: {
            level: Level;
            eta: number;
            storm: StormObject;
            sub: ConvectiveSub;
            detail: string;
        } | null = null;

        for (const o of this.candidates) {
            const [sx, sy] = this.sitePos(o);
            let touches = pointInPolygon(o.footprints.wind.poly, sx, sy, true);
            for (const sub of SUBS) {
                const s = this.sweep(o, o.footprints[sub].poly);
                if (s.pHit > 0) touches = true;
                if (s.etaMin === null || s.etaMin > p.probsevereHorizonMin) continue;
                const ps = probSevereFresh ? (o.probSevere?.[sub] ?? null) : null;
                if (ps !== null) {
                    const pObj = s.pHit * ps;
                    if (!obj || pObj > obj.p || (pObj === obj.p && s.etaMin < obj.eta))
                        obj = { p: pObj, eta: s.etaMin, storm: o, sub };
                }
                const c = o.confirmed[sub];
                if (c && s.etaMin <= p.l3EtaMaxMin) {
                    const level: Level =
                        sub === 'tornado' && s.pHit >= p.torL4PHit && s.etaMin <= p.torL4EtaMin ? 4 : 3;
                    if (!conf || level > conf.level || (level === conf.level && s.etaMin < conf.eta))
                        conf = { level, eta: s.etaMin, storm: o, sub, detail: c.detail };
                }
            }
            if (touches) inCone.add(o.lineageRoot);
        }

        const stormProb = this.isFresh('stormprob') ? this.bufferField('stormprob').maxIn(this.buffer) : NaN;
        const pField = Number.isNaN(stormProb) ? null : stormProb / 100;
        const pObject = obj?.p ?? null;
        const pSite = pObject === null ? pField : pField === null ? pObject : Math.max(pObject, pField);
        const fieldWins = pField !== null && (pObject === null || pField > pObject);
        let eta: number | null = fieldWins ? null : (obj?.eta ?? null);
        let level: Level = 0;
        if (pSite !== null && (eta === null || eta <= p.l1l2EtaMaxMin))
            level = pSite >= p.p2 ? 2 : pSite >= p.p1 ? 1 : 0;
        let certainty: Certainty | null = level ? (fieldWins ? 'FORECAST' : 'RADAR-INDICATED') : null;
        let storm = level && !fieldWins ? (obj?.storm ?? null) : null;
        const drivers: Driver[] = [];
        if (pObject !== null) drivers.push({ name: 'p_object', value: pObject, sub: obj?.sub });
        if (pField !== null) drivers.push({ name: 'p_field', value: pField });
        if (conf && conf.level > level) {
            level = conf.level;
            eta = conf.eta;
            storm = conf.storm;
            certainty = 'OBSERVED';
            drivers.push({ name: 'confirmed', value: conf.detail, sub: conf.sub });
        }

        const coneExit = { ...this.state.coneExit };
        for (const root of inCone) coneExit[root] = 0;
        for (const [root, t] of Object.entries(coneExit)) {
            if (inCone.has(root)) continue;
            if (t === 0) coneExit[root] = now;
            else if (now - t > p.horizonMin * MIN_MS) delete coneExit[root];
        }

        return [
            this.result('convective', level, {
                etaMin: level ? eta : null,
                pSite,
                pObject,
                pField,
                certainty,
                storm,
                drivers,
                partial: status === 'PARTIAL',
            }),
            { coneExit },
        ];
    }

    /** 3b: NATA rings on GLM groups, −10 °C reflectivity, and the 30-min all-clear. Caps at L3. */
    lightning(): [HazardResult, StateDelta] {
        const status = this.feedStatus('lightning');
        // A stale feed restarts the freshness clock, so the all-clear can't run through it.
        if (status === 'STALE') return [this.result('lightning', null), { lightningFreshSince: null }];
        const p = this.policy;
        const now = this.ctx.cycleTime;
        const freshSince = this.state.lightningFreshSince ?? now;
        const r6 = this.lightningRingKm(p.ringShelterMi);
        const r10 = this.lightningRingKm(p.ringL3Mi);
        const r15 = this.lightningRingKm(p.ringL2Mi);
        const r25 = this.lightningRingKm(p.ringL1OuterMi);

        let nearest = Infinity;
        let nearestGroup: GlmGroup | null = null;
        let approaching: StormObject | null = null;
        for (const g of this.ctx.glm.groups) {
            const d = this.distanceKm(g.lat, g.lon);
            if (d < nearest) {
                nearest = d;
                nearestGroup = g;
            }
            if (!approaching && d > r15 && d <= r25 && g.objectId) {
                const o = this.ctx.objects.find((x) => x.id === g.objectId);
                if (o && this.envelopeReaches(o, r10, p.l1EnvelopeWithinMin) !== null) approaching = o;
            }
        }

        const allClearMs = p.allClearMin * MIN_MS;
        let lastLe10 = nearest <= r10 ? now : this.state.lightningLastLe10;
        let level: Level = 0;
        let certainty: Certainty | null = null;
        const tags: string[] = [];
        const drivers: Driver[] = [];
        if (Number.isFinite(nearest)) drivers.push({ name: 'nearest_element', value: nearest, unit: 'km' });
        if (nearest <= r10) {
            level = 3;
            certainty = 'OBSERVED';
            if (nearest <= r6) tags.push('shelter_must_be_complete');
        } else if (lastLe10 !== null) {
            const cleared = now - lastLe10 >= allClearMs && freshSince <= now - allClearMs;
            if (cleared) lastLe10 = null;
            else {
                level = 3;
                certainty = 'OBSERVED';
                drivers.push({ name: 'all_clear_wait', value: true });
            }
        }
        const allClearTime = lastLe10 === null ? null : Math.max(lastLe10, freshSince) + allClearMs;

        const refl = this.isFresh('mrms') ? this.ctx.field('refl_m10') : null;
        if (level < 2) {
            if (nearest <= r15) {
                level = 2;
                certainty = 'OBSERVED';
            } else if (refl && refl.maxIn(this.disk(r10)) >= p.refl10L2Dbz) {
                level = 2;
                certainty = 'RADAR-INDICATED';
                drivers.push({ name: 'refl_m10_within_10mi', value: p.refl10L2Dbz, unit: 'dBZ' });
            }
        }
        if (level < 1) {
            if (approaching) {
                level = 1;
                certainty = 'OBSERVED';
                drivers.push({ name: 'approaching_object', value: approaching.id });
            } else if (refl && refl.maxIn(this.disk(r15)) >= p.refl10L1Dbz) {
                level = 1;
                certainty = 'RADAR-INDICATED';
                drivers.push({ name: 'refl_m10_within_15mi', value: p.refl10L1Dbz, unit: 'dBZ' });
            }
        }
        const storm = nearestGroup?.objectId
            ? (this.ctx.objects.find((x) => x.id === nearestGroup.objectId) ?? null)
            : null;
        return [
            this.result('lightning', level, {
                etaMin: level === 3 ? 0 : null,
                certainty,
                storm,
                distanceMi: Number.isFinite(nearest) ? nearest / MI_KM : null,
                bearingDeg: nearestGroup ? this.bearingDeg(nearestGroup.lat, nearestGroup.lon) : null,
                drivers,
                allClearTime: level ? allClearTime : null,
                partial: status === 'PARTIAL' || (status === 'FRESH' && !refl),
                tags,
            }),
            { lightningLastLe10: lastLe10, lightningFreshSince: freshSince },
        ];
    }

    private qpeMasked(): boolean {
        const rfc = this.site.rfc;
        if (!rfc) return false;
        return this.policy.qpeFfgMask.some((entry) => {
            const [name, lon] = entry.split('<');
            return name === rfc && (lon === undefined || this.site.lon < Number(lon));
        });
    }

    private floodSignals(): FloodSignals {
        if (this.flood) return this.flood;
        const p = this.policy;
        const now = this.ctx.cycleTime;
        const ratios = p.qpeFfgWindowsH.map((h) => this.ctx.field(QPE_FFG_FIELD[h]).maxIn(this.basin));
        const mus =
            this.site.reachGeometry && this.isFresh('flash')
                ? this.reachField('flash_mus').maxIn(this.basin)
                : NaN;
        const gauges: FloodSignals['gauges'][number][] = [];
        if (this.isFresh('usgs'))
            for (const id of this.site.gaugeIds) {
                const obs = this.ctx.gauges[id];
                const stage = obs?.stagesFt.at(-1);
                if (!obs || stage === undefined || now - obs.validTime > p.ageUsgsGaugeH * HOUR_S * 1000)
                    continue;
                let cat: GaugeCategory | null = null;
                for (const c of GAUGE_ORDER) {
                    const v = obs.categoriesFt[c];
                    if (v !== null && stage >= v) cat = c;
                }
                gauges.push({ obs, cat, stage });
            }
        let gaugeMax: GaugeCategory | null = null;
        for (const g of gauges) if (g.cat && !atLeast(gaugeMax, g.cat)) gaugeMax = g.cat;
        this.flood = { ratios, ratio: maxKnown(ratios), masked: this.qpeMasked(), mus, gauges, gaugeMax };
        return this.flood;
    }

    /** 3c: corroboration. Raw signals alone cap at L2; floodplain on every gauge clause at L3+. */
    flashFlood(): [HazardResult, StateDelta] {
        const status = this.feedStatus('flash_flood');
        if (status === 'STALE') return [this.result('flash_flood', null), {}];
        const p = this.policy;
        const now = this.ctx.cycleTime;
        const s = this.floodSignals();
        const fp = this.site.floodplain;
        const drivers: Driver[] = [];
        let level: Level = 0;
        const raise = (to: Level, driver: Driver) => {
            drivers.push(driver);
            if (to > level) level = to;
        };
        const nwpsFresh = this.isFresh('nwps');
        if (!s.masked && s.ratio >= p.qpeFfgL1) raise(1, { name: 'qpe_ffg', value: s.ratio });
        for (const g of s.gauges) {
            const action = g.obs.categoriesFt.action;
            if (
                nwpsFresh &&
                action !== null &&
                g.obs.forecastMaxFt12h !== null &&
                g.obs.forecastMaxFt12h >= action
            )
                raise(1, { name: 'gauge_forecast_action', value: g.obs.id });
        }
        if (s.mus >= p.musL2) raise(2, { name: 'mus', value: s.mus, unit: 'm³ s⁻¹ km⁻²' });
        if (atLeast(s.gaugeMax, 'action')) raise(2, { name: 'gauge', value: s.gaugeMax as string });
        if (!s.masked && s.ratio >= p.qpeFfgL2) raise(2, { name: 'qpe_ffg', value: s.ratio });
        if (s.ratio >= p.qpeFfgL3 && s.mus >= p.musL2) raise(3, { name: 'qpe_ffg_and_mus', value: s.ratio });
        if (fp && atLeast(s.gaugeMax, 'minor'))
            raise(3, { name: 'gauge_minor_floodplain', value: s.gaugeMax as string });
        if (fp && atLeast(s.gaugeMax, 'action') && (s.ratio >= p.qpeFfgL3 || s.mus >= p.musL2))
            raise(3, { name: 'gauge_action_corroborated', value: s.gaugeMax as string });
        if (fp && atLeast(s.gaugeMax, 'major')) raise(4, { name: 'gauge_major_floodplain', value: 'major' });
        if (ariIngested && s.mus >= p.musL4Ari) raise(4, { name: 'mus_ari', value: s.mus });

        // Clear tracking: a level drops only when every signal has met its clear rule.
        const tr: FloodClearTrackers = { ...this.state.floodClear };
        const musView = this.ctx.field('flash_mus');
        if (!Number.isNaN(s.mus)) {
            const run = now - Math.round(musView.ageS * 1000);
            if (run !== tr.lastFlashRun) {
                tr.musBelowRuns =
                    s.mus < p.musL2 && (tr.lastMus === null || s.mus <= tr.lastMus) ? tr.musBelowRuns + 1 : 0;
                tr.lastMus = s.mus;
                tr.lastFlashRun = run;
            }
        }
        const rain = this.ctx.field('spr_mean6').maxIn(this.basin);
        const ratiosBelow = s.ratios.every((r) => r < p.qpeFfgL1);
        tr.rainClearSince = rain <= p.basinRainClearMmH && ratiosBelow ? (tr.rainClearSince ?? now) : null;
        const rainClear =
            tr.rainClearSince !== null && now - tr.rainClearSince >= p.basinRainClearMin * MIN_MS;
        const musClear = !this.site.reachGeometry || (s.mus < p.musL2 && tr.musBelowRuns >= p.musClearRuns);
        const gaugeClear = s.gauges.every((g) => {
            const action = g.obs.categoriesFt.action;
            if (action === null) return true;
            const st = g.obs.stagesFt;
            const n = st.length;
            const falling =
                n > p.gaugeClearFallingObs &&
                st.slice(-p.gaugeClearFallingObs - 1).every((v, i, a) => i === 0 || v < a[i - 1]);
            return g.stage < action - p.gaugeClearMarginFt && falling && !g.obs.reRiseWithin12h;
        });
        let engine: Level = level;
        if (level >= tr.heldLevel || (rainClear && musClear && gaugeClear)) tr.heldLevel = level;
        else {
            engine = tr.heldLevel;
            drivers.push({ name: 'clear_wait', value: true });
        }

        return [
            this.result('flash_flood', engine, {
                certainty: engine ? (atLeast(s.gaugeMax, 'action') ? 'OBSERVED' : 'RADAR-INDICATED') : null,
                drivers,
                partial: status === 'PARTIAL',
            }),
            { floodClear: tr },
        ];
    }

    /** RRFS value at the site from the frame valid nearest the cycle; NaN without RRFS. */
    private rrfsAtSite(name: RrfsFieldName): number {
        if (!this.ctx.rrfs || !this.isFresh('rrfs')) return NaN;
        let best: RrfsSlice['frames'][number] | null = null;
        for (const f of this.ctx.rrfs.frames)
            if (
                !best ||
                Math.abs(f.validTime - this.ctx.cycleTime) < Math.abs(best.validTime - this.ctx.cycleTime)
            )
                best = f;
        const view = best?.fields[name];
        const cell = view?.grid.index(this.site.lat, this.site.lon);
        return view && cell ? view.get(cell.row, cell.col) : NaN;
    }

    /** 3d: heavy rain, wind and hail-possible flags within 30 min. Caps at L2. */
    nuisance(): HazardResult {
        const status = this.feedStatus('nuisance');
        if (status === 'STALE') return this.result('nuisance', null);
        const p = this.policy;
        let level: Level = 0;
        let eta: number | null = null;
        let storm: StormObject | null = null;
        const drivers: Driver[] = [];
        const raise = (to: Level, at: number, driver: Driver, o: StormObject | null = null) => {
            drivers.push(driver);
            if (to > level || (to === level && (eta === null || at < eta))) {
                level = to;
                eta = at;
                storm = o;
            }
        };
        const objectHit = (o: StormObject, fp: LocalPolygon) => {
            const s = this.sweep(o, fp);
            return s.etaMin !== null && s.pHit >= p.p1 && s.etaMin <= p.nuisanceEtaMin ? s.etaMin : null;
        };

        const rainNow = this.bufferField('spr_mean6').maxIn(this.buffer);
        if (rainNow > p.rainHeavyMmH) raise(1, 0, { name: 'heavy_rain', value: rainNow, unit: 'mm/h' });
        const wbz = this.rrfsAtSite('wbz_km_agl');
        const hailGate = Number.isNaN(wbz) || wbz <= p.wbzMaxKmAgl;
        if (hailGate) {
            const sptNow = this.bufferField('spt').cellsIn(this.buffer);
            const meshNow = this.bufferField('mesh').maxIn(this.buffer);
            if (sptNow.includes(p.sptHailCode) || meshNow > p.hailMeshMinMm)
                raise(2, 0, { name: 'hail_possible', value: true });
        }
        const probSevereFresh = this.isFresh('probsevere');
        for (const o of this.candidates) {
            if (o.footprints.rain) {
                const at = objectHit(o, o.footprints.rain.poly);
                if (at !== null) raise(1, at, { name: 'heavy_rain_eta', value: at, unit: 'min' }, o);
            }
            const probWind = probSevereFresh ? (o.probSevere?.wind ?? null) : null;
            if (probWind !== null && probWind >= p.pSevereGust) {
                const at = objectHit(o, o.footprints.wind.poly);
                if (at !== null) raise(2, at, { name: 'wind_flag', value: probWind }, o);
            }
            if (hailGate && o.footprints.hailPossible) {
                const at = objectHit(o, o.footprints.hailPossible.poly);
                if (at !== null) raise(2, at, { name: 'hail_possible', value: true }, o);
            }
        }
        // The ΔV ≥ deltaVMs clause stays off until a velocity feed exists (thresholds.ts deltaVEnabled = false).
        return this.result('nuisance', level, {
            etaMin: level ? eta : null,
            certainty: level ? 'RADAR-INDICATED' : null,
            storm,
            drivers,
            partial: status === 'PARTIAL' || Number.isNaN(wbz),
        });
    }

    /** 3e: RRFS ingredient zone, reach within 60 min, and a GOES ABI trigger. Caps at L2. */
    initiation(): HazardResult {
        const status = this.feedStatus('initiation');
        if (status === 'STALE' || !this.ctx.rrfs) return this.result('initiation', null);
        const p = this.policy;
        const now = this.ctx.cycleTime;
        const zoneDisk = this.disk(p.ciRadiusKm);
        let zone = false;
        let reachEta: number | null = null;
        for (const f of this.ctx.rrfs.frames) {
            const dt = f.validTime - now;
            if (Math.abs(dt) > p.ciTimeWindowMin * MIN_MS) continue;
            const { mlcape, mucape, lfc_m, pbl_m, conv10m } = f.fields;
            let favorable = false;
            scanCells(mlcape, zoneDisk, (ml, row, col) => {
                if (favorable) return;
                const mu = mucape.get(row, col);
                const gate = ml > p.ciGateMlcape || (!(ml > p.ciGateMlcape) && mu > p.ciGateMlcape);
                const lift =
                    lfc_m.get(row, col) <= pbl_m.get(row, col) || conv10m.get(row, col) >= p.ciConvergenceS;
                favorable = gate && lift;
            });
            if (!favorable) continue;
            zone = true;
            if (dt >= 0 && dt <= p.ciReachMin * MIN_MS)
                reachEta = Math.min(reachEta ?? Infinity, dt / MIN_MS);
        }
        let trigger: string | null = null;
        if (zone && reachEta !== null && this.ctx.abi && this.isFresh('abi') && this.isDaytime()) {
            const objectPolys = this.ctx.objects.map((o) => ({ o, poly: ringToLocal(o.frame, o.polygon) }));
            for (const cu of this.ctx.abi.cumulus) {
                if (this.distanceKm(cu.lat, cu.lon) > p.ciRadiusKm) continue;
                // Past the hand-off a storm object owns the cell.
                if (
                    objectPolys.some(({ o, poly }) =>
                        pointInPolygon(poly, ...o.frame.toXY(cu.lat, cu.lon), true),
                    )
                )
                    continue;
                const crossed =
                    cu.btPrevC > p.ciBtCrossC && cu.btC <= p.ciBtCrossC && cu.coolingK15 >= p.ciCoolingK15;
                if (crossed) trigger = 'ir_cooling';
                else if (cu.btdRiseK15 >= p.ciGlaciationK15) trigger = 'glaciation';
                if (trigger) break;
            }
        }
        const level: Level = zone ? (trigger ? 2 : 1) : 0;
        const drivers: Driver[] = [];
        if (zone) drivers.push({ name: 'ingredient_zone', value: true });
        if (trigger) drivers.push({ name: 'trigger', value: trigger });
        return this.result('initiation', level, {
            etaMin: level === 2 ? reachEta : null,
            certainty: level ? 'FORECAST' : null,
            drivers,
            partial: status === 'PARTIAL',
        });
    }

    // Stage 4: NWS floor

    private floorFor(product: NwsProduct): [Hazard, NwsFloor] | null {
        const p = this.policy;
        const code = product.event === 'Special Weather Statement' ? 'SPS' : `${product.phen}.${product.sig}`;
        const hazard: Hazard | null = /^(TO|SV|EW|SPS)\b/.test(code)
            ? 'convective'
            : /^(FF|FA|FL)\./.test(code)
              ? 'flash_flood'
              : null;
        if (!hazard) return null;
        const tier =
            product.tornadoDamageThreat ??
            product.thunderstormDamageThreat ??
            product.flashFloodDamageThreat ??
            product.tornadoDetection ??
            null;
        const tierUpper = tier?.toUpperCase() ?? null;
        const matches = (entry: string) => {
            const [entryCode, qualifier] = entry.split(':');
            if (entryCode !== code) return false;
            switch (qualifier) {
                case undefined:
                    return true;
                case 'floodplain':
                    return this.site.floodplain;
                case 'reachOnly':
                    return !this.site.floodplain && this.site.reachId !== null;
                case 'convective':
                    return (
                        product.polygon !== null &&
                        ((product.maxWindGustMph ?? 0) >= p.spsConvectiveGustMph ||
                            (product.maxHailSizeIn ?? 0) > 0)
                    );
                default:
                    return tierUpper === qualifier.toUpperCase();
            }
        };
        let level: Level | 0 = 0;
        const lists: [Level, readonly string[]][] = [
            [4, p.floorL4],
            [3, p.floorL3],
            [2, p.floorL2],
            [1, p.floorL1],
        ];
        for (const [lvl, list] of lists)
            if (list.some(matches)) {
                level = lvl;
                break;
            }
        // FF.W CONSIDERABLE reaches L4 only with MUS ≥ musL4Ffw or a gauge at major.
        if (code === 'FF.W' && tierUpper === 'CONSIDERABLE' && level < 4) {
            const s = this.floodSignals();
            if (s.mus >= p.musL4Ffw || atLeast(s.gaugeMax, 'major')) level = 4;
        }
        if (!level) return null;
        const observed = [
            product.tornadoDetection,
            product.flashFloodDetection,
            product.hailThreat,
            product.windThreat,
        ].some((v) => v?.toUpperCase() === 'OBSERVED');
        return [hazard, { level, product: product.key, event: product.event, tier, observed }];
    }

    nwsFloor(): [Partial<Record<Hazard, NwsFloor>>, StateDelta] {
        const now = this.ctx.cycleTime;
        // With CAP stale, the products already in force stay in force: stale data never lowers a level.
        const source = this.isFresh('cap') ? this.ctx.nws : Object.values(this.state.nwsActive);
        const nwsActive: Record<string, NwsProduct> = {};
        for (const product of source)
            if (product.expires > now && this.covers(product)) nwsActive[product.key] = product;
        const floors: Partial<Record<Hazard, NwsFloor>> = {};
        for (const product of Object.values(nwsActive)) {
            const found = this.floorFor(product);
            if (!found) continue;
            const [hazard, floor] = found;
            const have = floors[hazard];
            if (!have || floor.level > have.level) floors[hazard] = floor;
        }
        return [floors, { nwsActive }];
    }

    // Stage 5: fuse, hysteresis, stale hold (the only writer of state)
    fuse(
        results: HazardResult[],
        floors: Partial<Record<Hazard, NwsFloor>>,
        deltas: StateDelta[],
    ): { threat: SiteThreat; next: PerimeterState } {
        const p = this.policy;
        const now = this.ctx.cycleTime;
        const prev = this.state;
        const next: PerimeterState = {
            ...prev,
            cycleTimes: [...prev.cycleTimes.filter((t) => t < now), now].slice(-(p.upgradeCycles + 1)),
            shown: { ...prev.shown },
            pendingUpgrade: { ...prev.pendingUpgrade },
            heldSince: { ...prev.heldSince },
            downgradeSince: { ...prev.downgradeSince },
        };
        for (const delta of deltas) Object.assign(next, delta);
        const last = prev.cycleTimes.at(-1);
        const consecutive = last !== undefined && now > last && now - last <= p.maxCycleGapS * 1000;
        const coneEntries = Object.values(next.coneExit);
        const coneClear = coneEntries.every((t) => t !== 0 && now - t >= p.convectiveDowngradeMin * MIN_MS);

        const forecastHoldElapsed = (h: Hazard) => {
            const since = prev.downgradeSince[h] ?? now;
            next.downgradeSince[h] = since;
            return now - since >= p.forecastDowngradeMin * MIN_MS;
        };

        const fused = results.map((r): HazardResult => {
            const h = r.hazard;
            const floor = floors[h];
            const before = prev.shown[h];
            let shown: LevelOrUnknown;
            if (r.engineLevel === null) {
                // Stale: hold a non-zero level up to maxStaleHoldMin, L0 goes UNKNOWN at once; a floor may still raise.
                const since = prev.heldSince[h] ?? now;
                next.heldSince[h] = since;
                const hold = before && now - since <= p.maxStaleHoldMin * MIN_MS ? before : null;
                shown = floor ? (Math.max(hold ?? 0, floor.level) as Level) : hold;
                delete next.pendingUpgrade[h];
                delete next.downgradeSince[h];
            } else {
                delete next.heldSince[h];
                const engine = r.engineLevel;
                const candidate = Math.max(engine, floor?.level ?? 0) as Level;
                const immediate =
                    candidate >= 3 ||
                    (floor !== undefined && floor.level >= candidate) ||
                    r.certainty === 'OBSERVED' ||
                    before === null; // leaving UNKNOWN shows the known level at once
                const was = before ?? 0;
                if (candidate > was) {
                    delete next.downgradeSince[h];
                    if (immediate) {
                        shown = candidate;
                        delete next.pendingUpgrade[h];
                    } else {
                        const pend = consecutive ? prev.pendingUpgrade[h] : undefined;
                        const cycles = pend ? pend.cycles + 1 : 1;
                        const level = (pend ? Math.min(pend.level, candidate) : candidate) as Level;
                        if (cycles >= p.upgradeCycles) {
                            shown = Math.max(level, was) as Level;
                            delete next.pendingUpgrade[h];
                        } else {
                            shown = was;
                            next.pendingUpgrade[h] = { level, cycles };
                        }
                    }
                } else if (candidate < was) {
                    delete next.pendingUpgrade[h];
                    let allowed: boolean;
                    if (h === 'convective')
                        allowed = coneClear && (coneEntries.length > 0 || forecastHoldElapsed(h));
                    else if (h === 'nuisance' || h === 'initiation') allowed = forecastHoldElapsed(h);
                    else allowed = true; // lightning and flood hold inside their engines
                    shown = allowed ? candidate : was;
                    if (allowed) delete next.downgradeSince[h];
                } else {
                    shown = was;
                    delete next.pendingUpgrade[h];
                    delete next.downgradeSince[h];
                }
            }
            next.shown[h] = shown;
            const engineActive = r.engineLevel !== null && r.engineLevel > 0;
            const source: ('EdgeWARN' | 'NWS')[] = [];
            if (floor) source.push('NWS');
            if (engineActive || !floor) source.push('EdgeWARN');
            const nwsDrives = floor !== undefined && shown !== null && floor.level >= shown && shown > 0;
            return {
                ...r,
                level: shown,
                source: shown ? source : [],
                nwsTier: floor?.tier ?? null,
                certainty:
                    nwsDrives && floor?.observed
                        ? 'OBSERVED'
                        : (r.certainty ?? (nwsDrives ? 'RADAR-INDICATED' : null)),
                urgency: shown ? (r.urgency ?? this.urgency(r.etaMin)) : null,
                drivers: floor
                    ? [...r.drivers, { name: 'nws_floor', value: `${floor.event} (${floor.product})` }]
                    : r.drivers,
            };
        });

        const known = fused.map((r) => r.level).filter((l): l is Level => l !== null);
        const anyUnknown = known.length < fused.length;
        const max = known.length ? (Math.max(...known) as Level) : null;
        const siteLevel: LevelOrUnknown = max === null || (max === 0 && anyUnknown) ? null : max;
        let lead: Hazard | null = null;
        if (siteLevel) {
            const tie = p.tieOrder as readonly Hazard[];
            const top = fused.filter((r) => r.level === siteLevel);
            top.sort(
                (a, b) =>
                    (a.etaMin ?? Infinity) - (b.etaMin ?? Infinity) ||
                    tie.indexOf(a.hazard) - tie.indexOf(b.hazard),
            );
            lead = top[0].hazard;
        }
        const dataAgeS: Record<string, number> = {};
        for (const [name, status] of Object.entries(this.ctx.feeds)) dataAgeS[name] = status.ageS;
        return {
            threat: { siteId: this.site.siteId, issued: now, siteLevel, lead, hazards: fused, dataAgeS },
            next,
        };
    }

    // Stage 6: log hook (returns records; a sink writes them)
    verificationRecords(threat: SiteThreat): VerificationRecord[] {
        const hash = policyHash(this.policy);
        return threat.hazards.map((h) => {
            const storm = h.stormId ? this.ctx.objects.find((o) => o.id === h.stormId) : undefined;
            return {
                siteId: threat.siteId,
                cycleTime: threat.issued,
                hazard: h.hazard,
                level: h.level,
                engineLevel: h.engineLevel,
                source: h.source,
                pSite: h.pSite,
                pObject: h.pObject,
                pField: h.pField,
                etaMin: h.etaMin,
                urgency: h.urgency,
                certainty: h.certainty,
                nwsTier: h.nwsTier,
                stormId: h.stormId,
                cone: storm
                    ? { lat: storm.lat, lon: storm.lon, sigmaKm: this.motionSigmaKm(storm, h.etaMin ?? 0) }
                    : null,
                drivers: h.drivers,
                dataAgeS: threat.dataAgeS,
                city100kKm: this.site.city100kKm,
                partial: h.partial,
                thresholdsHash: hash,
                codeVersion: PERIMETER_CODE_VERSION,
            };
        });
    }

    evaluate(): Evaluation {
        const [convective, dConvective] = this.convective();
        const [lightning, dLightning] = this.lightning();
        const [flood, dFlood] = this.flashFlood();
        const nuisance = this.nuisance();
        const initiation = this.initiation();
        const [floors, dNws] = this.nwsFloor();
        const { threat, next } = this.fuse([convective, lightning, flood, nuisance, initiation], floors, [
            dConvective,
            dLightning,
            dFlood,
            dNws,
        ]);
        return { threat, next, records: this.verificationRecords(threat) };
    }
}
