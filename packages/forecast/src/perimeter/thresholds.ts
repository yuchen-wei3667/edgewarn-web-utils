// edgewarn-web-utils: src/perimeter/thresholds.ts
// Every number an engine compares against. Engine code may hold no other
// threshold literal (lint rule). src: doc = Auto-Alerting Doc (Nov 30);
// docpick = Doc gives a range or loose words, value picked inside them;
// pick = Doc unset or silent, a proposal to confirm; impl = implementation.
// Distances in km inside the code; ringKm() converts the Doc's miles.
export const MI_KM = 1.609344; // exact
export const KT_MS = 1852 / 3600; // exact
export const EARTH_R_KM = 6371.0088; // haversine radius
type Src = 'doc' | 'docpick' | 'pick' | 'impl';
const t = <const V>(v: V, unit: string, src: Src) => ({ v, unit, src });

export const THRESHOLDS = {
    // ---- Timing and freshness
    cycleMin: t(2, 'min', 'doc'), // pipeline period
    horizonMin: t(60, 'min', 'doc'), // T for sweep, StormProb, search zone
    maxCycleGapS: t(180, 's', 'pick'), // two cycles are consecutive only if ≤ 180 s apart
    ageCapMin: t(4, 'min', 'doc'), // fresh if ≤, since last successful poll
    ageStormObjectsMin: t(6, 'min', 'doc'), // fresh if ≤
    ageProbSevereMin: t(6, 'min', 'doc'), // fresh if ≤
    ageStormProbMin: t(4, 'min', 'pick'), // 2 × cycle; repo states no cadence, so assumes the 2-min cycle
    ageMrmsMin: t(6, 'min', 'doc'), // fresh if ≤
    ageGlmMin: t(3, 'min', 'docpick'), // Doc 2–3; upper end
    ageFlashMin: t(30, 'min', 'doc'), // fresh if ≤
    ageFfgH: t(24, 'h', 'doc'), // fresh if ≤
    ageUsgsGaugeH: t(2, 'h', 'doc'), // per gauge
    ageNwpsH: t(24, 'h', 'doc'), // fresh if ≤
    ageRrfsH: t(4, 'h', 'doc'), // fresh if ≤
    ageAbiMin: t(15, 'min', 'doc'), // daytime only
    abiDaySolarZenithMaxDeg: t(85, '°', 'pick'), // daytime = solar zenith < 85° at the site
    ageSurfaceObsFeedMin: t(15, 'min', 'pick'), // METAR/ASOS poll age, fresh if ≤
    ageLsrFeedMin: t(10, 'min', 'pick'), // IEM regenerates every 5 min; 2×
    ageSpcReportsFeedMin: t(15, 'min', 'pick'), // poll age, fresh if ≤
    confirmationMaxAgeMin: t(30, 'min', 'pick'), // a report or gust counts if valid time ≥ cycle − 30 min
    maxStaleHoldMin: t(60, 'min', 'doc'), // non-zero level held ≤ 60, then UNKNOWN; L0 goes UNKNOWN at once
    // ---- Geometry and motion (Stage 2)
    siteBufferKm: t(2, 'km', 'pick'), // radius of buffer disk around the site; ≥ 2 MRMS cells
    outflowLeadKm: t(10, 'km', 'pick'), // polygon dilated by this for wind footprint, gust attribution, 3d flag
    sigma0Km: t(2, 'km', 'pick'), // starting position error per axis
    sigmaVFloorMs: t(2.5, 'm/s', 'doc'), // σv = max(track SE, 2.5)
    sigmaVPriorMs: t(5.8, 'm/s', 'doc'), // used when track has < 3 scans
    minTrackScans: t(3, 'scans', 'doc'), // fewer than 3 → prior
    trackFitScans: t(6, 'scans', 'pick'), // track SE from least-squares fit over the last ≤ 6 centroids
    envelopeSigma: t(3, 'σ', 'doc'), // envelope and search zone
    searchRadiusKm: t('formula', '', 'pick'), // siteBuffer + object max radius + outflowLead + (|v| + 3σv)·T
    glmUKm: t(3, 'km', 'doc'), // u, added to every lightning radius
    nRealizations: t(500, '', 'impl'), // per object, shared by all sites
    sweepStepMin: t(1, 'min', 'impl'), // time step of the sweep over T
    prng: t('xoshiro128**', '', 'impl'), // seed = FNV-1a 32 of lineageRoot|cycle ISO, through splitmix32
    // ---- 3a Convective
    p1: t(0.1, '', 'doc'), // L1 if P_site ≥ 0.10 and ETA ≤ 60
    p2: t(0.3, '', 'doc'), // L2 if P_site ≥ 0.30 and ETA ≤ 60
    l1l2EtaMaxMin: t(60, 'min', 'doc'), // ETA ≤
    l3EtaMaxMin: t(30, 'min', 'doc'), // L3 needs confirmation and ETA ≤ 30
    urgencyImmediateMin: t(15, 'min', 'doc'), // Immediate if ETA ≤ 15, else Expected
    gustSevereKt: t(50, 'kt', 'doc'), // ≥ 50 kt (= 58 mph rule); compare in knots
    torL4PHit: t(0.3, '', 'doc'), // L4 if confirmed tornado, P_hit ≥ 0.30
    torL4EtaMin: t(20, 'min', 'doc'), // and ETA ≤ 20
    meshHailMm: t(29, 'mm', 'doc'), // hail footprint = cells ≥ 29
    coreDbz: t(50, 'dBZ', 'doc'), // fallback footprint = cells ≥ 50 inside the polygon
    rotationAzShear: t(10, '× 10⁻³ s⁻¹', 'docpick'), // rotation track = 0–2 km AzShear ≥ 0.01 s⁻¹ (stored in 10⁻³ s⁻¹), accumulated over T
    probsevereHorizonMin: t(60, 'min', 'doc'), // object path ETA ≤ 60; 45 if CIMSS confirms
    pSiteCombine: t('max', '', 'doc'), // P_site = max(p_object, p_field)
    etaRule: t('medianOfCovering', '', 'pick'), // median first-cover time among realizations that cover
    fieldPathEta: t(null, '', 'pick'), // field path counts as within T, urgency Expected
    // ---- 3b Lightning
    ringL3Mi: t(10, 'mi + u', 'doc'), // any element ≤ 19.09 km → L3
    ringShelterMi: t(6, 'mi + u', 'doc'), // element ≤ 12.66 km → tag shelter complete
    ringL2Mi: t(15, 'mi + u', 'doc'), // element in (19.09, 27.14] km → L2
    ringL1OuterMi: t(25, 'mi + u', 'doc'), // element in (27.14, 43.23] km in an object reaching 10 mi + u in ≤ 30 min → L1
    l1EnvelopeWithinMin: t(30, 'min', 'doc'), // 3σ envelope reaches 19.09 km within ≤ 30
    refl10L1Dbz: t(35, 'dBZ', 'doc'), // −10 °C refl ≥ 35 within 24.14 km → L1
    refl10L2Dbz: t(40, 'dBZ', 'doc'), // ≥ 40 within 19.09 km → L2
    allClearMin: t(30, 'min', 'doc'), // no element ≤ 10 mi + u and GLM fresh for all 30
    glmAssignDilateKm: t(3, 'km', 'pick'), // group belongs to object if inside polygon dilated by u
    // ---- 3c Flash flood
    qpeFfgWindowsH: t([1, 3, 6], '', 'doc'), // ratio = max over windows
    qpeFfgSpatial: t('maxOverBasin', '', 'pick'), // max over the site's basin mask cells
    qpeFfgL1: t(0.5, '', 'doc'), // ≥ → L1
    qpeFfgL2: t(0.75, '', 'doc'), // ≥ → L2 (raw signals cap at L2)
    qpeFfgL3: t(1.0, '', 'doc'), // ≥ 1.0 AND MUS ≥ 1.0 → L3
    ffgFreezeRatio: t(0.5, '', 'doc'), // applied in Core: FFG_ref per cell set when any window first > 0.5
    ffgFreezeRelease: t('clearAndHold', '', 'pick'), // release when the QPE/FFG clear rule below is met AND ffgReleaseHoldH has passed
    ffgReleaseHoldH: t(6, 'h', 'pick'), // since any window last had ratio ≥ 0.5; a 6-h window still holds the old rain
    qpeFfgMask: t(['CBRFC', 'CNRFC', 'NWRFC<-121.5'], '', 'docpick'), // QPE/FFG alone ignored there; 121.5°W stands in for the Cascade crest
    musL2: t(1.0, '', 'doc'), // MUS ≥ 1.0 m³ s⁻¹ km⁻², max over channel cells → L2
    musL4Ffw: t(5, '', 'doc'), // FFW CONSIDERABLE + MUS ≥ 5 → L4
    musL4Ari: t(10, '', 'doc'), // MUS ≥ 10 AND ARI ≥ 100 yr → L4
    ariYears: t(100, 'yr', 'doc'), // clause off: ariIngested = false
    gaugeActionForecastH: t(12, 'h', 'doc'), // NWPS forecast max over next 12 h ≥ action → L1
    gaugeClearMarginFt: t(0.5, 'ft', 'pick'), // stage < category − 0.5 ft
    gaugeClearFallingObs: t(2, 'obs', 'doc'), // and falling for 2 consecutive obs
    nwpsReRiseH: t(12, 'h', 'doc'), // and no NWPS re-rise within 12 h
    musClearRuns: t(3, 'runs', 'doc'), // 3 FLASH runs below threshold and falling
    basinRainClearMmH: t(2.54, 'mm/h', 'doc'), // max 6-min SPR over basin ≤ 2.54 for 30 min
    basinRainClearMin: t(30, 'min', 'doc'), // with every QPE/FFG window below threshold
    // ---- 3d Nuisance and 3e Initiation
    rainFrames: t(3, 'frames / 6 min', 'doc'), // SPR mean, SPT-gated liquid codes only
    rainHeavyMmH: t(7.62, 'mm/h', 'doc'), // > 7.62, max over buffer → L1
    rainLightMaxMmH: t(2.54, 'mm/h', 'doc'), // light ≤ 2.54; moderate (2.54, 7.62]
    nuisanceEtaMin: t(30, 'min', 'doc'), // ETA ≤ 30; rain ETA needs P_hit ≥ p1
    pSevereGust: t(0.1, '', 'pick'), // ProbWind ≥ 0.10 with footprint + lead covering → wind flag
    deltaVMs: t(10, 'm/s', 'doc'), // ΔV ≥ 10 within 4 km; off until a velocity feed exists
    deltaVMaxSepKm: t(4, 'km', 'pick'), // max distance between inbound and outbound peaks
    sptHailCode: t(7, '', 'pick'), // MRMS PrecipFlag rain mixed with hail; check the table
    sptLiquidCodes: t([1, 6, 7, 91, 96], '', 'pick'), // codes counted as rain; check the table
    hailMeshMinMm: t(0, '', 'doc'), // decoded MESH > 0; missing (NaN) excluded
    wbzMaxKmAgl: t(3.9, 'km AGL', 'pick'), // hail flag only if RRFS wet-bulb-zero ≤ 3.9
    ciGateMlcape: t(0, '0 J/kg', 'doc'), // MLCAPE > 0; MUCAPE > 0 path when MLCAPE ≤ 0
    ciLift: t('lfcBelowPblTop', '', 'docpick'), // or 10-m convergence ≥ 1e−4 s⁻¹
    ciConvergenceS: t(1e-4, 's⁻¹', 'pick'), // RRFS 10-m wind convergence
    ciRadiusKm: t(40, 'km', 'docpick'), // Doc says tens of km
    ciTimeWindowMin: t(60, 'min', 'docpick'), // Doc says ±1–2 h; narrow end
    ciReachMin: t(60, 'min', 'doc'), // zone reaches 40 km of site within ≤ 60 → L2 with a trigger
    ciBtCrossC: t(0, '°C', 'doc'), // 10.7 µm BT crosses 0 °C
    ciCoolingK15: t(4, 'K / 15 min', 'doc'), // cooling ≥ 4 K per 15 min
    ciGlaciationK15: t(3, 'K / 15 min', 'pick'), // 13.3−10.7 µm BTD rising ≥ 3; check Mecikalski & Bedka 2006
    handoffDbz: t(35, 'dBZ', 'doc'), // first ≥ 35 at −10 °C → storm object
    // ---- Stage 4 NWS floor and Stage 5 fuse
    floorL4: t(['TO.W', 'EW.W', 'SV.W:DESTRUCTIVE', 'FF.W:CATASTROPHIC'], '', 'doc'), // point in polygon
    floorL3: t(['SV.W', 'FF.W', 'FA.W', 'FL.W:floodplain'], '', 'doc'), // FF.W CONSIDERABLE → L4 only if MUS ≥ 5 or gauge ≥ major
    floorL2: t(['SPS:convective', 'FA.Y', 'FL.Y', 'FL.W:reachOnly'], '', 'docpick'), // FL.Y is my add
    spsConvectiveGustMph: t(40, 'mph', 'pick'), // SPS is convective if maxWindGust ≥ 40 or maxHailSize > 0
    floorL1: t(['TO.A', 'SV.A', 'FA.A', 'FF.A'], '', 'doc'), // UGC match
    polygonEdgeInside: t(true, '', 'pick'), // point on the boundary is covered
    upgradeCycles: t(2, 'cycles', 'doc'), // L1, L2 upgrades; L3+, floors, OBSERVED at once
    convectiveDowngradeMin: t(10, 'min', 'doc'), // after cone exit = first cycle with P_hit = 0 and site outside polygon + lead
    forecastDowngradeMin: t(20, 'min', 'docpick'), // Doc 15–20; upper end holds longer
    tieOrder: t(['convective', 'lightning', 'flash_flood', 'nuisance', 'initiation'], '', 'pick'), // after earliest ETA
    unknownRule: t('maxKnownElseUnknown', '', 'pick'), // if max known = L0 and any hazard UNKNOWN → site UNKNOWN
} as const;

/** Widens the literal types `as const` gives, so an override can carry another number. */
type Widen<T> = T extends number
    ? number
    : T extends string
      ? string
      : T extends boolean
        ? boolean
        : T extends readonly (infer U)[]
          ? readonly Widen<U>[]
          : T;
export type ThresholdValues = { [K in keyof typeof THRESHOLDS]: Widen<(typeof THRESHOLDS)[K]['v']> };
export const ringKm = (mi: number) => mi * MI_KM + THRESHOLDS.glmUKm.v;
export const deltaVEnabled = false; // no velocity or divergence feed in Stage 1
export const ariIngested = false; // FLASH ARI clause dropped until ingested
// Thresholds on stored fields are in the field's stored unit and are rounded
// to float16 once (f16round) in validatePolicy(); tests compare against that.
// The hash of THRESHOLDS goes into every Stage 6 record.
