/**
 * fetchBusRouteLines.js
 * =====================
 * Fetches bus route lines (encoded in Google Polyline format) for all bus services.
 * Primary source: LTA website KML endpoints (https://www.lta.gov.sg/map/busService/bus_route_kml/<svc>-<dir>.kml)
 * Fallback source: BusRouter SG API (https://data.busrouter.sg/v1/routes.json)
 *
 * Saves raw data to:
 *   ./Data/Raw/bus/lta_route_lines.json
 *
 * Format in lta_route_lines.json:
 *   { [serviceKey]: { [directionNumber]: encodedPolyline } }
 */

'use strict';

const fs = require('fs');
const path = require('path');
const polyline = require('@mapbox/polyline');
const { fetchTextWithRetry, atomicWriteJSON, sleep } = require('./httpUtils');

const LTA_KML_BASE = 'https://www.lta.gov.sg/map/busService/bus_route_kml';
const BUSROUTER_URL = 'https://data.busrouter.sg/v1/routes.json';

const CONCURRENCY = 3;
const DELAY_MS = 250;
const RATE_LIMIT_BATCH_DELAY_MS = 15000;
const MAX_RETRIES = 3;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_NON404_FAILURE_RATIO = 0.1;

// Generous SG + JB (Larkin Ter) bounding box for coordinate validation
const LAT_MIN = 1.10;
const LAT_MAX = 1.55;
const LNG_MIN = 103.50;
const LNG_MAX = 104.20;

const RAW_DIR = path.resolve(__dirname, '../../../Data/Raw/bus');
const ROUTE_LINES_OUT = path.join(RAW_DIR, 'lta_route_lines.json');
const DM_STOPS_FILE = path.join(RAW_DIR, 'datamall_stops.json');
const DM_SERVICES_FILE = path.join(RAW_DIR, 'datamall_services.json');
const DM_ROUTES_FILE = path.join(RAW_DIR, 'datamall_routes.json');
const LTA_STOPS_FILE = path.join(RAW_DIR, 'lta_stops.json');
const LTA_SERVICES_FILE = path.join(RAW_DIR, 'lta_services.json');
const LTA_ROUTES_FILE = path.join(RAW_DIR, 'lta_routes.json');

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

