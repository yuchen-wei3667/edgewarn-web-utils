/** Shared types of the perimeter threat algorithm (board sections B and D). */
import type { FieldInput, FieldView } from './field.ts';
import type { LocalFrame, LocalPolygon, LonLat } from './geometry.ts';

export const Level = { CLEAR: 0, MONITOR: 1, CAUTION: 2, WARNING: 3, EMERGENCY: 4 } as const;
export type Level = (typeof Level)[keyof typeof Level];
export type LevelOrUnknown = Level | null; // null = UNKNOWN, so Math.max can't hide it

export type Hazard = 'convective' | 'lightning' | 'flash_flood' | 'nuisance' | 'initiation';
export const HAZARDS: readonly Hazard[] = [
    'convective',
    'lightning',
    'flash_flood',
    'nuisance',
    'initiation',
];
export type Certainty = 'OBSERVED' | 'RADAR-INDICATED' | 'FORECAST';
export type EpochMs = number; // plain numbers keep state JSON-clean
export type ConvectiveSub = 'hail' | 'wind' | 'tornado';

// ---- Site: static, resolved once, reused every cycle -------------------
export interface Site {
    readonly siteId: string;
    readonly lat: number;
    readonly lon: number;
    readonly coreMi: number; // 10
    readonly ugc: readonly string[]; // county + zone codes
    readonly rfc: string | null; // masks QPE/FFG-only signal
    readonly reachId: string | null;
    /** The reach's basin mask and channel cells as [lon, lat]; null without a reach. */
    readonly reachGeometry: { readonly basin: readonly LonLat[]; readonly channel: readonly LonLat[] } | null;
    readonly floodplain: boolean;
    readonly gaugeIds: readonly string[];
    readonly city100kKm: number | null; // Stage 6 context
}

// ---- Feeds ----------------------------------------------------------------
export type FeedName =
    | 'cap'
    | 'storm_objects'
    | 'probsevere'
    | 'stormprob'
    | 'mrms'
    | 'glm'
    | 'flash'
    | 'ffg'
    | 'usgs'
    | 'nwps'
    | 'rrfs'
    | 'abi'
    | 'surface_obs'
    | 'lsr'
    | 'spc_reports';

/** Age of a feed: since its last successful poll, or of its data, whichever the feed's limit is written for. */
export interface FeedStatus {
    readonly ageS: number;
}

// ---- Storm objects -------------------------------------------------------
/** ProbSevere v3 probabilities, 0–1. */
export interface ProbSevere {
    readonly hail: number;
    readonly wind: number;
    readonly tornado: number;
    readonly any: number;
}

/** A storm object as the tracker sends it. */
export interface StormObjectInput {
    readonly id: string;
    readonly lineageRoot: string;
    readonly lat: number; // centroid
    readonly lon: number;
    readonly polygon: readonly LonLat[];
    readonly uMs: number; // motion east
    readonly vMs: number; // motion north
    /** Centroid history, oldest first, current last. */
    readonly track: readonly { readonly time: EpochMs; readonly lat: number; readonly lon: number }[];
}

export interface Footprint {
    readonly source: 'mesh' | 'core' | 'polygon' | 'rotation' | 'outflow' | 'rain' | 'hail_possible';
    readonly poly: LocalPolygon; // object frame, not yet dilated by the site buffer
}

export interface Confirmation {
    readonly by: 'lsr' | 'gust' | 'nws';
    readonly time: EpochMs;
    readonly detail: string;
}

/** A storm object after the shared per-cycle work: footprints, motion spread and realizations. */
export interface StormObject {
    readonly id: string;
    readonly lineageRoot: string;
    readonly lat: number;
    readonly lon: number;
    readonly polygon: readonly LonLat[];
    readonly uKmMin: number;
    readonly vKmMin: number;
    readonly trackScans: number;
    readonly sigmaVKmMin: number;
    readonly maxRadiusKm: number;
    readonly frame: LocalFrame; // centred on the centroid
    readonly probSevere: ProbSevere | null;
    readonly footprints: {
        readonly hail: Footprint;
        readonly wind: Footprint;
        readonly tornado: Footprint;
        readonly rain: Footprint | null;
        readonly hailPossible: Footprint | null;
    };
    /** n × [dx0, dy0 (km), du, dv (km/min)], seeded per lineage and cycle. */
    readonly realizations: Float64Array;
    readonly confirmed: Readonly<Record<ConvectiveSub, Confirmation | null>>;
}

