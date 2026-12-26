/**
 * BusDataParser.js
 * ================
 * Entry point for the Bus Data pipeline.
 *
 * Usage:
 *   node Scripts/Bus/BusDataScraper/BusDataParser.js
 *   npm run bus
 *
 * Behaviour:
 *   - If TESTING_MODE=true in .env, skips fetching and reads from cached
 *     raw JSON files in ./Data/Raw/bus/.
 *   - Otherwise, fetches fresh data from DataMall and LTA website first.
 *
 * Reads (raw):
 *   ./Data/Raw/bus/datamall_stops.json    — DataMall /BusStops
 *   ./Data/Raw/bus/datamall_services.json — DataMall /BusServices
 *   ./Data/Raw/bus/datamall_routes.json   — DataMall /BusRoutes
 *   ./Data/Raw/bus/lta_stops.json         — LTA website bus_stops.xml
 *   ./Data/Raw/bus/lta_routes.json        — LTA website route XMLs (special svcs only)
 *   ./Data/Raw/bus/lta_route_lines.json   — KML / BusRouter polylines
 *
 * Writes (output):
 *   ./Data/Output/bus/stops.json
 *   ./Data/Output/bus/services.json
 *   ./Data/Output/bus/first_last_timings.json
 *   ./Data/Output/bus/first-last-timings/<stopCode>.json
 *   ./Data/Output/bus/route_lines.json
 *   ./Data/Output/bus/route-lines/<sanitizedSvc>.json
 *
 * Output formats:
 *   Stops:
 *     [{ id, Name, Road, cords: [lng, lat], Services: string[] }]
 *
 *   Services:
 *     { [serviceNo]: { name: "Origin ⇄/⟲ Destination", type, routes: string[][], fare?, schedule? } }
 */

'use strict';

require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const polyline = require('@mapbox/polyline');

const { fetchDatamallBusData } = require('./fetchDatamallBusData');
const { fetchLTABusData } = require('./fetchLTABusData');
const { fetchBusRouteLines, collapseBloatCycles } = require('./fetchBusRouteLines');
const { atomicWriteJSON } = require('./httpUtils');

const TESTING_MODE = process.env.TESTING_MODE === 'true';

// Generous Singapore + JB (Larkin Ter) coordinate bounds
const LAT_MIN = 1.10;
const LAT_MAX = 1.55;
const LNG_MIN = 103.50;
const LNG_MAX = 104.20;
const METERS_PER_DEG_LAT = 111320;

const STOP_NAME_ABBREV_RULES = [
    [/\bblock\b/g, 'blk'],
    [/\bblocks\b/g, 'blks'],
    [/\bopposite\b/g, 'opp'],
    [/\bbefore\b/g, 'bef'],
    [/\bafter\b/g, 'aft'],
    [/\bang\s+mo\s+kio\b/g, 'amk'],
    [/\bstation\b/g, 'stn'],
    [/\bcentre\b/g, 'ctr'],
    [/\bcenter\b/g, 'ctr'],
    [/\broad\b/g, 'rd'],
    [/\bavenue\b/g, 'ave'],
    [/\bdrive\b/g, 'dr'],
    [/\bgardens\b/g, 'gdns'],
    [/\bhospital\b/g, 'hosp'],
    [/\bbuilding\b/g, 'bldg'],
    [/\bterminal\b/g, 'ter'],
    [/\binterchange\b/g, 'int'],
    [/\bsingapore\b/g, "s'pore"],
];

const PRIVATE_PICKUP_STOP_RE =
    /\b(pick[\s-]*up|drop[\s-]*off|pudo|taxi\s*stand|coach\s*(bay|stand)|lobby|podium|a&e|entrance|duck\s*hub|ducktours|along\s+the\s+road|outside|in\s+front\s+of|car\s*park|shuttle\s+bus\s+stop)\b/i;

const LOCAL_LEG_MIN_METERS = 20;
const LOCAL_LEG_MAX_METERS = 1500;

const RAW_DIR = path.resolve(__dirname, '../../../Data/Raw/bus');
const OUTPUT_DIR = path.resolve(__dirname, '../../../Data/Output/bus');

const RAW = {
    dmStops: path.join(RAW_DIR, 'datamall_stops.json'),
    dmServices: path.join(RAW_DIR, 'datamall_services.json'),
    dmRoutes: path.join(RAW_DIR, 'datamall_routes.json'),
    ltaStops: path.join(RAW_DIR, 'lta_stops.json'),
    ltaServices: path.join(RAW_DIR, 'lta_services.json'),
    ltaRoutes: path.join(RAW_DIR, 'lta_routes.json'),
    routeLines: path.join(RAW_DIR, 'lta_route_lines.json'),
};

const OUT = {
    stops: path.join(OUTPUT_DIR, 'stops.json'),
    services: path.join(OUTPUT_DIR, 'services.json'),
    firstLastTimings: path.join(OUTPUT_DIR, 'first_last_timings.json'),
    firstLastTimingsDir: path.join(OUTPUT_DIR, 'first-last-timings'),
    routeLines: path.join(OUTPUT_DIR, 'route_lines.json'),
    routeLinesDir: path.join(OUTPUT_DIR, 'route-lines'),
};

// ─── Entry Point ──────────────────────────────────────────────────────────────

async function runBusPipeline() {
    console.log('====================================');
    console.log('  SG Bus Data Parser');
    console.log(TESTING_MODE ? '  [TESTING MODE — using cached data]' : '  [LIVE MODE — fetching fresh data]');
    console.log('====================================\n');

    if (!fs.existsSync(OUTPUT_DIR)) {
        fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    }

    if (!TESTING_MODE) {
        await fetchDatamallBusData();
        await fetchLTABusData();
        await fetchBusRouteLines();
    }

    await parseBusData();
}

if (require.main === module) {
    runBusPipeline().catch((err) => {
        console.error('[Bus] Pipeline failed:', err);
        process.exit(1);
    });
}

// ─── Geometry & Validation Helpers ────────────────────────────────────────────

function isValidCoord(lat, lng) {
    return (
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= LAT_MIN &&
        lat <= LAT_MAX &&
        lng >= LNG_MIN &&
        lng <= LNG_MAX
    );
}