function haversineMeters(a, b) {
    const toRad = (v) => (v * Math.PI) / 180;
    const R = 6371000;
    const dLat = toRad(b[0] - a[0]);
    const dLng = toRad(b[1] - a[1]);
    const s =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

const METERS_PER_DEG_LAT = 111320;
const LOW_COVERAGE_THRESHOLD = 0.85;
const HIGH_JUMP_THRESHOLD_M = 2000;
const STOP_COVERAGE_DIST_M = 300;
const DETACHED_GAP_THRESHOLD_M = 1000;
const DUPLICATE_OVERLAP_DIST_M = 100;
const DUPLICATE_OVERLAP_RATIO = 0.9;
const EXACT_DUP_SEG_TOL_M = 5;
const BLOAT_POINT_THRESHOLD = 3000;
const BLOAT_RATIO_THRESHOLD = 3;
const ENDPOINT_DIST_THRESHOLD_M = 500;

function coordKey(pt) {
    return `${pt[0].toFixed(5)},${pt[1].toFixed(5)}`;
}

function countUniqueCoords(pts) {
    const seen = new Set();
    for (let i = 0; i < pts.length; i++) {
        seen.add(coordKey(pts[i]));
    }
    return seen.size;
}

function computeSegmentBBox(seg) {
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    for (let i = 0; i < seg.length; i++) {
        const lat = seg[i][0];
        const lng = seg[i][1];
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
    }
    return { minLat, maxLat, minLng, maxLng };
}

/**
 * Remove segments whose vertices are all already within `tolMeters` of vertices
 * in a longer (or earlier equal-length) kept segment. Preserves opposite
 * carriageways (typically 15–30m apart) while eliminating exact duplicate
 * sub-blocks emitted by LTA's KML exporter (e.g. 151-1.kml: 82 -> 33 blocks).
 */
function deduplicateContainedSegments(segments, tolMeters = EXACT_DUP_SEG_TOL_M) {
    if (segments.length <= 1) return segments;
    const latPad = (tolMeters * 1.1) / METERS_PER_DEG_LAT;
    const ordered = segments
        .map((seg, idx) => {
            const bbox = computeSegmentBBox(seg);
            const midLat = (bbox.minLat + bbox.maxLat) / 2;
            const lngPad =
                (tolMeters * 1.1) /
                (METERS_PER_DEG_LAT * Math.max(0.1, Math.cos((midLat * Math.PI) / 180)));
            return { seg, idx, bbox, lngPad };
        })
        .sort((a, b) => b.seg.length - a.seg.length || a.idx - b.idx);
    const kept = [];

    for (const item of ordered) {
        const ib = item.bbox;
        const isDup = kept.some((k) => {
            const kb = k.bbox;
            const lngPad = Math.max(item.lngPad, k.lngPad);
            if (
                ib.minLat < kb.minLat - latPad ||
                ib.maxLat > kb.maxLat + latPad ||
                ib.minLng < kb.minLng - lngPad ||
                ib.maxLng > kb.maxLng + lngPad
            ) {
                return false;
            }
            return item.seg.every((pt) =>
                k.seg.some(
                    (other) =>
                        Math.abs(pt[0] - other[0]) <= latPad &&
                        Math.abs(pt[1] - other[1]) <= lngPad &&
                        haversineMeters(pt, other) <= tolMeters
                )
            );
        });
        if (!isDup) kept.push(item);
    }

    kept.sort((a, b) => a.idx - b.idx);
    return kept.map((item) => item.seg);
}

/**
 * Detect and eliminate repeated cycle/backtracking vertex bloat inside a
 * polyline (e.g. LTA KML blocks that repeat the same road loop hundreds of
 * times or emit immediate A-B-A zero-area spikes). Idempotent on clean routes.
 */
function collapseBloatCycles(points) {
    if (!Array.isArray(points) || points.length <= 2) {
        return Array.isArray(points) ? points.slice() : [];
    }

    // Pass 1: Always remove consecutive exact/near-exact duplicates (lossless & idempotent).
    const deduped = [];
    for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        if (deduped.length > 0) {
            const prev = deduped[deduped.length - 1];
            if (coordKey(prev) === coordKey(pt) || haversineMeters(prev, pt) < 0.5) {
                continue;
            }
        }
        deduped.push(pt);
    }

    if (deduped.length <= 2) return deduped;

    const uniquePts = countUniqueCoords(deduped);
    if (deduped.length <= BLOAT_RATIO_THRESHOLD * uniquePts) {
        return deduped;
    }

    // Pass 2 (bloated polylines only): Remove immediate short A-B-A zero-area spikes
    const cleaned = [];
    for (let i = 0; i < deduped.length; i++) {
        if (
            i > 0 &&
            i < deduped.length - 1 &&
            haversineMeters(deduped[i - 1], deduped[i + 1]) <= 1 &&
            haversineMeters(deduped[i - 1], deduped[i]) <= 25
        ) {
            // Skip spike vertex B and the immediately-following duplicate A
            i++;
            continue;
        }
        cleaned.push(deduped[i]);
    }

    if (cleaned.length <= 2) return cleaned;

    if (cleaned.length <= BLOAT_RATIO_THRESHOLD * countUniqueCoords(cleaned)) {
        return cleaned;
    }

    // Pass 3: Skip repeated closed sub-loop cycles (>= 10 vertices with >= 80% coord overlap)
    const origMaxJump = computeMaxJumpMeters(cleaned);
    const out = [];
    const positionsByKey = new Map(); // coordKey -> Array<index in out>

    const MIN_CYCLE_LEN = 10;
    const OVERLAP_THRESHOLD = 0.8;
    const MAX_JOIN_GAP_M = 150;

    let i = 0;
    while (i < cleaned.length) {
        const pt = cleaned[i];
        const key = coordKey(pt);
        const priorPositions = positionsByKey.get(key);

        if (priorPositions && i + MIN_CYCLE_LEN <= cleaned.length && out.length > 0) {
            let bestSkipLen = 0;
            // Check up to the last 20 occurrences (most recent first) to stay fast
            const startOcc = Math.max(0, priorPositions.length - 20);
            for (let occ = priorPositions.length - 1; occ >= startOcc; occ--) {
                const startIdx = priorPositions[occ];
                for (const dir of [1, -1]) {
                    const maxAvail = Math.min(
                        cleaned.length - i,
                        dir === 1 ? out.length - startIdx : startIdx + 1
                    );
                    if (maxAvail < MIN_CYCLE_LEN) continue;

                    let matches = 0;
                    let localBest = 0;
                    let consecMisses = 0;
                    for (let k = 0; k < maxAvail; k++) {
                        const outIdx = startIdx + dir * k;
                        if (coordKey(cleaned[i + k]) === coordKey(out[outIdx])) {
                            matches++;
                            consecMisses = 0;
                        } else {
                            consecMisses++;
                            if (consecMisses > 4) break;
                        }
                        const len = k + 1;
                        if (len >= MIN_CYCLE_LEN && matches / len >= OVERLAP_THRESHOLD) {
                            localBest = len;
                        }
                    }

                    if (localBest > bestSkipLen) {
                        const resumeIdx = i + localBest;
                        const joinDist =
                            resumeIdx >= cleaned.length
                                ? 0
                                : haversineMeters(out[out.length - 1], cleaned[resumeIdx]);
                        if (joinDist <= MAX_JOIN_GAP_M) {
                            bestSkipLen = localBest;
                        }
                    }
                }
            }

            if (bestSkipLen >= MIN_CYCLE_LEN) {
                i += bestSkipLen;
                continue;
            }
        }

        const idx = out.length;
        out.push(pt);
        if (!positionsByKey.has(key)) {
            positionsByKey.set(key, [idx]);
        } else {
            positionsByKey.get(key).push(idx);
        }
        i++;
    }

    if (out.length < 2) return cleaned;
    if (computeMaxJumpMeters(out) > Math.max(HIGH_JUMP_THRESHOLD_M, origMaxJump)) {
        return cleaned;
    }
    return out;
}