// ---- Other feeds -----------------------------------------------------------
export interface GlmGroup {
    readonly lat: number;
    readonly lon: number;
    readonly time: EpochMs;
    readonly objectId: string | null;
}
export interface GlmGroups {
    readonly groups: readonly GlmGroup[];
}

export interface GaugeObs {
    readonly id: string;
    readonly validTime: EpochMs;
    /** Recent stages, oldest first; the last is current. */
    readonly stagesFt: readonly number[];
    readonly categoriesFt: {
        readonly action: number | null;
        readonly minor: number | null;
        readonly moderate: number | null;
        readonly major: number | null;
    };
    /** NWPS forecast maximum over the next 12 h; null without a forecast. */
    readonly forecastMaxFt12h: number | null;
    /** NWPS forecasts a re-rise within 12 h. */
    readonly reRiseWithin12h: boolean;
}

/** A parsed CAP product. `key` is the VTEC office.phen.sig.etn. */
export interface NwsProduct {
    readonly key: string;
    readonly event: string;
    readonly phen: string;
    readonly sig: string;
    readonly action: string; // VTEC action: NEW, CON, EXT, EXA, EXB, UPG, CAN, EXP, COR, ROU
    readonly expires: EpochMs;
    readonly polygon: readonly LonLat[] | null;
    readonly ugc: readonly string[];
    readonly tornadoDetection: string | null;
    readonly tornadoDamageThreat: string | null;
    readonly thunderstormDamageThreat: string | null;
    readonly flashFloodDetection: string | null;
    readonly flashFloodDamageThreat: string | null;
    readonly hailThreat: string | null;
    readonly windThreat: string | null;
    readonly maxWindGustMph: number | null;
    readonly maxHailSizeIn: number | null;
}

export interface GustReport {
    readonly lat: number;
    readonly lon: number;
    readonly time: EpochMs;
    readonly gustKt: number;
    readonly stationId: string;
    readonly objectId: string | null;
}

export interface Lsr {
    readonly lat: number;
    readonly lon: number;
    readonly time: EpochMs; // event valid time
    readonly type: 'hail' | 'wind' | 'tornado' | 'flood' | 'other';
    readonly magnitude: number | null;
    readonly objectId: string | null;
}

export type RrfsFieldName = 'mlcape' | 'mucape' | 'lfc_m' | 'pbl_m' | 'conv10m' | 'wbz_km_agl';
export interface RrfsSlice {
    readonly frames: readonly {
        readonly validTime: EpochMs;
        readonly fields: Readonly<Record<RrfsFieldName, FieldView>>;
    }[];
}

export interface AbiCumulus {
    readonly lat: number;
    readonly lon: number;
    readonly btC: number; // 10.7 µm now
    readonly btPrevC: number; // 15 min ago
    readonly coolingK15: number; // positive = cooling
    readonly btdRiseK15: number; // 13.3−10.7 µm BTD rise
}
export interface AbiTriggers {
    readonly cumulus: readonly AbiCumulus[];
}

// ---- Shared per-cycle context ------------------------------------------
export interface CycleContext {
    // built once per cycle, shared by all sites
    readonly cycleTime: EpochMs;
    readonly feeds: Readonly<Record<string, FeedStatus>>;
    field(name: string): FieldView; // tiles in the sites' windows
    readonly objects: readonly StormObject[]; // footprints, dilated, realizations
    readonly glm: GlmGroups; // groups with object id
    readonly gauges: Readonly<Record<string, GaugeObs>>;
    readonly nws: readonly NwsProduct[]; // parsed, supersession resolved
    readonly gusts: readonly GustReport[]; // attributed to objects
    readonly lsrs: readonly Lsr[];
    readonly rrfs: RrfsSlice | null;
    readonly abi: AbiTriggers | null;
}

/** What Core serves: fields by name and the three latest SPR frames, newest last. */
export interface TileSet {
    readonly fields: Readonly<Record<string, FieldInput>>;
    readonly sprFrames: readonly FieldInput[];
}

/** Everything else a cycle reads, already fetched or proxied. */
export interface FeedInputs {
    readonly cycleTime: EpochMs;
    readonly ages: Readonly<Partial<Record<FeedName, number>>>;
    readonly objects: readonly StormObjectInput[];
    readonly probSevere: Readonly<Record<string, ProbSevere>>;
    readonly glm: readonly Omit<GlmGroup, 'objectId'>[];
    readonly gauges: Readonly<Record<string, GaugeObs>>;
    readonly nws: readonly NwsProduct[];
    readonly gusts: readonly Omit<GustReport, 'objectId'>[];
    readonly lsrs: readonly Omit<Lsr, 'objectId'>[];
    readonly rrfs: {
        readonly frames: readonly {
            readonly validTime: EpochMs;
            readonly fields: Readonly<Record<RrfsFieldName, FieldInput>>;
        }[];
    } | null;
    readonly abi: AbiTriggers | null;
}

