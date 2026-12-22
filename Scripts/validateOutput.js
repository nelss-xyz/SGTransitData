'use strict';

const fs = require('fs');
const path = require('path');
const polyline = require('@mapbox/polyline');

const OUTPUT_DIR = path.resolve(__dirname, '..', 'Data', 'Output');
const BUS_DIR = path.join(OUTPUT_DIR, 'bus');
const MRT_DIR = path.join(OUTPUT_DIR, 'mrt');

const BUS_BOUNDS = { minLat: 1.10, maxLat: 1.55, minLng: 103.50, maxLng: 104.20 };
const MRT_BOUNDS = { minLat: 1.15, maxLat: 1.50, minLng: 103.55, maxLng: 104.15 };

const KNOWN_SERVICE_TYPES = new Set([
    'Public Bus',
    'Premium Bus (Private)',
    'Shuttle to attractions',
    'Shuttle to hospitals',
]);

const HTML_ENTITY_RE = /&(?:amp|lt|gt|quot);|&#(?:\d+|x[0-9a-fA-F]+);/;
const BAD_TOWARDS_RE = /^P\d+\s*\(Platform|\bBound\s*\(To\b/i;
const EARTH_RADIUS_M = 6371000;
const METERS_PER_DEG_LAT = 111320;
const BLOAT_POINT_LIMIT = 3000;
const BLOAT_RATIO_LIMIT = 3.5;
const ENDPOINT_DIST_LIMIT_M = 500;

function sanitizeFilename(key) {
    return String(key).replace(/[\/\\:*?"<>|]/g, '_').trim();
}

function countUniqueCoords(coords) {
    const seen = new Set();
    for (let i = 0; i < coords.length; i++) {
        seen.add(`${coords[i][0].toFixed(5)},${coords[i][1].toFixed(5)}`);
    }
    return seen.size;
}

const errors = [];
const warnings = [];

function fail(msg) {
    errors.push(msg);
}

function warn(msg) {
    warnings.push(msg);
}

function readJSON(filePath) {
    if (!fs.existsSync(filePath)) {
        fail(`Missing required file: ${path.relative(path.resolve(__dirname, '..'), filePath)}`);
        return null;
    }
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
        fail(`Invalid JSON in ${path.relative(path.resolve(__dirname, '..'), filePath)}: ${err.message}`);
        return null;
    }
}

function countJsonFiles(dirPath) {
    if (!fs.existsSync(dirPath)) {
        fail(`Missing required directory: ${path.relative(path.resolve(__dirname, '..'), dirPath)}`);
        return -1;
    }
    return fs.readdirSync(dirPath).filter((f) => f.endsWith('.json')).length;
}

function isFiniteCoord(lat, lng, bounds) {
    return (
        typeof lat === 'number' &&
        typeof lng === 'number' &&
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= bounds.minLat &&
        lat <= bounds.maxLat &&
        lng >= bounds.minLng &&
        lng <= bounds.maxLng
    );
}

function haversineMeters(lat1, lng1, lat2, lng2) {
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLng = (lng2 - lng1) * toRad;
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function nearestOnPolyline(lat, lng, coords) {
    if (!Array.isArray(coords) || coords.length === 0) {
        return { distMeters: Infinity, progress: -1 };
    }
    if (coords.length === 1) {
        return {
            distMeters: haversineMeters(lat, lng, coords[0][0], coords[0][1]),
            progress: 0,
        };
    }

    const mPerDegLng = METERS_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
    let bestDistSq = Infinity;
    let bestProgress = 0;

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
        if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestProgress = i + t;
        }
    }

    return { distMeters: Math.sqrt(bestDistSq), progress: bestProgress };
}

function computeMonotoneProgress(pts, stopPts) {
    let prevIdx = 0;
    let matched = 0;

    for (let s = 0; s < stopPts.length; s++) {
        const [sLat, sLng] = stopPts[s];
        let chosen = -1;
        let bestDist = Infinity;
        let bestIdx = -1;

        for (let i = 0; i < pts.length; i++) {
            const d = haversineMeters(sLat, sLng, pts[i][0], pts[i][1]);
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
            prevIdx = chosen;
            matched++;
        }
    }

    return { matched };
}

function hasHtmlEntity(val) {
    return typeof val === 'string' && HTML_ENTITY_RE.test(val);
}

function validateBusStops(stops) {
    const stopMap = new Map();
    if (!Array.isArray(stops)) {
        fail('bus/stops.json must be an array');
        return stopMap;
    }

    if (stops.length < 5000) {
        fail(`bus/stops.json count too low: ${stops.length} (expected >= 5000)`);
    }

    let dupCount = 0;
    let badFields = 0;
    let badCoords = 0;
    let zeroServices = 0;

    for (let i = 0; i < stops.length; i++) {
        const s = stops[i];
        if (!s || typeof s !== 'object') {
            badFields++;
            continue;
        }

        if (typeof s.id !== 'string' || s.id.trim() === '') {
            badFields++;
            continue;
        }

        if (stopMap.has(s.id)) {
            dupCount++;
            if (dupCount <= 10) fail(`bus/stops.json duplicate stop id: ${s.id}`);
        } else {
            stopMap.set(s.id, s);
        }

        if (typeof s.Name !== 'string' || s.Name.trim() === '') {
            badFields++;
            if (badFields <= 10) fail(`bus/stops.json stop ${s.id} has missing/invalid Name`);
        }

        if (typeof s.Road !== 'string') {
            badFields++;
            if (badFields <= 10) fail(`bus/stops.json stop ${s.id} has non-string Road (${String(s.Road)})`);
        }

        if (!Array.isArray(s.Services)) {
            badFields++;
            if (badFields <= 10) fail(`bus/stops.json stop ${s.id} has missing/invalid Services`);
        } else if (s.Services.length === 0) {
            zeroServices++;
            if (zeroServices <= 10) fail(`bus/stops.json stop ${s.id} has 0 Services`);
        }

        if (!Array.isArray(s.cords) || s.cords.length !== 2) {
            badCoords++;
            if (badCoords <= 10) fail(`bus/stops.json stop ${s.id} has invalid cords array`);
        } else {
            const [lng, lat] = s.cords;
            if (!isFiniteCoord(lat, lng, BUS_BOUNDS)) {
                badCoords++;
                if (badCoords <= 10) {
                    fail(`bus/stops.json stop ${s.id} cords out of SG/JB bounds: [${lng}, ${lat}]`);
                }
            }
        }
    }

    if (dupCount > 10) fail(`bus/stops.json: ${dupCount} total duplicate stop ids`);
    if (badFields > 10) fail(`bus/stops.json: ${badFields} total field errors`);
    if (badCoords > 10) fail(`bus/stops.json: ${badCoords} total coordinate errors`);
    if (zeroServices > 10) fail(`bus/stops.json: ${zeroServices} total stops with 0 Services`);

    return stopMap;
}

function validateBusServices(services, stopMap) {
    if (!services || typeof services !== 'object' || Array.isArray(services)) {
        fail('bus/services.json must be an object');
        return new Set();
    }

    const keys = Object.keys(services);
    if (keys.length < 600) {
        fail(`bus/services.json count too low: ${keys.length} (expected >= 600)`);
    }

    const publicServices = new Set();
    let badRefs = 0;
    let badDirections = 0;

    for (const svc of keys) {
        const entry = services[svc];
        if (!entry || typeof entry !== 'object') {
            fail(`bus/services.json service ${svc} is not an object`);
            continue;
        }

        if (typeof entry.name !== 'string' || entry.name.trim() === '') {
            fail(`bus/services.json service ${svc} has empty/invalid name`);
        }

        if (typeof entry.type !== 'string' || entry.type.trim() === '') {
            fail(`bus/services.json service ${svc} has empty/invalid type`);
        } else if (!KNOWN_SERVICE_TYPES.has(entry.type)) {
            warn(`bus/services.json service ${svc} has unexpected type "${entry.type}"`);
        }

        if (entry.type === 'Public Bus') {
            publicServices.add(svc);
        }

        if (!Array.isArray(entry.routes) || entry.routes.length === 0) {
            fail(`bus/services.json service ${svc} has empty/invalid routes`);
            continue;
        }

        for (let d = 0; d < entry.routes.length; d++) {
            const route = entry.routes[d];
            if (!Array.isArray(route) || route.length < 2) {
                badDirections++;
                if (badDirections <= 10) {
                    fail(`bus/services.json service ${svc} dir ${d + 1} has fewer than 2 stops`);
                }
                continue;
            }
            for (const stopId of route) {
                if (!stopMap.has(stopId)) {
                    badRefs++;
                    if (badRefs <= 15) {
                        fail(`bus/services.json service ${svc} dir ${d + 1} references unknown stop ${stopId}`);
                    }
                }
            }
        }

        if (entry.type === 'Public Bus' && entry.routes.length === 2 && typeof entry.name === 'string') {
            const hasSwap = entry.name.includes('⇄');
            const isDualLoop = entry.name.includes('⟲');
            if (!hasSwap && !isDualLoop) {
                fail(`bus/services.json 2-direction Public Bus ${svc} ("${entry.name}") missing '⇄'`);
            }
        }
    }

    if (badRefs > 15) fail(`bus/services.json: ${badRefs} total unknown stop references`);
    if (badDirections > 10) fail(`bus/services.json: ${badDirections} total directions with < 2 stops`);

    return publicServices;
}

function isValidTimingPeriod(period) {
    return (
        period &&
        typeof period === 'object' &&
        typeof period.First === 'string' &&
        typeof period.Last === 'string'
    );
}

function validateFirstLastTimings(flt, stopMap, publicServices) {
    if (!flt || typeof flt !== 'object' || Array.isArray(flt)) {
        fail('bus/first_last_timings.json must be an object');
        return;
    }

    const fltKeys = Object.keys(flt);
    const splitDir = path.join(BUS_DIR, 'first-last-timings');
    const splitCount = countJsonFiles(splitDir);
    if (splitCount >= 0 && splitCount !== fltKeys.length) {
        fail(
            `bus/first-last-timings/ file count (${splitCount}) does not match first_last_timings.json keys (${fltKeys.length})`
        );
    }

    if (splitCount >= 0) {
        let splitFails = 0;
        for (const stopId of fltKeys) {
            const filePath = path.join(splitDir, `${sanitizeFilename(stopId)}.json`);
            if (!fs.existsSync(filePath)) {
                splitFails++;
                if (splitFails <= 10) {
                    fail(`bus/first-last-timings/ missing split file for stop ${stopId}: ${path.basename(filePath)}`);
                }
                continue;
            }
            try {
                const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                if (!Array.isArray(parsed) || parsed.length === 0) {
                    splitFails++;
                    if (splitFails <= 10) {
                        fail(`bus/first-last-timings/${path.basename(filePath)} must be a non-empty JSON array`);
                    }
                }
            } catch (err) {
                splitFails++;
                if (splitFails <= 10) {
                    fail(`bus/first-last-timings/${path.basename(filePath)} invalid JSON: ${err.message}`);
                }
            }
        }
        if (splitFails > 10) {
            fail(`bus/first-last-timings/: ${splitFails} total split-file verification errors`);
        }
    }

    let orphanCount = 0;
    let badEntries = 0;

    for (const stopId of fltKeys) {
        if (!stopMap.has(stopId)) {
            orphanCount++;
            if (orphanCount <= 10) {
                fail(`bus/first_last_timings.json has orphan stop id: ${stopId}`);
            }
        }
        const entries = flt[stopId];
        if (!Array.isArray(entries)) {
            badEntries++;
            if (badEntries <= 10) {
                fail(`bus/first_last_timings.json stop ${stopId} value is not an array`);
            }
            continue;
        }
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            if (
                !e ||
                typeof e !== 'object' ||
                typeof e.serviceNo !== 'string' ||
                e.serviceNo.trim() === '' ||
                !isValidTimingPeriod(e.WD) ||
                !isValidTimingPeriod(e.SAT) ||
                !isValidTimingPeriod(e['SUN / PH'])
            ) {
                badEntries++;
                if (badEntries <= 15) {
                    fail(`bus/first_last_timings.json stop ${stopId} entry[${i}] has invalid schema`);
                }
            }
        }
    }

    let missingStops = 0;
    for (const [stopId, stop] of stopMap) {
        if (!/^\d{5}$/.test(stopId)) continue;
        const hasPublic = Array.isArray(stop.Services) && stop.Services.some((s) => publicServices.has(s));
        if (hasPublic && !Object.prototype.hasOwnProperty.call(flt, stopId)) {
            missingStops++;
            if (missingStops <= 10) {
                fail(`bus/first_last_timings.json missing timings for 5-digit public bus stop ${stopId}`);
            }
        }
    }

    if (orphanCount > 10) fail(`bus/first_last_timings.json: ${orphanCount} total orphan stops`);
    if (badEntries > 15) fail(`bus/first_last_timings.json: ${badEntries} total invalid entries`);
    if (missingStops > 10) fail(`bus/first_last_timings.json: ${missingStops} total missing 5-digit stops`);
}

function validateRouteLines(routeLines, services, stopMap, publicServices) {
    if (!routeLines || typeof routeLines !== 'object' || Array.isArray(routeLines)) {
        fail('bus/route_lines.json must be an object');
        return;
    }

    const rlKeys = Object.keys(routeLines);
    const splitDir = path.join(BUS_DIR, 'route-lines');
    const splitCount = countJsonFiles(splitDir);
    if (splitCount >= 0 && splitCount !== rlKeys.length) {
        fail(
            `bus/route-lines/ file count (${splitCount}) does not match route_lines.json keys (${rlKeys.length})`
        );
    }

    if (splitCount >= 0) {
        let splitFails = 0;
        const usedRouteFilenames = new Set();
        for (const svc of rlKeys) {
            let baseName = sanitizeFilename(svc);
            if (!baseName) baseName = 'unnamed';
            let finalName = baseName;
            let suffix = 2;
            while (usedRouteFilenames.has(finalName.toLowerCase())) {
                finalName = `${baseName}_${suffix++}`;
            }
            usedRouteFilenames.add(finalName.toLowerCase());

            const filePath = path.join(splitDir, `${finalName}.json`);
            if (!fs.existsSync(filePath)) {
                splitFails++;
                if (splitFails <= 10) {
                    fail(`bus/route-lines/ missing split file for service ${svc}: ${finalName}.json`);
                }
                continue;
            }
            try {
                const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                if (!Array.isArray(parsed) || parsed.length === 0) {
                    splitFails++;
                    if (splitFails <= 10) {
                        fail(`bus/route-lines/${finalName}.json must be a non-empty JSON array`);
                    }
                }
            } catch (err) {
                splitFails++;
                if (splitFails <= 10) {
                    fail(`bus/route-lines/${finalName}.json invalid JSON: ${err.message}`);
                }
            }
        }
        if (splitFails > 10) {
            fail(`bus/route-lines/: ${splitFails} total split-file verification errors`);
        }
    }

    let qualityFails = 0;
    let jumpFails = 0;
    let revFails = 0;
    let bloatFails = 0;
    let endpointFails = 0;

    // Ensure every Public Bus service is present
    for (const svc of publicServices) {
        if (!Array.isArray(routeLines[svc])) {
            fail(`bus/route_lines.json missing Public Bus service ${svc}`);
        }
    }

    // Validate EVERY service present in route_lines.json (including non-public)
    for (const svc of rlKeys) {
        const isPublic = publicServices.has(svc);
        const svcData = services[svc];
        const lines = routeLines[svc];

        if (!Array.isArray(lines) || lines.length === 0) {
            fail(`bus/route_lines.json service ${svc} must be a non-empty array`);
            continue;
        }

        if (svcData && Array.isArray(svcData.routes) && lines.length !== svcData.routes.length) {
            const msg = `bus/route_lines.json service ${svc} direction count (${lines.length}) != services.json (${svcData.routes.length})`;
            if (isPublic) {
                fail(msg);
                continue;
            } else {
                warn(msg);
            }
        }

        for (let d = 0; d < lines.length; d++) {
            const dirObj = lines[d];
            const dirNum =
                dirObj && typeof dirObj === 'object' && Number.isFinite(Number(dirObj.direction))
                    ? Number(dirObj.direction)
                    : d + 1;
            const routeIdx = dirNum - 1;
            const encoded = typeof dirObj === 'string' ? dirObj : dirObj && dirObj.polyline;

            if (typeof encoded !== 'string' || encoded.length === 0) {
                fail(`bus/route_lines.json service ${svc} dir ${dirNum} has empty polyline`);
                continue;
            }

            let coords;
            try {
                coords = polyline.decode(encoded);
            } catch (err) {
                fail(`bus/route_lines.json service ${svc} dir ${dirNum} failed to decode polyline: ${err.message}`);
                continue;
            }

            if (coords.length < 2) {
                fail(`bus/route_lines.json service ${svc} dir ${dirNum} decoded polyline has < 2 points`);
                continue;
            }

            // Consecutive vertex jump check (> 2 km) — enforced for ALL services
            let maxJump = 0;
            for (let i = 0; i < coords.length - 1; i++) {
                const dist = haversineMeters(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1]);
                if (dist > maxJump) maxJump = dist;
            }
            if (maxJump > 2000) {
                jumpFails++;
                if (jumpFails <= 15) {
                    fail(
                        `bus/route_lines.json service ${svc} dir ${dirNum} has vertex jump of ${Math.round(maxJump)}m (>2000m)`
                    );
                }
            }

            // Polyline bloat gate — enforced for Public Bus directions
            if (isPublic) {
                const uniquePts = countUniqueCoords(coords);
                const bloatRatio = uniquePts > 0 ? coords.length / uniquePts : Infinity;
                if (coords.length > BLOAT_POINT_LIMIT || bloatRatio > BLOAT_RATIO_LIMIT) {
                    bloatFails++;
                    if (bloatFails <= 15) {
                        fail(
                            `bus/route_lines.json service ${svc} dir ${dirNum} is bloated: ${coords.length} pts / ${uniquePts} unique (${bloatRatio.toFixed(2)}x)`
                        );
                    }
                }
            }

            // Stop proximity, endpoint distance, & monotone progression check
            const routeStops =
                svcData && Array.isArray(svcData.routes) && routeIdx >= 0 && routeIdx < svcData.routes.length
                    ? svcData.routes[routeIdx]
                    : null;
            if (!Array.isArray(routeStops) || routeStops.length === 0) continue;

            let within300 = 0;
            let checkedStops = 0;
            const stopPts = [];

            for (const stopId of routeStops) {
                const stop = stopMap.get(stopId);
                if (!stop || !Array.isArray(stop.cords) || stop.cords.length !== 2) continue;
                const [lng, lat] = stop.cords;
                if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
                checkedStops++;
                stopPts.push([lat, lng]);
                const nearest = nearestOnPolyline(lat, lng, coords);
                if (nearest.distMeters <= 300) {
                    within300++;
                }
            }

            if (checkedStops > 0) {
                const pct = (within300 / checkedStops) * 100;
                if (pct < 85) {
                    const msg = `bus/route_lines.json service ${svc} dir ${dirNum}: only ${within300}/${checkedStops} (${pct.toFixed(1)}%) stops within 300m of polyline (<85%)`;
                    if (isPublic) {
                        qualityFails++;
                        if (qualityFails <= 15) fail(msg);
                    } else {
                        warn(msg);
                    }
                }
            }

            if (isPublic && stopPts.length > 0) {
                const firstStopDist = nearestOnPolyline(stopPts[0][0], stopPts[0][1], coords).distMeters;
                const last = stopPts[stopPts.length - 1];
                const lastStopDist = nearestOnPolyline(last[0], last[1], coords).distMeters;
                if (firstStopDist > ENDPOINT_DIST_LIMIT_M || lastStopDist > ENDPOINT_DIST_LIMIT_M) {
                    endpointFails++;
                    if (endpointFails <= 15) {
                        fail(
                            `bus/route_lines.json service ${svc} dir ${dirNum}: endpoint too far from polyline (first=${Math.round(firstStopDist)}m, last=${Math.round(lastStopDist)}m, limit=${ENDPOINT_DIST_LIMIT_M}m)`
                        );
                    }
                }
            }

            // Stop progression reversal check (Public Bus) using monotone forward vs reversed scoring
            if (isPublic && stopPts.length >= 4) {
                const isLoop =
                    routeStops[0] === routeStops[routeStops.length - 1] ||
                    haversineMeters(
                        stopPts[0][0],
                        stopPts[0][1],
                        stopPts[stopPts.length - 1][0],
                        stopPts[stopPts.length - 1][1]
                    ) < 300;
                const revCoords = coords.slice().reverse();
                const fwd = computeMonotoneProgress(coords, stopPts);
                const rev = computeMonotoneProgress(revCoords, stopPts);

                let isReversed = false;
                if (isLoop) {
                    isReversed = rev.matched >= fwd.matched + 2;
                } else if (rev.matched > fwd.matched) {
                    const fwdCost =
                        haversineMeters(stopPts[0][0], stopPts[0][1], coords[0][0], coords[0][1]) +
                        haversineMeters(
                            stopPts[stopPts.length - 1][0],
                            stopPts[stopPts.length - 1][1],
                            coords[coords.length - 1][0],
                            coords[coords.length - 1][1]
                        );
                    const revCost =
                        haversineMeters(
                            stopPts[0][0],
                            stopPts[0][1],
                            coords[coords.length - 1][0],
                            coords[coords.length - 1][1]
                        ) +
                        haversineMeters(
                            stopPts[stopPts.length - 1][0],
                            stopPts[stopPts.length - 1][1],
                            coords[0][0],
                            coords[0][1]
                        );
                    isReversed = revCost < fwdCost;
                }

                if (isReversed) {
                    revFails++;
                    if (revFails <= 15) {
                        fail(
                            `bus/route_lines.json service ${svc} dir ${dirNum}: polyline progression reversed (fwd matched ${fwd.matched} vs rev matched ${rev.matched})`
                        );
                    }
                }
            }
        }
    }

    if (jumpFails > 15) fail(`bus/route_lines.json: ${jumpFails} total directions with >2km vertex jump`);
    if (bloatFails > 15) fail(`bus/route_lines.json: ${bloatFails} total bloated directions`);
    if (endpointFails > 15) fail(`bus/route_lines.json: ${endpointFails} total directions with endpoint >500m from polyline`);
    if (qualityFails > 15) fail(`bus/route_lines.json: ${qualityFails} total directions with <85% stops within 300m`);
    if (revFails > 15) fail(`bus/route_lines.json: ${revFails} total reversed polyline directions`);
}