function haversineDistance(lat1, lon1, lat2, lon2) {
    const toRad = (value) => (value * Math.PI) / 180;
    const R = 6371e3;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

/**
 * Sanitize a stop code or service key for safe use as a split-file filename.
 */
function sanitizeFilename(key) {
    return String(key).replace(/[\/\\:*?"<>|]/g, '_').trim();
}

/**
 * Atomically replace a split-output directory by writing into a sibling temp
 * directory first, backing up the existing dir, renaming into place, and
 * rolling back on failure.
 */
function atomicWriteSplitDir(dirPath, writeContentsFn) {
    const tmpDir = `${dirPath}.${process.pid}.tmp`;
    const bakDir = `${dirPath}.${process.pid}.bak`;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
        writeContentsFn(tmpDir);
        fs.rmSync(bakDir, { recursive: true, force: true });
        if (fs.existsSync(dirPath)) {
            fs.renameSync(dirPath, bakDir);
        }
        fs.renameSync(tmpDir, dirPath);
        fs.rmSync(bakDir, { recursive: true, force: true });
    } catch (err) {
        if (!fs.existsSync(dirPath) && fs.existsSync(bakDir)) {
            try {
                fs.renameSync(bakDir, dirPath);
            } catch {
                // ignore restore failure
            }
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
        throw err;
    }
}

function pointToPolylineMeters(lat, lng, coords) {
    if (!Array.isArray(coords) || coords.length === 0) return Infinity;
    if (coords.length === 1) {
        return haversineDistance(lat, lng, coords[0][0], coords[0][1]);
    }

    const mPerDegLng = METERS_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
    let bestDistSq = Infinity;

    for (let i = 0; i < coords.length - 1; i++) {
        const ax = (coords[i][1] - lng) * mPerDegLng;
        const ay = (coords[i][0] - lat) * METERS_PER_DEG_LAT;
        const bx = (coords[i + 1][1] - lng) * mPerDegLng;
        const by = (coords[i + 1][0] - lat) * METERS_PER_DEG_LAT;

        const dx = bx - ax;
        const dy = by - ay;
        const lenSq = dx * dx + dy * dy;
        let t = 0;
        if (lenSq > 0) {
            t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
        }

        const px = ax + t * dx;
        const py = ay + t * dy;
        const distSq = px * px + py * py;
        if (distSq < bestDistSq) bestDistSq = distSq;
    }

    return Math.sqrt(bestDistSq);
}

function collectStopCoords(routeStops, allStops) {
    const stopPts = [];
    for (const code of routeStops) {
        const stop = allStops[code];
        if (stop && Array.isArray(stop.cords) && stop.cords.length === 2) {
            stopPts.push([stop.cords[1], stop.cords[0]]);
        }
    }
    return stopPts;
}

function computeStopCoverage(pts, stopPts, maxDistMeters = 300) {
    if (!Array.isArray(stopPts) || stopPts.length === 0 || !Array.isArray(pts) || pts.length === 0) {
        return 0;
    }
    let within = 0;
    for (const [lat, lng] of stopPts) {
        if (pointToPolylineMeters(lat, lng, pts) <= maxDistMeters) {
            within++;
        }
    }
    return within / stopPts.length;
}

/**
 * Compute how many ordered stops can be matched monotonically forward along
 * a polyline using an earliest-valid-candidate scan.
 * For each stop, collects all vertex indices within 300m (ascending); if none
 * are within 300m, falls back to the single nearest vertex within 600m.
 */
function computeMonotoneProgress(pts, stopPts, initialPrevIdx = 0) {
    let prevIdx = initialPrevIdx;
    let matched = 0;
    let firstIdx = -1;
    let lastIdx = -1;

    for (let s = 0; s < stopPts.length; s++) {
        const [sLat, sLng] = stopPts[s];
        let chosen = -1;
        let bestDist = Infinity;
        let bestIdx = -1;

        for (let i = 0; i < pts.length; i++) {
            const d = haversineDistance(sLat, sLng, pts[i][0], pts[i][1]);
            if (d < bestDist) {
                bestDist = d;
                bestIdx = i;
            }
            if (chosen === -1 && i >= prevIdx && d <= 300) {
                chosen = i;
            }
        }

        if (chosen === -1 && bestDist <= 600 && bestIdx >= prevIdx) {
            chosen = bestIdx;
        }

        if (chosen !== -1) {
            if (firstIdx === -1) firstIdx = chosen;
            lastIdx = chosen;
            prevIdx = chosen;
            matched++;
        }
    }

    return { matched, firstIdx, lastIdx };
}

/**
 * Slice a parent service's oriented polyline to cover an ordered short-trip
 * stop sequence. Evaluates candidate starting passes of stop 0 (so stem-and-loop
 * parents select the exact outbound or return pass instead of spanning the loop),
 * then refines the start/end vertices to the closest point on the chosen pass.
 */
function sliceParentPolylineForStops(basePts, stopPts) {
    if (basePts.length < 2 || stopPts.length < 2) return null;

    // Build contiguous candidate index runs within 300m for the first stop
    const [startLat, startLng] = stopPts[0];
    const startCandidates = [];
    let runStart = -1;
    let bestInRunDist = Infinity;
    let bestInRunIdx = -1;

    for (let i = 0; i < basePts.length; i++) {
        const d = haversineDistance(startLat, startLng, basePts[i][0], basePts[i][1]);
        if (d <= 300) {
            if (runStart === -1) {
                runStart = i;
                bestInRunDist = d;
                bestInRunIdx = i;
            } else if (d < bestInRunDist) {
                bestInRunDist = d;
                bestInRunIdx = i;
            }
        } else if (runStart !== -1) {
            startCandidates.push(bestInRunIdx);
            runStart = -1;
        }
    }
    if (runStart !== -1) {
        startCandidates.push(bestInRunIdx);
    }

    // Fallback: single nearest vertex within 600m
    if (startCandidates.length === 0) {
        let bestDist = Infinity;
        let bestIdx = -1;
        for (let i = 0; i < basePts.length; i++) {
            const d = haversineDistance(startLat, startLng, basePts[i][0], basePts[i][1]);
            if (d < bestDist) {
                bestDist = d;
                bestIdx = i;
            }
        }
        if (bestDist <= 600 && bestIdx !== -1) {
            startCandidates.push(bestIdx);
        }
    }

    if (startCandidates.length === 0) return null;

    const restStops = stopPts.slice(1);
    const [endLat, endLng] = stopPts[stopPts.length - 1];
    let bestSlice = null;

    for (const vStart of startCandidates) {
        const prog = computeMonotoneProgress(basePts, restStops, vStart);
        const totalMatched = 1 + prog.matched;
        if (prog.lastIdx <= vStart) continue;

        // Refine end vertex to the closest vertex in the contiguous <=300m run around prog.lastIdx
        let vEnd = prog.lastIdx;
        let bestEndDist = haversineDistance(endLat, endLng, basePts[vEnd][0], basePts[vEnd][1]);
        if (bestEndDist <= 300) {
            for (let i = vEnd + 1; i < basePts.length; i++) {
                const d = haversineDistance(endLat, endLng, basePts[i][0], basePts[i][1]);
                if (d > 300) break;
                if (d < bestEndDist) {
                    bestEndDist = d;
                    vEnd = i;
                }
            }
        }
        if (vEnd <= vStart) continue;

        const span = vEnd - vStart;
        if (
            !bestSlice ||
            totalMatched > bestSlice.matched ||
            (totalMatched === bestSlice.matched && span < bestSlice.span)
        ) {
            bestSlice = { matched: totalMatched, span, vStart, vEnd };
        }
    }

    if (!bestSlice) return null;
    const sliced = basePts.slice(bestSlice.vStart, bestSlice.vEnd + 1);
    return sliced.length >= 2 ? sliced : null;
}

function computeStepDirectionScore(pts, stopPts) {
    let prevIdx = -1;
    let up = 0;
    let down = 0;

    for (let s = 0; s < stopPts.length; s++) {
        const [sLat, sLng] = stopPts[s];
        let bestDist = Infinity;
        let bestIdx = 0;
        for (let i = 0; i < pts.length; i++) {
            const d = haversineDistance(sLat, sLng, pts[i][0], pts[i][1]);
            if (d < bestDist) {
                bestDist = d;
                bestIdx = i;
            }
        }
        if (prevIdx !== -1) {
            if (bestIdx > prevIdx) up++;
            else if (bestIdx < prevIdx) down++;
        }
        prevIdx = bestIdx;
    }

    return up - down;
}

/**
 * Check if an encoded polyline runs in reverse relative to its ordered route
 * stops using monotone progression scoring, and reverse it if so.
 * Breaks exact ties using endpoint distance (non-loops) and consecutive
 * nearest-vertex step direction (antisymmetric & idempotent).
 */
function orientPolylineToStops(encodedPoly, routeStops, allStops) {
    if (!encodedPoly || !Array.isArray(routeStops) || routeStops.length < 2) {
        return encodedPoly;
    }

    const pts = polyline.decode(encodedPoly);
    if (pts.length < 2) return encodedPoly;

    const stopPts = collectStopCoords(routeStops, allStops);
    if (stopPts.length < 2) return encodedPoly;

    const isLoop =
        routeStops[0] === routeStops[routeStops.length - 1] ||
        haversineDistance(
            stopPts[0][0],
            stopPts[0][1],
            stopPts[stopPts.length - 1][0],
            stopPts[stopPts.length - 1][1]
        ) < 300;

    const revPts = pts.slice().reverse();
    const fwd = computeMonotoneProgress(pts, stopPts);
    const rev = computeMonotoneProgress(revPts, stopPts);

    let shouldReverse = false;
    if (isLoop) {
        if (rev.matched >= fwd.matched + 2) {
            shouldReverse = true;
        } else if (rev.matched === fwd.matched) {
            const fwdScore = computeStepDirectionScore(pts, stopPts);
            const revScore = computeStepDirectionScore(revPts, stopPts);
            shouldReverse = revScore > fwdScore;
        }
    } else if (rev.matched > fwd.matched) {
        shouldReverse = true;
    } else if (rev.matched === fwd.matched) {
        const fwdCost =
            haversineDistance(stopPts[0][0], stopPts[0][1], pts[0][0], pts[0][1]) +
            haversineDistance(
                stopPts[stopPts.length - 1][0],
                stopPts[stopPts.length - 1][1],
                pts[pts.length - 1][0],
                pts[pts.length - 1][1]
            );
        const revCost =
            haversineDistance(
                stopPts[0][0],
                stopPts[0][1],
                pts[pts.length - 1][0],
                pts[pts.length - 1][1]
            ) +
            haversineDistance(
                stopPts[stopPts.length - 1][0],
                stopPts[stopPts.length - 1][1],
                pts[0][0],
                pts[0][1]
            );
        if (Math.abs(revCost - fwdCost) > 10) {
            shouldReverse = revCost < fwdCost;
        } else {
            const fwdScore = computeStepDirectionScore(pts, stopPts);
            const revScore = computeStepDirectionScore(revPts, stopPts);
            if (revScore !== fwdScore) {
                shouldReverse = revScore > fwdScore;
            } else {
                shouldReverse = revCost < fwdCost;
            }
        }
    }

    if (!shouldReverse) return encodedPoly;
    return polyline.encode(revPts);
}

function normalizeBusStopName(name) {
    let s = String(name || '').trim().toLowerCase();
    for (const [re, rep] of STOP_NAME_ABBREV_RULES) {
        s = s.replace(re, rep);
    }
    return s.replace(/\s+/g, ' ').trim();
}

function isPrivatePickupStopName(name) {
    const s = String(name || '').trim();
    if (/^bus[\s-]*stop\b/i.test(s)) return false;
    return PRIVATE_PICKUP_STOP_RE.test(s);
}

/**
 * Compute a local unit travel vector [east, north] for a road leg between two
 * stops, ignoring very short (<20m) or expressway-scale (>1500m) jumps.
 */
function unitLocalLegVector(from, to) {
    if (!from || !to) return null;
    const dist = haversineDistance(from[0], from[1], to[0], to[1]);
    if (dist <= LOCAL_LEG_MIN_METERS || dist > LOCAL_LEG_MAX_METERS) return null;
    const cosLat = Math.cos((((from[0] + to[0]) / 2) * Math.PI) / 180);
    const dx = (to[1] - from[1]) * cosLat;
    const dy = to[0] - from[0];
    const len = Math.hypot(dx, dy);
    return len > 0 ? [dx / len, dy / len] : null;
}

/**
 * Compute a reliable local road travel unit vector at `curCoord` from its
 * immediate predecessor/successor legs. Returns null on sharp turns (>60 deg)
 * where inbound and outbound legs disagree, or when no local leg exists.
 */
function computeLocalTravelVector(prevCoord, curCoord, nextCoord) {
    const uIn = unitLocalLegVector(prevCoord, curCoord);
    const uOut = unitLocalLegVector(curCoord, nextCoord);
    if (uIn && uOut) {
        if (uIn[0] * uOut[0] + uIn[1] * uOut[1] < 0.5) return null;
        const sx = uIn[0] + uOut[0];
        const sy = uIn[1] + uOut[1];
        const len = Math.hypot(sx, sy);
        return len > 0 ? [sx / len, sy / len] : null;
    }
    return uIn || uOut || null;
}

function avgDirectionDot(ltaVecs, dmVec) {
    if (!Array.isArray(ltaVecs) || ltaVecs.length === 0 || !dmVec) return null;
    let sum = 0;
    for (const v of ltaVecs) {
        sum += v[0] * dmVec[0] + v[1] * dmVec[1];
    }
    return sum / ltaVecs.length;
}

// ─── Parser ───────────────────────────────────────────────────────────────────

async function parseBusData() {
    console.log('[Parser] Loading raw data files...');

    const dmStopsRaw = JSON.parse(fs.readFileSync(RAW.dmStops, 'utf8'));
    const dmServicesRaw = JSON.parse(fs.readFileSync(RAW.dmServices, 'utf8'));
    const dmRoutesRaw = JSON.parse(fs.readFileSync(RAW.dmRoutes, 'utf8'));
    const ltaStopsRaw = JSON.parse(fs.readFileSync(RAW.ltaStops, 'utf8'));
    const ltaRoutesRaw = JSON.parse(fs.readFileSync(RAW.ltaRoutes, 'utf8'));

    console.log(
        `  DataMall: ${dmStopsRaw.length} stops, ${dmServicesRaw.length} service records, ${dmRoutesRaw.length} route-stop records`
    );
    console.log(
        `  LTA XML:  ${ltaStopsRaw.length} stops, ${Object.keys(ltaRoutesRaw).length} special service routes`
    );

    // ── 1. Build stop lookup maps ────────────────────────────────────────────

    const dmStopMap = {};
    for (const s of dmStopsRaw) {
        if (!s || !s.BusStopCode) continue;
        dmStopMap[s.BusStopCode] = s;
    }

    const ltaStopMap = {};
    for (const s of ltaStopsRaw) {
        if (!s || !s.code) continue;
        ltaStopMap[s.code] = s;
    }

    // Helper: lookup valid coord [lat, lng] for any stop code before dedup
    const getKnownValidCoord = (code) => {
        const dm = dmStopMap[code];
        if (dm && isValidCoord(dm.Latitude, dm.Longitude)) {
            return [dm.Latitude, dm.Longitude];
        }
        const lta = ltaStopMap[code];
        if (lta && isValidCoord(lta.lat, lta.lng)) {
            return [lta.lat, lta.lng];
        }
        return null;
    };

    // ── 1b. Build DataMall service metadata & route sequences early ──────────
    // Needed before stop dedup to compute consensus DM stop travel vectors and
    // consecutive route triplets (prev → X → next) for directional/sandwich matching.

    const dmServicesByNo = {};
    for (const s of dmServicesRaw) {
        if (!s || !s.ServiceNo) continue;
        if (!dmServicesByNo[s.ServiceNo]) dmServicesByNo[s.ServiceNo] = [];
        dmServicesByNo[s.ServiceNo].push(s);
    }

    const dmRoutesByNo = {};
    for (const r of dmRoutesRaw) {
        if (!r || !r.ServiceNo || !r.BusStopCode) continue;
        const svc = r.ServiceNo;
        const dir = Number(r.Direction) || 1;
        if (!dmRoutesByNo[svc]) dmRoutesByNo[svc] = {};
        if (!dmRoutesByNo[svc][dir]) dmRoutesByNo[svc][dir] = [];
        dmRoutesByNo[svc][dir].push({ seq: Number(r.StopSequence), code: r.BusStopCode });
    }
    for (const svc of Object.keys(dmRoutesByNo)) {
        for (const dir of Object.keys(dmRoutesByNo[svc])) {
            dmRoutesByNo[svc][dir].sort((a, b) => a.seq - b.seq);
            dmRoutesByNo[svc][dir] = dmRoutesByNo[svc][dir].map((r) => r.code);
        }
    }

    const dmVecSumByStop = new Map();
    const dmSandwichByPair = new Map();
    for (const dirs of Object.values(dmRoutesByNo)) {
        for (const seq of Object.values(dirs)) {
            for (let i = 0; i < seq.length; i++) {
                const code = seq[i];
                const cur = getKnownValidCoord(code);
                if (!cur) continue;
                const prev = i > 0 ? getKnownValidCoord(seq[i - 1]) : null;
                const next = i + 1 < seq.length ? getKnownValidCoord(seq[i + 1]) : null;
                const vec = computeLocalTravelVector(prev, cur, next);
                if (vec) {
                    const acc = dmVecSumByStop.get(code) || { x: 0, y: 0, n: 0 };
                    acc.x += vec[0];
                    acc.y += vec[1];
                    acc.n += 1;
                    dmVecSumByStop.set(code, acc);
                }
                if (i > 0 && i + 1 < seq.length) {
                    const pairKey = `${seq[i - 1]}|${seq[i + 1]}`;
                    if (!dmSandwichByPair.has(pairKey)) dmSandwichByPair.set(pairKey, new Set());
                    dmSandwichByPair.get(pairKey).add(code);
                }
            }
        }
    }

    const dmStopVectors = new Map();
    for (const [code, acc] of dmVecSumByStop) {
        const len = Math.hypot(acc.x, acc.y);
        // Require routes through this stop to agree on heading (mean resultant length >= 0.5)
        if (acc.n > 0 && len / acc.n >= 0.5) {
            dmStopVectors.set(code, [acc.x / len, acc.y / len]);
        }
    }

    // Collect neighboring valid stop coordinates, local road travel vectors, and
    // immediate neighbor pairs for non-standard stops on LTA-only special services.
    const adjacentCoordsByStop = new Map();
    const travelVectorsByStop = new Map();
    const neighborPairsByStop = new Map();
    for (const [svcKey, info] of Object.entries(ltaRoutesRaw)) {
        if (dmServicesByNo[svcKey]) continue;
        for (const dir of info.directions || []) {
            const stops = dir.stops || [];
            for (let i = 0; i < stops.length; i++) {
                const code = stops[i];
                if (!code || !code.startsWith('-')) continue;
                const neighbors = [];
                for (let offset = 1; offset <= 2; offset++) {
                    if (i - offset >= 0) {
                        const c = getKnownValidCoord(stops[i - offset]);
                        if (c) neighbors.push(c);
                    }
                    if (i + offset < stops.length) {
                        const c = getKnownValidCoord(stops[i + offset]);
                        if (c) neighbors.push(c);
                    }
                }
                if (neighbors.length > 0) {
                    if (!adjacentCoordsByStop.has(code)) adjacentCoordsByStop.set(code, []);
                    adjacentCoordsByStop.get(code).push(...neighbors);
                }

                const curCoord = getKnownValidCoord(code);
                const prevCoord = i > 0 ? getKnownValidCoord(stops[i - 1]) : null;
                const nextCoord = i + 1 < stops.length ? getKnownValidCoord(stops[i + 1]) : null;
                const localVec = curCoord ? computeLocalTravelVector(prevCoord, curCoord, nextCoord) : null;
                if (localVec) {
                    if (!travelVectorsByStop.has(code)) travelVectorsByStop.set(code, []);
                    travelVectorsByStop.get(code).push(localVec);
                }

                if (i > 0 && i + 1 < stops.length) {
                    if (!neighborPairsByStop.has(code)) neighborPairsByStop.set(code, []);
                    neighborPairsByStop.get(code).push([stops[i - 1], stops[i + 1]]);
                }
            }
        }
    }

    // ── 1a. Build non-standard → standard stop code remapping ────────────────
    const ltaNonStandard = ltaStopsRaw.filter((s) => s && s.code && s.code.startsWith('-'));
    const dmStandard = dmStopsRaw
        .filter((s) => s && s.BusStopCode && isValidCoord(s.Latitude, s.Longitude))
        .map((std) => ({
            std,
            normName: normalizeBusStopName(std.Description),
        }));
    const nonStandardToStandard = {};
    let invalidCoordRemapped = 0;
    let proximityRemapped = 0;
    let sandwichRemapped = 0;

    const findNearbyDmStops = (lat, lng, maxDistMeters) => {
        const degTol = (maxDistMeters + 40) / METERS_PER_DEG_LAT;
        const nearby = [];
        for (const { std } of dmStandard) {
            if (Math.abs(std.Latitude - lat) > degTol || Math.abs(std.Longitude - lng) > degTol) {
                continue;
            }
            const dist = haversineDistance(lat, lng, std.Latitude, std.Longitude);
            if (dist <= maxDistMeters) {
                nearby.push({ std, dist });
            }
        }
        nearby.sort((a, b) => a.dist - b.dist);
        return nearby;
    };

    // Pass 1: Tier 1 (normalized name <=200m), Tier 2 (exact coord <=5m),
    // Tier 3 (<=30m with DM direction agreement & LHT road-side verification),
    // and invalid-coord recovery.
    for (const ns of ltaNonStandard) {
        const nsNormName = normalizeBusStopName(ns.name);
        if (!nsNormName) continue;

        const nameMatches = dmStandard.filter((entry) => entry.normName === nsNormName);

        if (isValidCoord(ns.lat, ns.lng)) {
            // Tier 1: Normalized name match within 200m
            if (nameMatches.length > 0) {
                const validMatches = [];
                for (const { std } of nameMatches) {
                    const dist = haversineDistance(ns.lat, ns.lng, std.Latitude, std.Longitude);
                    if (dist <= 200) {
                        validMatches.push({ std, dist });
                    }
                }
                if (validMatches.length > 0) {
                    validMatches.sort((a, b) => a.dist - b.dist);
                    nonStandardToStandard[ns.code] = validMatches[0].std.BusStopCode;
                    continue;
                }
            }

            // Skip proximity-only remapping for genuinely private pick-up/drop-off/coach/lobby points
            if (isPrivatePickupStopName(ns.name)) continue;

            const nearby = findNearbyDmStops(ns.lat, ns.lng, 60);
            if (nearby.length === 0) continue;

            // Tier 2: Exact-coordinate match (<=5m) — same stop pole after a rename
            if (nearby[0].dist <= 5) {
                nonStandardToStandard[ns.code] = nearby[0].std.BusStopCode;
                proximityRemapped++;
                continue;
            }

            // Tier 3: Close proximity (<=30m) verified against DM travel direction & SG LHT geometry
            if (nearby[0].dist <= 30) {
                const ltaVecs = travelVectorsByStop.get(ns.code) || [];
                const closeCandidates = nearby.filter((x) => x.dist <= 35);

                // Tier 3a: Unique standard stop within 35m (2nd > 50m), direction-compatible
                if (closeCandidates.length === 1 && (!nearby[1] || nearby[1].dist > 50)) {
                    const cand = nearby[0].std;
                    const dot = avgDirectionDot(ltaVecs, dmStopVectors.get(cand.BusStopCode));
                    if (dot === null || dot >= 0.3) {
                        nonStandardToStandard[ns.code] = cand.BusStopCode;
                        proximityRemapped++;
                        continue;
                    }
                }

                // Tier 3b: Pair of opposite-side stops on the same road, disambiguated via
                // Singapore left-hand-traffic cross product AND DM travel-direction agreement
                if (closeCandidates.length === 2 && ltaVecs.length > 0) {
                    const road0 = (closeCandidates[0].std.RoadName || '').trim().toLowerCase();
                    const road1 = (closeCandidates[1].std.RoadName || '').trim().toLowerCase();
                    if (road0 && road0 === road1) {
                        const cosLat = Math.cos((ns.lat * Math.PI) / 180);
                        const midLat = (closeCandidates[0].std.Latitude + closeCandidates[1].std.Latitude) / 2;
                        const midLng = (closeCandidates[0].std.Longitude + closeCandidates[1].std.Longitude) / 2;

                        const passing = [];
                        for (const cand of closeCandidates) {
                            let leftVotes = 0;
                            for (const v of ltaVecs) {
                                const px = (cand.std.Longitude - midLng) * cosLat;
                                const py = cand.std.Latitude - midLat;
                                // 2D cross product > 0 means candidate lies to the LEFT of travel vector (SG LHT)
                                const cross = v[0] * py - v[1] * px;
                                if (cross > 0) leftVotes++;
                                else if (cross < 0) leftVotes--;
                            }
                            if (leftVotes <= 0) continue;

                            const dot = avgDirectionDot(ltaVecs, dmStopVectors.get(cand.std.BusStopCode));
                            if (dot !== null && dot < 0.3) continue;

                            passing.push(cand);
                        }

                        // Require unique winner that doesn't contradict proximity (>5m farther than closest stop)
                        if (
                            passing.length === 1 &&
                            passing[0].dist <= 30 &&
                            passing[0].dist <= closeCandidates[0].dist + 5
                        ) {
                            nonStandardToStandard[ns.code] = passing[0].std.BusStopCode;
                            proximityRemapped++;
                        }
                    }
                }
            }
        } else {
            // Upstream coordinate is corrupt/missing — discard it and attempt safe name-based recovery
            if (nameMatches.length === 1) {
                nonStandardToStandard[ns.code] = nameMatches[0].std.BusStopCode;
                invalidCoordRemapped++;
                console.warn(
                    `  [Dedup] Stop ${ns.code} ("${ns.name}") had invalid coords (${ns.lat}, ${ns.lng}); remapped via unique name match → ${nameMatches[0].std.BusStopCode}`
                );
            } else if (nameMatches.length > 1) {
                const adj = adjacentCoordsByStop.get(ns.code);
                if (adj && adj.length > 0) {
                    const avgLat = adj.reduce((s, p) => s + p[0], 0) / adj.length;
                    const avgLng = adj.reduce((s, p) => s + p[1], 0) / adj.length;
                    const scored = nameMatches
                        .map(({ std }) => ({
                            std,
                            dist: haversineDistance(avgLat, avgLng, std.Latitude, std.Longitude),
                        }))
                        .sort((a, b) => a.dist - b.dist);
                    if (scored[0].dist <= 5000) {
                        nonStandardToStandard[ns.code] = scored[0].std.BusStopCode;
                        invalidCoordRemapped++;
                        console.warn(
                            `  [Dedup] Stop ${ns.code} ("${ns.name}") had invalid coords (${ns.lat}, ${ns.lng}); remapped via route-neighbor proximity → ${scored[0].std.BusStopCode}`
                        );
                    }
                }
            }
        }
    }

    // Pass 2 (Tier 4): Route-neighbor sandwiching (prev → X → next in DataMall routes)
    // safely recovers renamed/slightly relocated stops (<=100m) and sharp-turn corners
    // when X is also within 5m of the closest DataMall stop.
    const pass1Remaps = { ...nonStandardToStandard };
    for (const ns of ltaNonStandard) {
        if (nonStandardToStandard[ns.code]) continue;
        if (!normalizeBusStopName(ns.name)) continue;
        if (!isValidCoord(ns.lat, ns.lng) || isPrivatePickupStopName(ns.name)) continue;

        const pairs = neighborPairsByStop.get(ns.code);
        if (!pairs || pairs.length === 0) continue;

        const nearby = findNearbyDmStops(ns.lat, ns.lng, 100);
        if (nearby.length === 0) continue;
        const nearestDmDist = nearby[0].dist;

        const sandwichMatches = new Set();
        for (const [prevCode, nextCode] of pairs) {
            const resolvedPrev = pass1Remaps[prevCode] || prevCode;
            const resolvedNext = pass1Remaps[nextCode] || nextCode;
            const mids = dmSandwichByPair.get(`${resolvedPrev}|${resolvedNext}`);
            if (!mids) continue;
            for (const midCode of mids) {
                const dm = dmStopMap[midCode];
                if (!dm || !isValidCoord(dm.Latitude, dm.Longitude)) continue;
                const dist = haversineDistance(ns.lat, ns.lng, dm.Latitude, dm.Longitude);
                if (dist <= 100 && dist <= nearestDmDist + 5) {
                    sandwichMatches.add(midCode);
                }
            }
        }

        if (sandwichMatches.size === 1) {
            nonStandardToStandard[ns.code] = [...sandwichMatches][0];
            sandwichRemapped++;
        }
    }

    console.log(
        `  Stop dedup table: ${Object.keys(nonStandardToStandard).length} non-standard codes remapped (${proximityRemapped} via proximity/LHT, ${sandwichRemapped} via route sandwich, ${invalidCoordRemapped} recovered from invalid coords)`
    );

    const resolveCode = (code) => nonStandardToStandard[code] || code;

    // Merged stop map: DataMall takes priority for overlapping codes;
    // LTA website fills in valid special stops (Premium/Shuttle etc.)
    const allStops = {}; // code → { id, Name, Road, cords, Services: Set }

    for (const [code, s] of Object.entries(ltaStopMap)) {
        if (nonStandardToStandard[code]) continue;
        if (!isValidCoord(s.lat, s.lng)) {
            console.warn(
                `  [Stops] Skipping LTA stop ${code} ("${s.name}") with invalid coordinates (${s.lat}, ${s.lng})`
            );
            continue;
        }
        allStops[code] = {
            id: code,
            Name: s.name || code,
            Road: '',
            cords: [Number(s.lng), Number(s.lat)],
            Services: new Set(),
        };
    }
    for (const [code, s] of Object.entries(dmStopMap)) {
        if (!isValidCoord(s.Latitude, s.Longitude)) {
            console.warn(
                `  [Stops] Skipping DataMall stop ${code} ("${s.Description}") with invalid coordinates (${s.Latitude}, ${s.Longitude})`
            );
            continue;
        }
        allStops[code] = {
            id: s.BusStopCode,
            Name: s.Description || s.BusStopCode,
            Road: s.RoadName || '',
            cords: [Number(s.Longitude), Number(s.Latitude)],
            Services: new Set(),
        };
    }

    const stopNameMap = {};
    for (const [code, s] of Object.entries(allStops)) {
        stopNameMap[code] = s.Name;
    }

    // ── 4. Build services output ─────────────────────────────────────────────

    console.log('[Parser] Building services...');
    const servicesOutput = {};
    const serviceDirNumbers = {}; // svcKey -> ordered array of direction numbers matching servicesOutput[svcKey].routes

    // 4a. DataMall services (Trunk, Feeder, Express, City-Link, etc.)
    for (const [svcNo, dirs] of Object.entries(dmServicesByNo)) {
        const routeDirs = dmRoutesByNo[svcNo] || {};
        const sortedDirs = Object.keys(routeDirs)
            .map(Number)
            .sort((a, b) => a - b);

        const routes = [];
        const dirNums = [];
        for (const dir of sortedDirs) {
            const rawSeq = routeDirs[dir] || [];
            const validSeq = [];
            const stripped = [];
            for (const code of rawSeq) {
                if (allStops[code]) validSeq.push(code);
                else stripped.push(code);
            }
            if (stripped.length > 0) {
                console.warn(
                    `  [Routes] Stripped ${stripped.length} unresolved stop(s) from DataMall service ${svcNo} dir ${dir}: ${stripped.join(', ')}`
                );
            }
            if (validSeq.length > 0) {
                routes.push(validSeq);
                dirNums.push(dir);
            }
        }
        if (routes.length === 0) continue;

        const name = buildServiceName(svcNo, dirs, stopNameMap);
        const type = mapBusType(dirs[0].Category);
        servicesOutput[svcNo] = { name, type, routes };
        serviceDirNumbers[svcNo] = dirNums;
    }

    // 4b. LTA-only special services (Premium, City Direct, Shuttle)
    for (const [key, info] of Object.entries(ltaRoutesRaw)) {
        if (servicesOutput[key]) continue;
        if (!info || !Array.isArray(info.directions) || info.directions.length === 0) continue;

        const routes = [];
        const dirNums = [];

        info.directions.forEach((d, idx) => {
            const resolved = (d.stops || []).map(resolveCode);
            const validSeq = [];
            const stripped = [];
            for (const code of resolved) {
                if (allStops[code]) {
                    if (validSeq[validSeq.length - 1] !== code) {
                        validSeq.push(code);
                    }
                } else {
                    stripped.push(code);
                }
            }
            if (stripped.length > 0) {
                console.warn(
                    `  [Routes] Stripped ${stripped.length} unresolved ghost stop(s) from special service "${key}" dir ${idx + 1}: ${stripped.join(', ')}`
                );
            }
            if (validSeq.length >= 2) {
                routes.push(validSeq);
                dirNums.push(idx + 1);
            }
        });

        if (routes.length === 0) continue;

        const isDescriptionKey = key !== info.number;
        const name = isDescriptionKey
            ? key
            : info.description || buildSpecialServiceName(key, info.directions);

        servicesOutput[key] = {
            name,
            type: mapBusType(info.category),
            routes,
        };
        serviceDirNumbers[key] = dirNums;

        if (info.fare) servicesOutput[key].fare = info.fare;
        if (info.schedule) servicesOutput[key].schedule = info.schedule;
    }

    console.log(`  Built ${Object.keys(servicesOutput).length} services`);

    // ── 5. Build stop → services mapping ─────────────────────────────────────

    console.log('[Parser] Mapping stops to services...');
    for (const [svcNo, svc] of Object.entries(servicesOutput)) {
        for (const route of svc.routes) {
            for (const stopCode of route) {
                if (allStops[stopCode]) {
                    allStops[stopCode].Services.add(svcNo);
                }
            }
        }
    }

    // ── 6. Build stops output ─────────────────────────────────────────────────

    console.log('[Parser] Building stops...');

    // Output all DataMall stops + any special stops that appear in service routes
    const stopsOutput = Object.values(allStops)
        .filter((s) => (dmStopMap[s.id] || s.Services.size > 0) && Array.isArray(s.cords) && s.cords.length === 2)
        .map((s) => ({
            id: s.id,
            Name: s.Name,
            Road: s.Road || '',
            cords: s.cords,
            Services: [...s.Services].sort(sortServiceNumbers),
        }))
        .sort((a, b) => a.id.localeCompare(b.id));

    console.log(`  Built ${stopsOutput.length} stops`);

    // ── 7. Build first and last timings by stop ─────────────────────────────

    console.log('[Parser] Building first & last bus timings by stop...');
    const firstLastTimingsOutput = {};

    const minSeqMap = {};
    const maxSeqMap = {};
    for (const r of dmRoutesRaw) {
        const dir = Number(r.Direction) || 1;
        const seq = Number(r.StopSequence);
        const key = `${r.ServiceNo}:${dir}`;
        if (minSeqMap[key] === undefined || seq < minSeqMap[key]) {
            minSeqMap[key] = seq;
        }
        if (maxSeqMap[key] === undefined || seq > maxSeqMap[key]) {
            maxSeqMap[key] = seq;
        }
    }

    const cleanTiming = (val) => {
        if (typeof val !== 'string') return '-';
        const trimmed = val.trim();
        return trimmed || '-';
    };

    const timingsByStopAndService = {};
    for (const r of dmRoutesRaw) {
        const stopCode = r.BusStopCode;
        if (!stopCode || !allStops[stopCode]) continue;

        if (!timingsByStopAndService[stopCode]) {
            timingsByStopAndService[stopCode] = {};
        }
        if (!timingsByStopAndService[stopCode][r.ServiceNo]) {
            timingsByStopAndService[stopCode][r.ServiceNo] = [];
        }

        timingsByStopAndService[stopCode][r.ServiceNo].push({
            rawDir: Number(r.Direction) || 1,
            seq: Number(r.StopSequence),
            busStopCode: stopCode,
            serviceNo: r.ServiceNo,
            WD: {
                First: cleanTiming(r.WD_FirstBus),
                Last: cleanTiming(r.WD_LastBus),
            },
            SAT: {
                First: cleanTiming(r.SAT_FirstBus),
                Last: cleanTiming(r.SAT_LastBus),
            },
            'SUN / PH': {
                First: cleanTiming(r.SUN_FirstBus),
                Last: cleanTiming(r.SUN_LastBus),
            },
        });
    }

    for (const [stopCode, serviceMap] of Object.entries(timingsByStopAndService)) {
        firstLastTimingsOutput[stopCode] = [];
        const sortedServices = Object.keys(serviceMap).sort(sortServiceNumbers);

        for (const svcNo of sortedServices) {
            const items = serviceMap[svcNo];
            items.sort((a, b) => a.rawDir - b.rawDir || a.seq - b.seq);

            items.forEach((item, index) => {
                const label = buildFirstLastLabel(
                    item,
                    items,
                    dmServicesByNo,
                    stopNameMap,
                    minSeqMap,
                    maxSeqMap
                );
                firstLastTimingsOutput[stopCode].push({
                    serviceNo: svcNo,
                    direction: index + 1,
                    label,
                    WD: item.WD,
                    SAT: item.SAT,
                    'SUN / PH': item['SUN / PH'],
                });
            });
        }
    }

    // ── 8. Process route polylines ────────────────────────────────────────────
    console.log('[Parser] Processing route polylines...');
    let routeLinesRaw = {};
    if (fs.existsSync(RAW.routeLines)) {
        try {
            routeLinesRaw = JSON.parse(fs.readFileSync(RAW.routeLines, 'utf8'));
        } catch (e) {
            console.warn(`[Parser] Warning: Failed to read ${RAW.routeLines}: ${e.message}`);
        }
    } else if (TESTING_MODE) {
        console.warn(`[Parser] TESTING_MODE=true and ${RAW.routeLines} is missing; skipping route line generation.`);
    } else {
        routeLinesRaw = await fetchBusRouteLines();
    }

    const routeLinesOutput = {};
    const sortedServices = Object.keys(servicesOutput).sort(sortServiceNumbers);
    let reversedFixedCount = 0;
    let debloatedCount = 0;

    for (const svcNo of sortedServices) {
        const svcMeta = servicesOutput[svcNo];
        const rawEntry = routeLinesRaw[svcNo];
        if (!rawEntry) continue;

        // Support explicit direction-keyed object { "1": "...", "2": "..." } as well as legacy array
        let dirPolyPairs = [];
        if (Array.isArray(rawEntry)) {
            rawEntry.forEach((poly, idx) => {
                if (typeof poly === 'string' && poly.length > 0) {
                    dirPolyPairs.push({ dirNum: idx + 1, poly });
                }
            });
        } else if (typeof rawEntry === 'object') {
            dirPolyPairs = Object.entries(rawEntry)
                .map(([k, poly]) => ({ dirNum: Number(k), poly }))
                .filter((x) => Number.isFinite(x.dirNum) && typeof x.poly === 'string' && x.poly.length > 0)
                .sort((a, b) => a.dirNum - b.dirNum);
        }

        if (dirPolyPairs.length === 0) continue;

        const dirNums = serviceDirNumbers[svcNo] || svcMeta.routes.map((_, idx) => idx + 1);
        const routesList = [];

        for (const { dirNum, poly } of dirPolyPairs) {
            // Collapse any bloat cycles present in an unpruned cache
            let cleanPoly = poly;
            try {
                const decoded = polyline.decode(poly);
                const collapsed = collapseBloatCycles(decoded);
                if (collapsed.length < decoded.length && collapsed.length >= 2) {
                    cleanPoly = polyline.encode(collapsed);
                    debloatedCount++;
                }
            } catch {
                // leave cleanPoly as-is
            }

            // Find matching route sequence index for this explicit direction number
            let routeIdx = dirNums.indexOf(dirNum);
            if (routeIdx === -1 && dirNum - 1 < svcMeta.routes.length) {
                routeIdx = dirNum - 1;
            }
            const routeSeq = routeIdx >= 0 ? svcMeta.routes[routeIdx] : null;
            const orientedPoly = routeSeq
                ? orientPolylineToStops(cleanPoly, routeSeq, allStops)
                : cleanPoly;

            if (orientedPoly !== cleanPoly) {
                reversedFixedCount++;
            }

            const label = buildRouteDirectionLabel(
                svcNo,
                svcMeta,
                routeIdx >= 0 ? routeIdx : dirNum - 1,
                stopNameMap
            );

            routesList.push({
                direction: dirNum,
                name: label,
                polyline: orientedPoly,
            });
        }

        if (routesList.length > 0) {
            routeLinesOutput[svcNo] = routesList;
        }
    }

    if (debloatedCount > 0) {
        console.log(`  Collapsed bloat cycles on ${debloatedCount} cached bus polyline(s)`);
    }
    if (reversedFixedCount > 0) {
        console.log(`  Fixed orientation on ${reversedFixedCount} reversed bus polyline(s)`);
    }

    // 8b. Short-trip parent polyline slicing recovery for incomplete (<85%) variants
    let shortTripRecoveredCount = 0;
    for (const [svcNo, routesList] of Object.entries(routeLinesOutput)) {
        const baseSvc = svcNo.replace(/[A-Z]$/i, '');
        if (baseSvc === svcNo || !servicesOutput[baseSvc] || !routeLinesOutput[baseSvc]) {
            continue;
        }

        const svcMeta = servicesOutput[svcNo];
        const dirNums = serviceDirNumbers[svcNo] || svcMeta.routes.map((_, idx) => idx + 1);
        const baseMeta = servicesOutput[baseSvc];
        const baseDirNums =
            serviceDirNumbers[baseSvc] || baseMeta.routes.map((_, idx) => idx + 1);

        for (const entry of routesList) {
            let routeIdx = dirNums.indexOf(entry.direction);
            if (routeIdx === -1 && entry.direction - 1 < svcMeta.routes.length) {
                routeIdx = entry.direction - 1;
            }
            const routeSeq = routeIdx >= 0 ? svcMeta.routes[routeIdx] : null;
            if (!routeSeq || routeSeq.length < 2) continue;

            const stopPts = collectStopCoords(routeSeq, allStops);
            if (stopPts.length < 2) continue;

            let existingPts = [];
            try {
                existingPts = polyline.decode(entry.polyline);
            } catch {}
            const existingCov = computeStopCoverage(existingPts, stopPts, 300);
            const existingFirstDist = existingPts.length
                ? pointToPolylineMeters(stopPts[0][0], stopPts[0][1], existingPts)
                : Infinity;
            const existingLastDist = existingPts.length
                ? pointToPolylineMeters(
                      stopPts[stopPts.length - 1][0],
                      stopPts[stopPts.length - 1][1],
                      existingPts
                  )
                : Infinity;
            const needsRecovery =
                existingCov < 0.85 || existingFirstDist > 500 || existingLastDist > 500;
            if (!needsRecovery) continue;

            for (let bIdx = 0; bIdx < baseMeta.routes.length; bIdx++) {
                const baseRoute = baseMeta.routes[bIdx];
                if (!Array.isArray(baseRoute) || baseRoute.length < routeSeq.length) continue;

                let isContigSubseq = false;
                for (let s = 0; s <= baseRoute.length - routeSeq.length; s++) {
                    let ok = true;
                    for (let k = 0; k < routeSeq.length; k++) {
                        if (baseRoute[s + k] !== routeSeq[k]) {
                            ok = false;
                            break;
                        }
                    }
                    if (ok) {
                        isContigSubseq = true;
                        break;
                    }
                }
                if (!isContigSubseq) continue;

                const baseDirNum = baseDirNums[bIdx] !== undefined ? baseDirNums[bIdx] : bIdx + 1;
                const baseLineEntry = routeLinesOutput[baseSvc].find(
                    (x) => x.direction === baseDirNum
                );
                if (!baseLineEntry || !baseLineEntry.polyline) continue;

                let basePts;
                try {
                    basePts = polyline.decode(baseLineEntry.polyline);
                } catch {
                    continue;
                }
                if (computeStopCoverage(basePts, stopPts, 300) < 0.9) continue;

                const slicedPts = sliceParentPolylineForStops(basePts, stopPts);
                if (!slicedPts) continue;

                const slicedCov = computeStopCoverage(slicedPts, stopPts, 300);
                if (slicedCov >= 0.9) {
                    entry.polyline = polyline.encode(slicedPts);
                    shortTripRecoveredCount++;
                    console.log(
                        `  [Short-trip] Recovered ${svcNo} dir ${entry.direction} by slicing parent ${baseSvc} dir ${baseDirNum}: coverage ${(existingCov * 100).toFixed(1)}% -> ${(slicedCov * 100).toFixed(1)}% (${slicedPts.length} pts)`
                    );
                    break;
                }
            }
        }
    }

    if (shortTripRecoveredCount > 0) {
        console.log(`  Recovered ${shortTripRecoveredCount} short-trip polyline(s) from parent service`);
    }

    // ── 9. Write output ───────────────────────────────────────────────────────

    console.log('[Parser] Writing output files...');
    atomicWriteJSON(OUT.stops, stopsOutput);
    atomicWriteJSON(OUT.services, servicesOutput);
    atomicWriteJSON(OUT.firstLastTimings, firstLastTimingsOutput);
    atomicWriteJSON(OUT.routeLines, routeLinesOutput);

    atomicWriteSplitDir(OUT.firstLastTimingsDir, (tmpDir) => {
        for (const [stopCode, timings] of Object.entries(firstLastTimingsOutput)) {
            fs.writeFileSync(
                path.join(tmpDir, `${sanitizeFilename(stopCode)}.json`),
                JSON.stringify(timings),
                'utf8'
            );
        }
    });

    atomicWriteSplitDir(OUT.routeLinesDir, (tmpDir) => {
        const usedRouteFilenames = new Set();
        for (const [svcNo, routeData] of Object.entries(routeLinesOutput)) {
            let baseName = sanitizeFilename(svcNo);
            if (!baseName) baseName = 'unnamed';
            let finalName = baseName;
            let suffix = 2;
            while (usedRouteFilenames.has(finalName.toLowerCase())) {
                finalName = `${baseName}_${suffix++}`;
            }
            usedRouteFilenames.add(finalName.toLowerCase());

            fs.writeFileSync(
                path.join(tmpDir, `${finalName}.json`),
                JSON.stringify(routeData),
                'utf8'
            );
        }
    });

    console.log(`  ✓ Stops              → ${OUT.stops}`);
    console.log(`  ✓ Services           → ${OUT.services}`);
    console.log(`  ✓ First/Last Timings → ${OUT.firstLastTimings}`);
    console.log(`  ✓ Per-Stop Timings   → ${OUT.firstLastTimingsDir}`);
    console.log(`  ✓ Route Lines        → ${OUT.routeLines}`);
    console.log(`  ✓ Per-Bus Route Lines→ ${OUT.routeLinesDir}`);
    console.log('\n✅ Done!');
    console.log(
        `   ${stopsOutput.length} stops, ${Object.keys(servicesOutput).length} services, ${Object.keys(routeLinesOutput).length} route line entries`
    );
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Build direction label for a route line (e.g. "Towards Kampong Bahru Ter").
 */
function buildRouteDirectionLabel(svcNo, svcMeta, dirIndex, stopNameMap) {
    if (!svcMeta) return `Direction ${dirIndex + 1}`;

    const routes = svcMeta.routes || [];
    const routeSeq = routes[dirIndex];

    if (routeSeq && routeSeq.length > 0) {
        const lastCode = routeSeq[routeSeq.length - 1];
        const lastStopName = stopNameMap[lastCode];

        if (lastStopName) {
            if (routes.length === 1 && svcMeta.name && svcMeta.name.includes('⟲')) {
                const parts = svcMeta.name.split('⟲');
                if (parts[1]) return `Towards ${parts[1].trim()}`;
            }
            return `Towards ${lastStopName}`;
        }
    }

    if (svcMeta.name) {
        if (svcMeta.name.includes('⇄')) {
            const parts = svcMeta.name.split('⇄').map((s) => s.trim());
            if (dirIndex === 0 && parts[1]) return `Towards ${parts[1]}`;
            if (dirIndex === 1 && parts[0]) return `Towards ${parts[0]}`;
        } else if (svcMeta.name.includes('⟲')) {
            const parts = svcMeta.name.split('⟲').map((s) => s.trim());
            if (parts[1]) return `Towards ${parts[1]}`;
        }
        return `Towards ${svcMeta.name}`;
    }

    return `Direction ${dirIndex + 1}`;
}

/**
 * Build service name from DataMall service metadata.
 * Format:
 *   "Origin ⇄ Destination"  for two-directional services
 *   "Origin ⟲ Loop Point"   for loop/one-directional services
 */
function buildServiceName(svcNo, dirs, stopNameMap) {
    const dir1 = dirs.find((d) => d.Direction === 1);
    const dir2 = dirs.find((d) => d.Direction === 2);

    if (!dir1) return svcNo;

    const originName = stopNameMap[dir1.OriginCode] || dir1.OriginCode;
    const destCode = dir1.DestinationCode;
    const isLoop = !dir2 || dir1.OriginCode === destCode;

    if (isLoop) {
        const loopName = dir1.LoopDesc || stopNameMap[destCode] || destCode;
        return `${originName} ⟲ ${loopName}`;
    } else {
        const destName = stopNameMap[destCode] || destCode;
        return `${originName} ⇄ ${destName}`;
    }
}

/**
 * Build a name for special services from direction name strings.
 */
function buildSpecialServiceName(svcNo, directions) {
    if (!directions || directions.length === 0) return svcNo;
    const firstName = directions[0].name;
    if (firstName) return firstName;
    return svcNo;
}

/**
 * Map raw category string from DataMall/LTA into user-friendly bus type string.
 */
function mapBusType(category) {
    if (!category) return 'Public Bus';
    const catUpper = category.trim().toUpperCase();
    switch (catUpper) {
        case 'TRUNK':
        case 'FEEDER':
        case 'EXPRESS':
        case 'INDUSTRIAL':
        case 'CITY_LINK':
        case 'CITY-LINK':
            return 'Public Bus';
        case 'PREMIUM':
            return 'Premium Bus (Private)';
        case 'SHUTTLEATTRACTIONS':
            return 'Shuttle to attractions';
        case 'SHUTTLEHOSPITALS':
            return 'Shuttle to hospitals';
        default:
            return category;
    }
}

/**
 * Sort service numbers naturally:
 * Numeric-prefixed services sorted by leading integer (with lexicographic tie-breaker
 * for variants like "2" vs "2e", "145" vs "145A"), followed by non-numeric / special
 * services sorted lexicographically.
 */
function sortServiceNumbers(a, b) {
    const strA = String(a);
    const strB = String(b);
    const numA = parseInt(strA, 10);
    const numB = parseInt(strB, 10);
    if (!isNaN(numA) && !isNaN(numB)) {
        if (numA !== numB) return numA - numB;
        return strA.localeCompare(strB);
    }
    if (!isNaN(numA)) return -1;
    if (!isNaN(numB)) return 1;
    return strA.localeCompare(strB);
}

function formatOrdinal(n) {
    const mod100 = n % 100;
    if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
    switch (n % 10) {
        case 1:
            return `${n}st`;
        case 2:
            return `${n}nd`;
        case 3:
            return `${n}rd`;
        default:
            return `${n}th`;
    }
}

/**
 * Build user-facing label for a first/last bus timing record.
 * Handles two-direction services and arbitrary-visit loop/double-loop services
 * (including 2, 3, 4, 6+ visits per stop such as Svc 358 @ 77009 and Svc 382 @ 65009).
 */
function buildFirstLastLabel(item, allVisits, dmServicesByNo, stopNameMap, minSeqMap, maxSeqMap) {
    const svcNo = item.serviceNo;
    const dirs = dmServicesByNo[svcNo] || [];
    const dir1 = dirs.find((d) => d.Direction === 1);
    const dir2 = dirs.find((d) => d.Direction === 2);

    const isTwoDirection = Boolean(dir1 && dir2 && dir1.OriginCode !== dir1.DestinationCode);
    const minSeq = minSeqMap[`${svcNo}:${item.rawDir}`];
    const maxSeq = maxSeqMap[`${svcNo}:${item.rawDir}`];

    if (isTwoDirection) {
        const currentDirMeta = dirs.find((d) => d.Direction === item.rawDir);
        const destCode = currentDirMeta ? currentDirMeta.DestinationCode : '';
        const destName = stopNameMap[destCode] || destCode;
        const currentStopName = stopNameMap[item.busStopCode] || item.busStopCode;

        if (item.seq === minSeq) {
            return `Departing for ${destName}`;
        }
        if (item.seq === maxSeq) {
            return `Arriving at ${currentStopName}`;
        }
        return `Towards ${destName}`;
    }

    // Loop / single-direction / figure-8 double-loop service
    const currentDirMeta = dirs.find((d) => d.Direction === item.rawDir) || dir1;
    const originCode = currentDirMeta ? currentDirMeta.OriginCode : '';
    const originName = stopNameMap[originCode] || originCode;
    const loopDesc = currentDirMeta ? currentDirMeta.LoopDesc : '';
    const targetDesc = loopDesc || stopNameMap[currentDirMeta && currentDirMeta.DestinationCode] || originName;

    const uniqueDirs = [...new Set(allVisits.map((v) => v.rawDir))].sort((a, b) => a - b);
    const dirIdx = uniqueDirs.indexOf(item.rawDir);
    const loopSuffix = uniqueDirs.length > 1 ? ` (Loop ${dirIdx + 1})` : '';

    const visitsInDir = allVisits
        .filter((v) => v.rawDir === item.rawDir)
        .sort((a, b) => a.seq - b.seq);
    const posInDir = visitsInDir.findIndex((v) => v.seq === item.seq);

    if (visitsInDir.length === 1) {
        if (item.seq === minSeq && item.busStopCode === originCode) {
            return `Departing from ${originName}${loopSuffix}`;
        }
        if (item.seq === maxSeq && item.busStopCode === originCode) {
            return `Arriving at ${originName}${loopSuffix}`;
        }
        return `Towards ${targetDesc}${loopSuffix}`;
    }

    // Multiple visits within the same direction
    if (item.seq === minSeq) {
        return `Departing from ${originName}${loopSuffix}`;
    }
    if (item.seq === maxSeq) {
        return `Arriving at ${originName}${loopSuffix}`;
    }

    // Intermediate visit(s) in a multi-visit loop
    if (visitsInDir.length === 2 && item.busStopCode !== originCode) {
        return (posInDir === 0 ? 'First visit' : 'Second visit') + loopSuffix;
    }

    return `${formatOrdinal(posInDir + 1)} visit${loopSuffix}`;
}

module.exports = {
    parseBusData,
    runBusPipeline,
    mapBusType,
    sanitizeFilename,
    sanitizeRouteFilename: sanitizeFilename,
    orientPolylineToStops,
    computeMonotoneProgress,
    computeStepDirectionScore,
    sliceParentPolylineForStops,
    sortServiceNumbers,
    buildFirstLastLabel,
};