function pointToPolylineMeters(lat, lng, coords) {
    if (!Array.isArray(coords) || coords.length === 0) return Infinity;
    if (coords.length === 1) {
        return haversineMeters([lat, lng], coords[0]);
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

function computeMaxJumpMeters(pts) {
    let maxJump = 0;
    for (let i = 0; i < pts.length - 1; i++) {
        const d = haversineMeters(pts[i], pts[i + 1]);
        if (d > maxJump) maxJump = d;
    }
    return maxJump;
}

function evaluatePolyline(encodedPoly, stopCoordList) {
    if (typeof encodedPoly !== 'string' || encodedPoly.length === 0) {
        return {
            valid: false,
            maxJump: Infinity,
            coverage: 0,
            hasStops: false,
            pointCount: 0,
            uniquePts: 0,
            bloatRatio: Infinity,
            firstStopDist: Infinity,
            lastStopDist: Infinity,
        };
    }
    let pts;
    try {
        pts = polyline.decode(encodedPoly);
    } catch {
        return {
            valid: false,
            maxJump: Infinity,
            coverage: 0,
            hasStops: false,
            pointCount: 0,
            uniquePts: 0,
            bloatRatio: Infinity,
            firstStopDist: Infinity,
            lastStopDist: Infinity,
        };
    }
    if (pts.length < 2) {
        const uniquePts = countUniqueCoords(pts);
        return {
            valid: false,
            maxJump: Infinity,
            coverage: 0,
            hasStops: false,
            pointCount: pts.length,
            uniquePts,
            bloatRatio: uniquePts > 0 ? pts.length / uniquePts : Infinity,
            firstStopDist: Infinity,
            lastStopDist: Infinity,
        };
    }

    const maxJump = computeMaxJumpMeters(pts);
    const uniquePts = countUniqueCoords(pts);
    const bloatRatio = uniquePts > 0 ? pts.length / uniquePts : Infinity;
    const hasStops = Array.isArray(stopCoordList) && stopCoordList.length > 0;
    let coverage = 1;
    let firstStopDist = 0;
    let lastStopDist = 0;
    if (hasStops) {
        let within = 0;
        for (const [lat, lng] of stopCoordList) {
            if (pointToPolylineMeters(lat, lng, pts) <= STOP_COVERAGE_DIST_M) {
                within++;
            }
        }
        coverage = within / stopCoordList.length;
        const first = stopCoordList[0];
        const last = stopCoordList[stopCoordList.length - 1];
        firstStopDist = pointToPolylineMeters(first[0], first[1], pts);
        lastStopDist = pointToPolylineMeters(last[0], last[1], pts);
    }

    return {
        valid: true,
        maxJump,
        coverage,
        hasStops,
        pointCount: pts.length,
        uniquePts,
        bloatRatio,
        firstStopDist,
        lastStopDist,
    };
}

function pointToSegmentProj(p, a, b) {
    const mLng = METERS_PER_DEG_LAT * Math.cos((p[0] * Math.PI) / 180);
    const ax = (a[1] - p[1]) * mLng;
    const ay = (a[0] - p[0]) * METERS_PER_DEG_LAT;
    const bx = (b[1] - p[1]) * mLng;
    const by = (b[0] - p[0]) * METERS_PER_DEG_LAT;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq)) : 0;
    return { dist: Math.hypot(ax + t * dx, ay + t * dy), t };
}

/**
 * Anchor any remaining >HIGH_JUMP_THRESHOLD_M chord gap along intermediate
 * ordered route stops that lie directly along that straight corridor
 * (perpDist <= 200m, total path length <= 1.25x chord, max hop <= 2000m).
 * Repairs straight-road simplifications/omissions (e.g. Dunearn Rd on 151-2)
 * without ever masking a broken cross-island KML jump.
 */
function densifyStraightStopGaps(encodedPoly, stopCoordList) {
    if (!encodedPoly || !Array.isArray(stopCoordList) || stopCoordList.length === 0) {
        return { poly: encodedPoly, repaired: 0 };
    }

    let pts;
    try {
        pts = polyline.decode(encodedPoly);
    } catch {
        return { poly: encodedPoly, repaired: 0 };
    }
    if (pts.length < 2) return { poly: encodedPoly, repaired: 0 };

    const out = [pts[0]];
    let repaired = 0;

    for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const chordDist = haversineMeters(a, b);

        if (chordDist > HIGH_JUMP_THRESHOLD_M) {
            const candidates = [];
            for (const stop of stopCoordList) {
                const { dist, t } = pointToSegmentProj(stop, a, b);
                if (t > 0.02 && t < 0.98 && dist <= 200) {
                    candidates.push({ stop, t });
                }
            }

            if (candidates.length > 0) {
                candidates.sort((x, y) => x.t - y.t);
                const chain = [a, ...candidates.map((c) => c.stop), b];
                let totalLen = 0;
                let maxHop = 0;
                for (let k = 0; k < chain.length - 1; k++) {
                    const d = haversineMeters(chain[k], chain[k + 1]);
                    totalLen += d;
                    if (d > maxHop) maxHop = d;
                }
                if (maxHop <= HIGH_JUMP_THRESHOLD_M && totalLen <= chordDist * 1.25) {
                    for (let k = 1; k < chain.length - 1; k++) {
                        if (haversineMeters(out[out.length - 1], chain[k]) >= 1) {
                            out.push(chain[k]);
                        }
                    }
                    repaired++;
                }
            }
        }

        out.push(b);
    }

    if (repaired === 0) return { poly: encodedPoly, repaired: 0 };
    return { poly: polyline.encode(out), repaired };
}