function decodeBoundaries(boundaries) {
    const decoded = [];
    if (!Array.isArray(boundaries)) return decoded;
    for (const b of boundaries) {
        if (typeof b === 'string' && b.length > 0) {
            try {
                const pts = polyline.decode(b);
                if (pts.length > 0) decoded.push(pts);
            } catch {
                // Handled in boundary check
            }
        }
    }
    return decoded;
}

function distanceToStation(lat, lng, stationEntry) {
    let minDist = haversineMeters(lat, lng, stationEntry.lat, stationEntry.lng);
    for (const poly of stationEntry.boundaryPolys) {
        const res = nearestOnPolyline(lat, lng, poly);
        if (res.distMeters < minDist) minDist = res.distMeters;
    }
    return minDist;
}

function validateMRT(mrt) {
    if (!mrt || typeof mrt !== 'object') {
        fail('mrt/mrt.json must be an object');
        return;
    }

    const { stations, lines } = mrt;
    if (!Array.isArray(stations) || stations.length < 180) {
        fail(`mrt/mrt.json stations count too low: ${Array.isArray(stations) ? stations.length : 'invalid'} (expected >= 180)`);
        return;
    }
    if (!Array.isArray(lines) || lines.length < 9) {
        fail(`mrt/mrt.json lines count too low: ${Array.isArray(lines) ? lines.length : 'invalid'} (expected >= 9)`);
        return;
    }

    // Collect all codes referenced in lines and verify line polylines
    const lineCodes = new Set();
    for (const line of lines) {
        const lineLabel = (line && (line.code || line.name)) || '(unnamed line)';
        if (!line || !Array.isArray(line.polyline) || line.polyline.length === 0) {
            fail(`mrt/mrt.json line "${lineLabel}": missing/empty polyline array`);
        } else {
            for (let p = 0; p < line.polyline.length; p++) {
                const seg = line.polyline[p];
                if (typeof seg !== 'string' || seg.length === 0) {
                    fail(`mrt/mrt.json line "${lineLabel}": polyline[${p}] is empty/invalid`);
                    continue;
                }
                try {
                    const decoded = polyline.decode(seg);
                    if (decoded.length < 2) {
                        fail(`mrt/mrt.json line "${lineLabel}": polyline[${p}] decoded to < 2 points`);
                    }
                } catch (err) {
                    fail(`mrt/mrt.json line "${lineLabel}": polyline[${p}] failed to decode: ${err.message}`);
                }
            }
        }
        if (!line || !Array.isArray(line.stations)) continue;
        for (const stn of line.stations) {
            if (stn && typeof stn.code === 'string' && stn.code.trim() !== '') {
                lineCodes.add(stn.code.trim());
            }
        }
    }

    // Precompute station geometry for cross-station exit checks
    const stationEntries = stations.map((s) => ({
        name: s.name || '(unnamed)',
        lat: s.latitude,
        lng: s.longitude,
        hasValidCenter: isFiniteCoord(s.latitude, s.longitude, MRT_BOUNDS),
        boundaryPolys: decodeBoundaries(s.boundaries),
    }));

    let entityFails = 0;
    let exitDistFails = 0;
    let exitMismatchFails = 0;

    for (let idx = 0; idx < stations.length; idx++) {
        const s = stations[idx];
        const label = s.name || `station[${idx}]`;

        if (typeof s.name !== 'string' || s.name.trim() === '') {
            fail(`mrt/mrt.json ${label}: missing/empty name`);
        } else if (hasHtmlEntity(s.name)) {
            entityFails++;
            if (entityFails <= 15) fail(`mrt/mrt.json ${label}: raw HTML entity in name "${s.name}"`);
        }

        if (typeof s['name-chinese'] !== 'string' || s['name-chinese'].trim() === '') {
            fail(`mrt/mrt.json ${label}: missing/empty name-chinese`);
        }

        if (!isFiniteCoord(s.latitude, s.longitude, MRT_BOUNDS)) {
            fail(`mrt/mrt.json ${label}: invalid/out-of-bounds coordinates (${s.latitude}, ${s.longitude})`);
        }

        if (!Array.isArray(s.codes) || s.codes.length === 0) {
            fail(`mrt/mrt.json ${label}: missing/empty codes`);
        } else {
            for (const code of s.codes) {
                if (!lineCodes.has(code)) {
                    fail(`mrt/mrt.json ${label}: code "${code}" not present in any line's stations`);
                }
            }
        }

        if (!Array.isArray(s.boundaries) || s.boundaries.length === 0) {
            fail(`mrt/mrt.json ${label}: missing/empty boundaries`);
        }

        if (s.exitDataApproximate !== undefined && s.exitDataApproximate !== true) {
            fail(`mrt/mrt.json ${label}: exitDataApproximate must be undefined or true (got ${String(s.exitDataApproximate)})`);
        }

        // Amenities HTML entities
        if (Array.isArray(s.amenities)) {
            for (const a of s.amenities) {
                const text = typeof a === 'string' ? a : a && a.name;
                if (hasHtmlEntity(text)) {
                    entityFails++;
                    if (entityFails <= 15) fail(`mrt/mrt.json ${label}: raw HTML entity in amenity "${text}"`);
                }
                if (a && typeof a === 'object' && hasHtmlEntity(a.type)) {
                    entityFails++;
                    if (entityFails <= 15) fail(`mrt/mrt.json ${label}: raw HTML entity in amenity type "${a.type}"`);
                }
            }
        }

        // Timings integrity
        if (Array.isArray(s.trainFirstLastData)) {
            for (const dir of s.trainFirstLastData) {
                const towards = dir && typeof dir.towards === 'string' ? dir.towards : '';
                if (BAD_TOWARDS_RE.test(towards)) {
                    fail(`mrt/mrt.json ${label}: malformed towards label "${towards}"`);
                }
                const ft = Array.isArray(dir && dir.firstTrain) ? dir.firstTrain : [];
                const lt = Array.isArray(dir && dir.lastTrain) ? dir.lastTrain : [];
                if (ft.length === 0 && lt.length === 0) {
                    fail(`mrt/mrt.json ${label}: direction "${towards}" has both empty firstTrain and lastTrain`);
                }
                for (const item of ft) {
                    if (
                        !item ||
                        typeof item.day !== 'string' ||
                        item.day.trim() === '' ||
                        typeof item.time !== 'string' ||
                        item.time.trim() === ''
                    ) {
                        fail(`mrt/mrt.json ${label}: direction "${towards}" has invalid firstTrain entry`);
                        break;
                    }
                }
                for (const item of lt) {
                    if (
                        !item ||
                        typeof item.day !== 'string' ||
                        item.day.trim() === '' ||
                        typeof item.time !== 'string' ||
                        item.time.trim() === ''
                    ) {
                        fail(`mrt/mrt.json ${label}: direction "${towards}" has invalid lastTrain entry`);
                        break;
                    }
                }
            }
        }

        // Exits integrity
        const exits = Array.isArray(s.exits) ? s.exits : [];
        const seenExits = new Set();
        const typesByExitName = new Map();
        for (const exit of exits) {
            const nameKey = (typeof exit.exitName === 'string' ? exit.exitName : '').toLowerCase();
            if (!typesByExitName.has(nameKey)) typesByExitName.set(nameKey, new Set());
            if (typeof exit.stationType === 'string' && exit.stationType !== '') {
                typesByExitName.get(nameKey).add(exit.stationType);
            }
        }

        for (const exit of exits) {
            const exitName = typeof exit.exitName === 'string' ? exit.exitName : '';
            const stationType = typeof exit.stationType === 'string' ? exit.stationType : '';
            const dedupeKey = `${exitName.toLowerCase()}||${stationType}`;

            if (exit.stationType !== undefined) {
                if (exit.stationType !== 'MRT' && exit.stationType !== 'LRT') {
                    fail(`mrt/mrt.json ${label} ${exitName}: invalid stationType "${String(exit.stationType)}" (must be "MRT" or "LRT")`);
                } else {
                    const typeSet = typesByExitName.get(exitName.toLowerCase());
                    if (!typeSet || !typeSet.has('MRT') || !typeSet.has('LRT')) {
                        fail(`mrt/mrt.json ${label} ${exitName}: stationType "${exit.stationType}" set without both MRT and LRT entries for this exitName`);
                    }
                }
            }

            if (seenExits.has(dedupeKey)) {
                fail(`mrt/mrt.json ${label}: duplicate exit "${exitName}" (stationType="${stationType}")`);
            }
            seenExits.add(dedupeKey);

            if (hasHtmlEntity(exitName)) {
                entityFails++;
                if (entityFails <= 15) fail(`mrt/mrt.json ${label}: raw HTML entity in exitName "${exitName}"`);
            }

            if (Array.isArray(exit.landmarks)) {
                for (const lm of exit.landmarks) {
                    if (hasHtmlEntity(lm)) {
                        entityFails++;
                        if (entityFails <= 15) {
                            fail(`mrt/mrt.json ${label} ${exitName}: raw HTML entity in landmark "${lm}"`);
                        }
                    }
                }
            }

            // Coordinate checks (when present)
            if (Array.isArray(exit.coordinates) && exit.coordinates.length > 0) {
                if (exit.coordinates.length !== 2) {
                    fail(`mrt/mrt.json ${label} ${exitName}: invalid exit coordinates length ${exit.coordinates.length}`);
                    continue;
                }
                const [lat, lng] = exit.coordinates;
                if (!isFiniteCoord(lat, lng, MRT_BOUNDS)) {
                    fail(`mrt/mrt.json ${label} ${exitName}: exit coords out of SG bounds (${lat}, ${lng})`);
                    continue;
                }

                const ownEntry = stationEntries[idx];
                if (ownEntry.hasValidCenter) {
                    const ownDist = distanceToStation(lat, lng, ownEntry);
                    if (ownDist > 600) {
                        exitDistFails++;
                        if (exitDistFails <= 15) {
                            fail(
                                `mrt/mrt.json ${label} ${exitName}: exit is ${Math.round(ownDist)}m from own station (>600m)`
                            );
                        }
                    }

                    const hasLandmarks = Array.isArray(exit.landmarks) && exit.landmarks.length > 0;
                    if (!hasLandmarks) {
                        let closestOtherDist = Infinity;
                        let closestOtherName = '';
                        for (let j = 0; j < stationEntries.length; j++) {
                            if (j === idx || !stationEntries[j].hasValidCenter) continue;
                            // Fast bounding reject using center distance (~1500m)
                            if (Math.abs(stationEntries[j].lat - lat) > 0.02 || Math.abs(stationEntries[j].lng - lng) > 0.02) {
                                continue;
                            }
                            const dOther = distanceToStation(lat, lng, stationEntries[j]);
                            if (dOther < closestOtherDist) {
                                closestOtherDist = dOther;
                                closestOtherName = stationEntries[j].name;
                            }
                        }
                        if (ownDist - closestOtherDist > 100) {
                            exitMismatchFails++;
                            if (exitMismatchFails <= 15) {
                                fail(
                                    `mrt/mrt.json ${label} ${exitName}: landmark-less exit is ${Math.round(ownDist)}m from ${label} vs ${Math.round(closestOtherDist)}m from ${closestOtherName} (>${100}m closer to another station)`
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    if (entityFails > 15) fail(`mrt/mrt.json: ${entityFails} total raw HTML entity errors`);
    if (exitDistFails > 15) fail(`mrt/mrt.json: ${exitDistFails} total exits >600m from own station`);
    if (exitMismatchFails > 15) fail(`mrt/mrt.json: ${exitMismatchFails} total landmark-less exit station mismatches`);
}

function main() {
    const stops = readJSON(path.join(BUS_DIR, 'stops.json'));
    const services = readJSON(path.join(BUS_DIR, 'services.json'));
    const flt = readJSON(path.join(BUS_DIR, 'first_last_timings.json'));
    const routeLines = readJSON(path.join(BUS_DIR, 'route_lines.json'));
    const mrt = readJSON(path.join(MRT_DIR, 'mrt.json'));

    const stopMap = stops ? validateBusStops(stops) : new Map();
    const publicServices = services ? validateBusServices(services, stopMap) : new Set();

    if (flt) validateFirstLastTimings(flt, stopMap, publicServices);
    if (routeLines && services) validateRouteLines(routeLines, services, stopMap, publicServices);
    if (mrt) validateMRT(mrt);

    for (const w of warnings) {
        console.warn(`[WARN] ${w}`);
    }

    if (errors.length > 0) {
        console.error(`\n[VALIDATE] FAILED with ${errors.length} error(s):`);
        for (const err of errors) {
            console.error(`  - ${err}`);
        }
        process.exit(1);
    }

    console.log(
        `[VALIDATE] PASSED (${stopMap.size} bus stops, ${publicServices.size} public bus services, ${mrt ? mrt.stations.length : 0} MRT stations, ${mrt ? mrt.lines.length : 0} lines${warnings.length ? `, ${warnings.length} warning(s)` : ''})`
    );
}

if (require.main === module) {
    main();
}