// ---- Results and state ---------------------------------------------------
export interface Driver {
    readonly name: string;
    readonly value: number | string | boolean;
    readonly unit?: string;
    readonly sub?: ConvectiveSub;
}

export interface HazardResult {
    readonly hazard: Hazard;
    readonly level: LevelOrUnknown; // after the NWS floor
    readonly engineLevel: LevelOrUnknown; // before it
    readonly source: readonly ('EdgeWARN' | 'NWS')[];
    readonly etaMin: number | null;
    readonly pSite: number | null;
    readonly pObject: number | null;
    readonly pField: number | null;
    readonly urgency: 'Immediate' | 'Expected' | null;
    readonly certainty: Certainty | null;
    readonly nwsTier: string | null; // carried verbatim
    readonly stormId: string | null;
    readonly distanceMi: number | null;
    readonly bearingDeg: number | null;
    readonly drivers: readonly Driver[];
    readonly allClearTime: EpochMs | null;
    readonly partial: boolean; // optional feed stale
    readonly tags: readonly string[]; // "shelter_must_be_complete"
}

export interface SiteThreat {
    readonly siteId: string;
    readonly issued: EpochMs;
    readonly siteLevel: LevelOrUnknown;
    readonly lead: Hazard | null; // earliest ETA on a tie
    readonly hazards: readonly HazardResult[];
    readonly dataAgeS: Readonly<Record<string, number>>;
}

/** Per-signal clear tracking for flash flood (3c). */
export interface FloodClearTrackers {
    heldLevel: Level;
    musBelowRuns: number;
    lastMus: number | null;
    lastFlashRun: EpochMs | null;
    rainClearSince: EpochMs | null;
}

/**
 * The only thing carried between cycles. Plain JSON: no Map, no Date.
 * Kept in IndexedDB per site, so it is per browser.
 */
export interface PerimeterState {
    cycleTimes: EpochMs[]; // gap-aware persistence
    shown: Partial<Record<Hazard, LevelOrUnknown>>;
    pendingUpgrade: Partial<Record<Hazard, { level: Level; cycles: number }>>;
    heldSince: Partial<Record<Hazard, EpochMs>>; // stale-hold clock
    downgradeSince: Partial<Record<Hazard, EpochMs>>; // forecast-tier downgrade clock
    coneExit: Record<string, EpochMs>; // keyed by lineage root id; 0 = still in the cone
    lightningLastLe10: EpochMs | null;
    lightningFreshSince: EpochMs | null;
    // no FFG here: Core holds FFG_ref per cell and serves the held ratio (ratio_ref)
    floodClear: FloodClearTrackers;
    nwsActive: Record<string, NwsProduct>; // by VTEC office.phen.sig.etn
}

/** What an engine wants changed in state. Only fuse() applies it. */
export type StateDelta = Partial<
    Pick<
        PerimeterState,
        'coneExit' | 'lightningLastLe10' | 'lightningFreshSince' | 'floodClear' | 'nwsActive'
    >
>;

export interface NwsFloor {
    readonly level: Level;
    readonly product: string;
    readonly event: string;
    readonly tier: string | null;
    readonly observed: boolean;
}

export interface VerificationRecord {
    readonly siteId: string;
    readonly cycleTime: EpochMs;
    readonly hazard: Hazard;
    readonly level: LevelOrUnknown;
    readonly engineLevel: LevelOrUnknown;
    readonly source: readonly ('EdgeWARN' | 'NWS')[];
    readonly pSite: number | null;
    readonly pObject: number | null;
    readonly pField: number | null;
    readonly etaMin: number | null;
    readonly urgency: 'Immediate' | 'Expected' | null;
    readonly certainty: Certainty | null;
    readonly nwsTier: string | null;
    readonly stormId: string | null;
    /** Storm centroid and 1σ position spread at the ETA, for cone verification. */
    readonly cone: { readonly lat: number; readonly lon: number; readonly sigmaKm: number } | null;
    readonly drivers: readonly Driver[];
    readonly dataAgeS: Readonly<Record<string, number>>;
    readonly city100kKm: number | null;
    readonly partial: boolean;
    readonly thresholdsHash: string;
    readonly codeVersion: string;
}

export interface Evaluation {
    readonly threat: SiteThreat;
    readonly next: PerimeterState;
    readonly records: readonly VerificationRecord[];
}