function appendDedup(base, next) {
    const startAt = haversineMeters(base[base.length - 1], next[0]) < 1 ? 1 : 0;
    const out = base.slice();
    for (let k = startAt; k < next.length; k++) {
        out.push(next[k]);
    }
    return out;
}

/**
 * Returns true if >= DUPLICATE_OVERLAP_RATIO of `smaller`'s vertices already
 * lie within DUPLICATE_OVERLAP_DIST_M of vertices in `larger`.
 */
function isDuplicateFragment(smaller, larger) {
    if (smaller.length === 0 || larger.length === 0) return false;
    let covered = 0;
    const needed = Math.ceil(smaller.length * DUPLICATE_OVERLAP_RATIO);
    for (let i = 0; i < smaller.length; i++) {
        const pt = smaller[i];
        let close = false;
        for (let j = 0; j < larger.length; j++) {
            if (haversineMeters(pt, larger[j]) <= DUPLICATE_OVERLAP_DIST_M) {
                close = true;
                break;
            }
        }
        if (close) {
            covered++;
            if (covered >= needed) return true;
        } else if (smaller.length - (i + 1) + covered < needed) {
            return false;
        }
    }
    return covered / smaller.length >= DUPLICATE_OVERLAP_RATIO;
}

/**
 * Kruskal-style all-pairs closest-endpoint fragment merging.
 * Drops small detached duplicate fragments (gap > 1000m and >=90% vertices
 * within 100m of vertices in the larger fragment).
 */
function chainSegmentsKruskal(segments) {
    const fragments = segments.map((seg) => seg.slice());
    let gapSum = 0;

    while (fragments.length > 1) {
        let bestI = 0;
        let bestJ = 1;
        let bestMode = 'append'; // 'append' | 'append-rev' | 'head-head' | 'prepend'
        let bestDist = Infinity;

        for (let i = 0; i < fragments.length; i++) {
            const a = fragments[i];
            const headA = a[0];
            const tailA = a[a.length - 1];

            for (let j = i + 1; j < fragments.length; j++) {
                const b = fragments[j];
                const headB = b[0];
                const tailB = b[b.length - 1];

                // 1. tail_i -> head_j
                const d1 = haversineMeters(tailA, headB);
                if (d1 < bestDist) {
                    bestDist = d1;
                    bestI = i;
                    bestJ = j;
                    bestMode = 'append';
                }
                // 2. tail_i -> tail_j (flip j)
                const d2 = haversineMeters(tailA, tailB);
                if (d2 < bestDist) {
                    bestDist = d2;
                    bestI = i;
                    bestJ = j;
                    bestMode = 'append-rev';
                }
                // 3. head_i -> head_j (flip i)
                const d3 = haversineMeters(headA, headB);
                if (d3 < bestDist) {
                    bestDist = d3;
                    bestI = i;
                    bestJ = j;
                    bestMode = 'head-head';
                }
                // 4. head_i -> tail_j (prepend j)
                const d4 = haversineMeters(headA, tailB);
                if (d4 < bestDist) {
                    bestDist = d4;
                    bestI = i;
                    bestJ = j;
                    bestMode = 'prepend';
                }
            }
        }

        const a = fragments[bestI];
        const b = fragments[bestJ];

        // Drop redundant detached duplicate fragments instead of jumping across the map
        if (bestDist > DETACHED_GAP_THRESHOLD_M) {
            const aIsSmaller = a.length <= b.length;
            const smaller = aIsSmaller ? a : b;
            const larger = aIsSmaller ? b : a;
            if (isDuplicateFragment(smaller, larger)) {
                fragments.splice(aIsSmaller ? bestI : bestJ, 1);
                continue;
            }
        }

        let merged;
        if (bestMode === 'append') {
            merged = appendDedup(a, b);
        } else if (bestMode === 'append-rev') {
            merged = appendDedup(a, b.slice().reverse());
        } else if (bestMode === 'head-head') {
            merged = appendDedup(a.slice().reverse(), b);
        } else {
            // prepend: tail_b -> head_a
            merged = appendDedup(b, a);
        }

        fragments[bestI] = merged;
        fragments.splice(bestJ, 1);
        gapSum += bestDist;
    }

    const chain = fragments[0] || [];
    return { chain, maxJump: computeMaxJumpMeters(chain), gapSum };
}

/**
 * Chain segments strictly in original order, orienting each block to minimize
 * its gap to the predecessor.
 */
function chainSegmentsOriginalOrder(segments, flipFirst = false) {
    let chain = flipFirst ? segments[0].slice().reverse() : segments[0].slice();
    let gapSum = 0;

    for (let i = 1; i < segments.length; i++) {
        const tail = chain[chain.length - 1];
        const seg = segments[i];
        const dFwd = haversineMeters(tail, seg[0]);
        const dRev = haversineMeters(tail, seg[seg.length - 1]);

        if (dRev < dFwd) {
            gapSum += dRev;
            chain = appendDedup(chain, seg.slice().reverse());
        } else {
            gapSum += dFwd;
            chain = appendDedup(chain, seg);
        }
    }

    return { chain, maxJump: computeMaxJumpMeters(chain), gapSum };
}

/**
 * Chain multi-block KML segments into a single continuous path.
 * Evaluates both Kruskal-style all-pairs closest-endpoint fragment merging
 * (with detached duplicate-fragment pruning) and original-order chaining,
 * selecting whichever has the smaller maximum consecutive vertex jump
 * (breaking ties by smaller total inter-block gap sum).
 */
function chainSegments(segments, firstStopCoord = null) {
    const rawNonEmpty = segments.filter((seg) => Array.isArray(seg) && seg.length > 0);
    if (rawNonEmpty.length === 0) return [];
    const nonEmpty = deduplicateContainedSegments(rawNonEmpty);
    if (nonEmpty.length === 1) {
        const single = nonEmpty[0].slice();
        if (
            firstStopCoord &&
            haversineMeters(firstStopCoord, single[single.length - 1]) <
                haversineMeters(firstStopCoord, single[0])
        ) {
            single.reverse();
        }
        return single;
    }

    const candidates = [
        chainSegmentsKruskal(nonEmpty),
        chainSegmentsOriginalOrder(nonEmpty, false),
        chainSegmentsOriginalOrder(nonEmpty, true),
    ];

    candidates.sort((a, b) => {
        if (Math.abs(a.maxJump - b.maxJump) > 1e-6) {
            return a.maxJump - b.maxJump;
        }
        return a.gapSum - b.gapSum;
    });

    const bestChain = candidates[0].chain;

    if (
        firstStopCoord &&
        bestChain.length > 1 &&
        haversineMeters(firstStopCoord, bestChain[bestChain.length - 1]) <
            haversineMeters(firstStopCoord, bestChain[0])
    ) {
        bestChain.reverse();
    }

    return bestChain;
}

/**
 * Extracts ALL <coordinates> blocks from a KML string, chains multi-block
 * segments cleanly, and encodes them into Google Polyline format ([lat, lng]).
 */
function parseKMLToPolyline(kmlText, firstStopCoord = null) {
    const regex = /<coordinates[^>]*>([\s\S]*?)<\/coordinates>/gi;
    const segments = [];
    let match;

    while ((match = regex.exec(kmlText)) !== null) {
        const rawCoords = match[1].trim().split(/\s+/);
        const points = [];
        for (const item of rawCoords) {
            if (!item) continue;
            const parts = item.split(',');
            if (parts.length >= 2) {
                const lng = parseFloat(parts[0]);
                const lat = parseFloat(parts[1]);
                if (isValidCoord(lat, lng)) {
                    points.push([lat, lng]);
                }
            }
        }
        if (points.length > 0) {
            segments.push(points);
        }
    }

    if (segments.length === 0) return null;
    const chained = chainSegments(segments, firstStopCoord);
    if (chained.length === 0) return null;
    const debloated = collapseBloatCycles(chained);
    if (debloated.length === 0) return null;
    return polyline.encode(debloated);
}

/**
 * Load stop coordinates map (stopCode -> [lat, lng]) to help seed segment chaining.
 */
function loadStopCoordLookup() {
    const coords = new Map();
    if (fs.existsSync(LTA_STOPS_FILE)) {
        try {
            const ltaStops = JSON.parse(fs.readFileSync(LTA_STOPS_FILE, 'utf8'));
            for (const s of ltaStops) {
                if (s && s.code && isValidCoord(s.lat, s.lng)) {
                    coords.set(String(s.code), [s.lat, s.lng]);
                }
            }
        } catch {}
    }
    if (fs.existsSync(DM_STOPS_FILE)) {
        try {
            const dmStops = JSON.parse(fs.readFileSync(DM_STOPS_FILE, 'utf8'));
            for (const s of dmStops) {
                if (s && s.BusStopCode && isValidCoord(s.Latitude, s.Longitude)) {
                    coords.set(String(s.BusStopCode), [s.Latitude, s.Longitude]);
                }
            }
        } catch {}
    }
    return coords;
}

/**
 * Main function to fetch bus route lines.
 */
async function fetchBusRouteLines() {
    console.log('[Route Lines] Fetching bus route polylines...');

    if (!fs.existsSync(RAW_DIR)) {
        fs.mkdirSync(RAW_DIR, { recursive: true });
    }

    const stopCoords = loadStopCoordLookup();

    // Map: outputKey -> { kmlSvcNo, dirs: Set<number>, firstStopByDir: Map<number, [lat, lng]> }
    const serviceSpecs = new Map();

    const ensureSpec = (outputKey, kmlSvcNo) => {
        if (!serviceSpecs.has(outputKey)) {
            serviceSpecs.set(outputKey, {
                outputKey,
                kmlSvcNo,
                dirs: new Set(),
                firstStopByDir: new Map(),
            });
        }
        return serviceSpecs.get(outputKey);
    };

    // 1a. DataMall routes (authoritative for public services)
    const routeStopsBySvcDir = new Map(); // `${outputKey}:${dir}` -> Array<[lat, lng]>
    if (fs.existsSync(DM_ROUTES_FILE)) {
        const dmRoutes = JSON.parse(fs.readFileSync(DM_ROUTES_FILE, 'utf8'));
        const minSeqBySvcDir = new Map();
        const rawStopsBySvcDir = new Map();

        for (const r of dmRoutes) {
            const svc = String(r.ServiceNo);
            const dir = Number(r.Direction) || 1;
            const spec = ensureSpec(svc, svc);
            spec.dirs.add(dir);

            const key = `${svc}:${dir}`;
            const seq = Number(r.StopSequence);
            const coord = stopCoords.get(String(r.BusStopCode));
            if (coord) {
                if (!rawStopsBySvcDir.has(key)) rawStopsBySvcDir.set(key, []);
                rawStopsBySvcDir.get(key).push({ seq, coord });
            }

            const prev = minSeqBySvcDir.get(key);
            if (!prev || seq < prev.seq) {
                if (coord) {
                    minSeqBySvcDir.set(key, { seq, coord });
                    spec.firstStopByDir.set(dir, coord);
                }
            }
        }

        for (const [key, list] of rawStopsBySvcDir.entries()) {
            list.sort((a, b) => a.seq - b.seq);
            routeStopsBySvcDir.set(
                key,
                list.map((item) => item.coord)
            );
        }
    }

    if (fs.existsSync(DM_SERVICES_FILE)) {
        const dmServices = JSON.parse(fs.readFileSync(DM_SERVICES_FILE, 'utf8'));
        for (const s of dmServices) {
            const svc = String(s.ServiceNo);
            const spec = ensureSpec(svc, svc);
            if (spec.dirs.size === 0) spec.dirs.add(1);
        }
    }

    // 1b. LTA special services from lta_routes.json (preserves exact outputKey <-> kmlSvcNo mapping & multi-directions)
    const coveredKmlNumbers = new Set([...serviceSpecs.values()].map((s) => s.kmlSvcNo));
    if (fs.existsSync(LTA_ROUTES_FILE)) {
        const ltaRoutes = JSON.parse(fs.readFileSync(LTA_ROUTES_FILE, 'utf8'));
        for (const [outputKey, info] of Object.entries(ltaRoutes)) {
            if (!info || !info.number) continue;
            const kmlSvcNo = String(info.number);
            if (serviceSpecs.has(outputKey)) continue;

            const spec = ensureSpec(outputKey, kmlSvcNo);
            const dirsArr = Array.isArray(info.directions) ? info.directions : [];
            const dirCount = Math.max(1, dirsArr.length);
            for (let d = 1; d <= dirCount; d++) {
                spec.dirs.add(d);
                const dirInfo = dirsArr[d - 1];
                if (dirInfo && Array.isArray(dirInfo.stops)) {
                    for (const stopCode of dirInfo.stops) {
                        const coord = stopCoords.get(String(stopCode));
                        if (coord) {
                            spec.firstStopByDir.set(d, coord);
                            break;
                        }
                    }
                }
            }
            coveredKmlNumbers.add(kmlSvcNo);
        }
    }

    // 1c. Any remaining LTA services not already covered
    if (fs.existsSync(LTA_SERVICES_FILE)) {
        const ltaServices = JSON.parse(fs.readFileSync(LTA_SERVICES_FILE, 'utf8'));
        for (const s of ltaServices) {
            if (!s || !s.number) continue;
            const num = String(s.number);
            if (!coveredKmlNumbers.has(num) && !serviceSpecs.has(num)) {
                const spec = ensureSpec(num, num);
                spec.dirs.add(1);
            }
        }
    }

    const sortedKeys = [...serviceSpecs.keys()].sort();
    console.log(`  Found ${sortedKeys.length} services to process`);

    const result = {}; // outputKey -> { [dirNum]: encodedPolyline }
    const missingItems = []; // { outputKey, kmlSvcNo, dirNum }
    const fallbackCheckItems = []; // LTA-fetched directions with low coverage or large vertex jump

    // 2. Build fetch tasks
    const tasks = [];
    for (const outputKey of sortedKeys) {
        const spec = serviceSpecs.get(outputKey);
        const dirs = Array.from(spec.dirs).sort((a, b) => a - b);
        for (const dirNum of dirs) {
            tasks.push({
                outputKey,
                kmlSvcNo: spec.kmlSvcNo,
                dirNum,
                firstStopCoord: spec.firstStopByDir.get(dirNum) || null,
                stopCoordList: routeStopsBySvcDir.get(`${outputKey}:${dirNum}`) || [],
            });
        }
    }

    console.log(`  Fetching KMLs from LTA website (${tasks.length} total route directions)...`);

    let done = 0;
    let non404Failures = 0;
    const non404FailureKeys = new Set();

    for (let i = 0; i < tasks.length; i += CONCURRENCY) {
        const batch = tasks.slice(i, i + CONCURRENCY);
        let batchRateLimited = false;

        await Promise.all(
            batch.map(async (t) => {
                const kmlUrl = `${LTA_KML_BASE}/${encodeURIComponent(`${t.kmlSvcNo}-${t.dirNum}`)}.kml`;
                let poly = null;
                try {
                    const kmlText = await fetchTextWithRetry(kmlUrl, {
                        maxRetries: MAX_RETRIES,
                        timeoutMs: REQUEST_TIMEOUT_MS,
                        rateLimitBaseMs: 15000,
                        onRateLimit: () => {
                            batchRateLimited = true;
                        },
                        logPrefix: '[Route Lines]',
                    });
                    poly = parseKMLToPolyline(kmlText, t.firstStopCoord);
                } catch (e) {
                    const status = e && e.statusCode;
                    if (status === 403 || status === 429) {
                        batchRateLimited = true;
                    }
                    if (status !== 404) {
                        non404Failures++;
                        non404FailureKeys.add(`${t.outputKey}:${t.dirNum}`);
                    }
                }

                if (poly) {
                    if (!result[t.outputKey]) result[t.outputKey] = {};
                    result[t.outputKey][String(t.dirNum)] = poly;
                } else {
                    missingItems.push(t);
                }
                done++;
            })
        );

        process.stdout.write(`\r  LTA KMLs: ${done}/${tasks.length} processed...`);
        if (i + CONCURRENCY < tasks.length) {
            await sleep(batchRateLimited ? RATE_LIMIT_BATCH_DELAY_MS : DELAY_MS);
        }
    }
    console.log(); // newline

    // 2b. Anchor remaining straight-corridor >2km gaps along intermediate route stops
    for (const t of tasks) {
        const poly = result[t.outputKey] && result[t.outputKey][String(t.dirNum)];
        if (!poly) continue;
        const { poly: densified, repaired } = densifyStraightStopGaps(poly, t.stopCoordList);
        if (repaired > 0) {
            result[t.outputKey][String(t.dirNum)] = densified;
            console.log(
                `  [Repair] Anchored ${repaired} straight-corridor >2km gap(s) in ${t.outputKey} dir ${t.dirNum} along intermediate stops`
            );
        }
    }

    // Evaluate LTA polylines after gap anchoring to build fallbackCheckItems
    for (const t of tasks) {
        const poly = result[t.outputKey] && result[t.outputKey][String(t.dirNum)];
        if (!poly) continue;
        const stats = evaluatePolyline(poly, t.stopCoordList);
        const isBloated =
            stats.pointCount > BLOAT_POINT_THRESHOLD ||
            stats.bloatRatio > BLOAT_RATIO_THRESHOLD;
        const isTruncated =
            stats.hasStops &&
            (stats.firstStopDist > ENDPOINT_DIST_THRESHOLD_M ||
                stats.lastStopDist > ENDPOINT_DIST_THRESHOLD_M);
        if (
            (stats.hasStops && stats.coverage < LOW_COVERAGE_THRESHOLD) ||
            stats.maxJump > HIGH_JUMP_THRESHOLD_M ||
            isBloated ||
            isTruncated
        ) {
            fallbackCheckItems.push({
                ...t,
                ltaCoverage: stats.coverage,
                ltaMaxJump: stats.maxJump,
                ltaPointCount: stats.pointCount,
                ltaBloatRatio: stats.bloatRatio,
                ltaFirstStopDist: stats.firstStopDist,
                ltaLastStopDist: stats.lastStopDist,
                hasStops: stats.hasStops,
            });
        }
    }

    // 3. Fallback: Fetch BusRouter SG routes for missing or flagged polylines
    let recoveredCount = 0;
    let non404RecoveredCount = 0;
    let upgradedCount = 0;
    if (missingItems.length > 0 || fallbackCheckItems.length > 0) {
        console.log(
            `  Checking BusRouter SG (${BUSROUTER_URL}) for ${missingItems.length} missing and ${fallbackCheckItems.length} flagged direction(s)...`
        );
        try {
            const busRouterRaw = await fetchTextWithRetry(BUSROUTER_URL, {
                maxRetries: MAX_RETRIES,
                timeoutMs: REQUEST_TIMEOUT_MS,
                retry403: false,
                logPrefix: '[BusRouter]',
            });
            const busRouterData = JSON.parse(busRouterRaw);

            for (const item of missingItems) {
                const brRoutes = busRouterData[item.kmlSvcNo] || busRouterData[item.outputKey];
                if (!Array.isArray(brRoutes)) continue;
                const candidate = brRoutes[item.dirNum - 1];
                if (typeof candidate === 'string' && candidate.trim().length > 0) {
                    let finalCandidate = candidate;
                    try {
                        const brPts = polyline.decode(candidate);
                        const collapsed = collapseBloatCycles(brPts);
                        if (collapsed.length < brPts.length && collapsed.length >= 2) {
                            finalCandidate = polyline.encode(collapsed);
                        }
                    } catch {
                        // keep candidate as-is
                    }
                    if (!result[item.outputKey]) result[item.outputKey] = {};
                    result[item.outputKey][String(item.dirNum)] = finalCandidate;
                    recoveredCount++;
                    if (non404FailureKeys.has(`${item.outputKey}:${item.dirNum}`)) {
                        non404RecoveredCount++;
                    }
                }
            }

            for (const item of fallbackCheckItems) {
                const brRoutes = busRouterData[item.kmlSvcNo] || busRouterData[item.outputKey];
                if (!Array.isArray(brRoutes)) continue;
                let candidate = brRoutes[item.dirNum - 1];
                if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;

                try {
                    const brPts = polyline.decode(candidate);
                    const collapsed = collapseBloatCycles(brPts);
                    if (collapsed.length < brPts.length && collapsed.length >= 2) {
                        candidate = polyline.encode(collapsed);
                    }
                } catch {
                    continue;
                }

                const brStats = evaluatePolyline(candidate, item.stopCoordList);
                if (!brStats.valid) continue;

                const ltaBloated =
                    item.ltaPointCount > BLOAT_POINT_THRESHOLD ||
                    item.ltaBloatRatio > BLOAT_RATIO_THRESHOLD;
                const brBloated =
                    brStats.pointCount > BLOAT_POINT_THRESHOLD ||
                    brStats.bloatRatio > BLOAT_RATIO_THRESHOLD;
                const ltaTruncated =
                    item.hasStops &&
                    (item.ltaFirstStopDist > ENDPOINT_DIST_THRESHOLD_M ||
                        item.ltaLastStopDist > ENDPOINT_DIST_THRESHOLD_M);
                const brTruncated =
                    item.hasStops &&
                    (brStats.firstStopDist > ENDPOINT_DIST_THRESHOLD_M ||
                        brStats.lastStopDist > ENDPOINT_DIST_THRESHOLD_M);
                const coverageSafe =
                    !item.hasStops ||
                    brStats.coverage >= LOW_COVERAGE_THRESHOLD ||
                    brStats.coverage > item.ltaCoverage;
                const noEndpointRegression = !item.hasStops || !brTruncated || ltaTruncated;

                const higherCoverage =
                    item.hasStops &&
                    brStats.coverage > item.ltaCoverage &&
                    (brStats.maxJump <= HIGH_JUMP_THRESHOLD_M ||
                        brStats.maxJump <= item.ltaMaxJump);
                const betterJump =
                    item.ltaMaxJump > HIGH_JUMP_THRESHOLD_M &&
                    brStats.maxJump < item.ltaMaxJump &&
                    coverageSafe &&
                    noEndpointRegression;
                const fixesBloat =
                    ltaBloated &&
                    !brBloated &&
                    coverageSafe &&
                    noEndpointRegression &&
                    brStats.maxJump <= HIGH_JUMP_THRESHOLD_M;
                const fixesEndpoint =
                    ltaTruncated &&
                    !brTruncated &&
                    coverageSafe &&
                    (brStats.maxJump <= HIGH_JUMP_THRESHOLD_M ||
                        brStats.maxJump <= item.ltaMaxJump);

                if (higherCoverage || betterJump || fixesBloat || fixesEndpoint) {
                    const { poly: repairedCandidate } = densifyStraightStopGaps(
                        candidate,
                        item.stopCoordList
                    );
                    const finalStats = evaluatePolyline(repairedCandidate, item.stopCoordList);
                    result[item.outputKey][String(item.dirNum)] = repairedCandidate;
                    upgradedCount++;
                    console.log(
                        `  [BusRouter] Upgraded ${item.outputKey} dir ${item.dirNum}: pts ${item.ltaPointCount}(${item.ltaBloatRatio.toFixed(2)}x) -> ${finalStats.pointCount}(${finalStats.bloatRatio.toFixed(2)}x), cov ${(item.ltaCoverage * 100).toFixed(1)}% -> ${(finalStats.coverage * 100).toFixed(1)}%, maxJump ${Math.round(item.ltaMaxJump)}m -> ${Math.round(finalStats.maxJump)}m, endpoints ${Math.round(item.ltaFirstStopDist)}/${Math.round(item.ltaLastStopDist)}m -> ${Math.round(finalStats.firstStopDist)}/${Math.round(finalStats.lastStopDist)}m`
                    );
                }
            }

            if (recoveredCount > 0) {
                console.log(
                    `  ✓ Successfully recovered ${recoveredCount} polylines from BusRouter SG fallback (${non404RecoveredCount} non-404)`
                );
            }
            if (upgradedCount > 0) {
                console.log(
                    `  ✓ Upgraded ${upgradedCount} flagged polylines from BusRouter SG`
                );
            }
        } catch (e) {
            console.warn(`  Warning: Failed to fetch BusRouter fallback data: ${e.message}`);
        }
    }

    const unrecoveredNon404 = Math.max(0, non404Failures - non404RecoveredCount);
    if (tasks.length > 0 && unrecoveredNon404 / tasks.length > MAX_NON404_FAILURE_RATIO) {
        throw new Error(
            `Aborting route lines save: ${non404Failures}/${tasks.length} non-404 LTA KML errors (${non404RecoveredCount} recovered via fallback).`
        );
    }

    // Remove empty entries
    for (const svc of Object.keys(result)) {
        if (Object.keys(result[svc]).length === 0) delete result[svc];
    }

    if (Object.keys(result).length === 0) {
        throw new Error('Fetched 0 bus route polylines; refusing to overwrite cache.');
    }

    atomicWriteJSON(ROUTE_LINES_OUT, result);
    console.log(
        `  ✓ Saved polyline data for ${Object.keys(result).length} bus services → ${ROUTE_LINES_OUT}`
    );
    console.log('[Route Lines] Done.\n');

    return result;
}

if (require.main === module) {
    fetchBusRouteLines().catch((err) => {
        console.error('[Route Lines] Fatal error:', err);
        process.exit(1);
    });
}

module.exports = {
    fetchBusRouteLines,
    parseKMLToPolyline,
    chainSegments,
    collapseBloatCycles,
    evaluatePolyline,
    densifyStraightStopGaps,
};
