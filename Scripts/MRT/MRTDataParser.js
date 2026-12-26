const fs = require("fs");
const path = require("path");
const { fetchOSMMRTData } = require('./fetchOSMMRTData');
const { retrieveLTAMRTData } = require('./fetchLTAMRTData');
const { fetchOperatorMRTData } = require('./fetchOperatorMRTData');
const { fetchCitymapperMRTData } = require('./fetchCitymapperMRTData');
const { fetchSgrailMRTData } = require('./fetchSgrailMRTData');
const { parseLTASpatialData } = require('./parseLTASpatialData');
var polyline = require('@mapbox/polyline');
const { formStationLineRelations } = require('./getLine-StationRelationsLTA');
require('dotenv').config({ quiet: true });

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const RAW_MRT_DIR = path.join(PROJECT_ROOT, 'Data/Raw/mrt');
const OUTPUT_MRT_DIR = path.join(PROJECT_ROOT, 'Data/Output/mrt');

const testingMode = process.env.TESTING_MODE === 'true';

// Entry point is after all module-level declarations (see bottom of constants block)


// ─── Official LTA hex colour codes for each line ────────────────────────────

const officialLineColors = {
    'NSL': '#D42E12',
    'EWL': '#009645',
    'NEL': '#9900AA',
    'CCL': '#FA9E0D',
    'DTL': '#005EC4',
    'TEL': '#9D5B25',
    'JRL': '#0099AA',
    'CRL': '#97C616',
    'BPL': '#748477',
    'STL': '#748477',
    'PTL': '#748477',
};

const lineCodeToName = {
    'EWL': 'East West Line',
    'NSL': 'North South Line',
    'NEL': 'North East Line',
    'CCL': 'Circle Line',
    'DTL': 'Downtown Line',
    'TEL': 'Thomson-East Coast Line',
    'JRL': 'Jurong Region Line',
    'CRL': 'Cross Island Line',
    'BPL': 'Bukit Panjang LRT',
    'STL': 'Sengkang LRT',
    'PTL': 'Punggol LRT',
};

const LRT_PREFIXES = new Set(['BP', 'ST', 'SE', 'SW', 'STC', 'PT', 'PE', 'PW', 'PTC']);
const SBST_LINES = new Set(['NEL', 'DTL', 'STL', 'PTL']);
const SMRT_LINES = new Set(['NSL', 'EWL', 'CCL', 'TEL', 'BPL']);

const SG_BOUNDS = {
    minLat: 1.15,
    maxLat: 1.48,
    minLon: 103.58,
    maxLon: 104.10,
};

function normalizeStationCode(code) {
    if (!code) return code;
    const trimmed = code.trim();
    if (trimmed === 'CE1') return 'CC34';
    if (trimmed === 'CE2') return 'CC33';
    return trimmed;
}

function isLrtOnlyStation(codes) {
    if (!Array.isArray(codes) || codes.length === 0) return false;
    return codes.every(code => LRT_PREFIXES.has(String(code).replace(/[0-9]/g, '').toUpperCase()));
}

function decodeHtmlEntities(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/g, "'");
}

function normalizeExitName(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let name = decodeHtmlEntities(raw).trim().replace(/\s+/g, ' ');
    name = name.replace(/^(LRT|MRT)\s+/i, '');
    if (/^exit\s+/i.test(name)) {
        name = 'Exit ' + name.replace(/^exit\s+/i, '').trim();
    } else if (
        /^[A-Za-z0-9]{1,3}$/.test(name) ||
        /^[A-Za-z0-9]+\/[A-Za-z0-9]+$/.test(name) ||
        /^[A-Za-z0-9]+&[A-Za-z0-9]+$/.test(name)
    ) {
        name = 'Exit ' + name;
    }
    return name;
}

function mergeLandmarks(...lists) {
    const seen = new Set();
    const merged = [];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const raw of list) {
            if (typeof raw !== 'string') continue;
            const cleaned = decodeHtmlEntities(raw).trim();
            if (!cleaned) continue;
            const key = cleaned.toLowerCase();
            if (!seen.has(key)) {
                seen.add(key);
                merged.push(cleaned);
            }
        }
    }
    return merged;
}

function cleanTowards(towards) {
    if (!towards || typeof towards !== 'string') return '';
    let s = decodeHtmlEntities(towards)
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    s = s.replace(/^(?:(?:first\/last|first|last)\s+train(?:\s+service)?(?:\s+terminating\s+at|\s+towards|\s+to)?|towards|to)\s+/i, '');
    s = s.replace(/\b[A-Z]{2,3}\d+\b/g, ' ');
    s = s.replace(/\s+via\s+.*$/i, '');
    s = s.replace(/\bharbour\s+front\b/gi, 'HarbourFront');
    return s.replace(/\s+/g, ' ').trim();
}

function normalizeTowards(towards) {
    const cleaned = cleanTowards(towards);
    if (!cleaned) return '';
    return cleaned
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '');
}

function isValidOperatorDirection(rawTowards, canonicalStationNames) {
    if (!rawTowards || typeof rawTowards !== 'string') return false;
    const trimmed = decodeHtmlEntities(rawTowards)
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!trimmed) return false;
    if (/^P\d+\s*\(Platform\s+\d+\)$/i.test(trimmed)) return false;
    if (/\bBound\b/i.test(trimmed)) return false;
    if (/\(To\s+[A-Z]{2,4}\)/i.test(trimmed)) return false;

    const cleaned = cleanTowards(trimmed);
    if (!cleaned) return false;
    if (/\b(East|West)\s+Loop\b/i.test(cleaned)) return true;

    const norm = normalizeTowards(cleaned);
    return Boolean(norm && canonicalStationNames && canonicalStationNames.has(norm));
}

function normalizeDayLabel(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let label = raw
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\bMon\s*-\s*Fri\b/gi, 'Mon - Fri');
    if (/^Sun(?:day)?$/i.test(label) || /^Sun\s*\/\s*PH$/i.test(label)) {
        label = 'Sun / PH';
    }
    return label;
}

function cleanTimeString(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let s = raw
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    // Strip redundant "Hrs" before optional parentheticals or at end of string
    s = s.replace(/\s*\bhrs?\.?(?=\s*(?:\(|$))/gi, '');
    // Close any unclosed parenthesis
    const openCount = (s.match(/\(/g) || []).length;
    const closeCount = (s.match(/\)/g) || []).length;
    if (openCount > closeCount) {
        s += ')'.repeat(openCount - closeCount);
    }
    return s.replace(/\s+/g, ' ').trim();
}

function normalizeTimingEntries(entries) {
    if (!Array.isArray(entries)) return [];
    const normalized = [];
    for (const entry of entries) {
        if (!entry) continue;
        const day = normalizeDayLabel(entry.day);
        const time = cleanTimeString(entry.time);
        if (day && time) {
            normalized.push({ day, time });
        }
    }
    return normalized;
}

function hasTrainTimes(dir) {
    if (!dir) return false;
    const hasFirst = Array.isArray(dir.firstTrain) && dir.firstTrain.length > 0;
    const hasLast = Array.isArray(dir.lastTrain) && dir.lastTrain.length > 0;
    return hasFirst || hasLast;
}

function isValidSGCoord(lat, lon) {
    return (
        typeof lat === 'number' &&
        typeof lon === 'number' &&
        Number.isFinite(lat) &&
        Number.isFinite(lon) &&
        lat >= SG_BOUNDS.minLat &&
        lat <= SG_BOUNDS.maxLat &&
        lon >= SG_BOUNDS.minLon &&
        lon <= SG_BOUNDS.maxLon
    );
}

function toFiniteFloat(value) {
    const num = Number(value);
    return Number.isFinite(num) ? num : 0;
}

function normalizeCoords(coords) {
    if (!Array.isArray(coords) || coords.length < 2) return [];
    const lat = Number(coords[0]);
    const lon = Number(coords[1]);
    return isValidSGCoord(lat, lon) ? [lat, lon] : [];
}

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findOsmStationMatch(osmStations, codes, name) {
    const normalizedCodes = new Set(
        (codes || []).map(normalizeStationCode).filter(Boolean).map(c => c.toUpperCase())
    );
    const lowerName = (name || '').trim().toLowerCase();
    return osmStations.find(s => {
        const refMatch = s.ref && s.ref.split(';')
            .map(r => normalizeStationCode(r))
            .filter(Boolean)
            .some(r => normalizedCodes.has(r.toUpperCase()));
        const exactNameMatch = s.name && lowerName && s.name.trim().toLowerCase() === lowerName;
        return refMatch || exactNameMatch;
    }) || null;
}

// ─── Entry Point ─────────────────────────────────────────────────────────────

async function runMRTPipeline() {
    fs.mkdirSync(RAW_MRT_DIR, { recursive: true });
    fs.mkdirSync(OUTPUT_MRT_DIR, { recursive: true });

    if (!testingMode) {
        // Fetch live LTA station/line relations first so parseLTASpatialData and
        // fetchOperatorMRTData include newly opened stations missing from LTA's Excel file.
        await formStationLineRelations();
        await parseLTASpatialData();
        await fetchOSMMRTData();
        await retrieveLTAMRTData();
        await fetchOperatorMRTData();
        await fetchCitymapperMRTData();
        await fetchSgrailMRTData();
    }

    await parseMRTData();
}

if (require.main === module) {
    runMRTPipeline().catch((err) => {
        console.error('[MRT] Pipeline failed:', err);
        process.exit(1);
    });
}


// ─── Geometry & Spatial Helpers ──────────────────────────────────────────────

/**
 * Calculate distance between two coordinates in meters.
 */
function haversineDistance(lat1, lon1, lat2, lon2) {
    const toRad = (value) => (value * Math.PI) / 180;
    const R = 6371e3; // Earth radius in meters
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

function pointInPolygon(lat, lon, polygon) {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const yi = polygon[i][0], xi = polygon[i][1];
        const yj = polygon[j][0], xj = polygon[j][1];
        const intersect = ((yi > lat) !== (yj > lat)) &&
            (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

function distanceToSegmentMeters(lat, lon, a, b) {
    const lat1 = a[0], lon1 = a[1];
    const lat2 = b[0], lon2 = b[1];
    if (lat1 === lat2 && lon1 === lon2) {
        return haversineDistance(lat, lon, lat1, lon1);
    }

    // Local equirectangular projection (accurate for Singapore over short distances)
    const cosLat = Math.cos((lat * Math.PI) / 180);
    const dx = (lon2 - lon1) * cosLat;
    const dy = lat2 - lat1;
    const px = (lon - lon1) * cosLat;
    const py = lat - lat1;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq > 0 ? (px * dx + py * dy) / lenSq : 0;
    t = Math.max(0, Math.min(1, t));

    const projLat = lat1 + t * (lat2 - lat1);
    const projLon = lon1 + t * (lon2 - lon1);
    return haversineDistance(lat, lon, projLat, projLon);
}

/**
 * Returns the minimum distance in meters from (lat, lon) to the station's
 * boundary polygon edges/vertices (0 if inside a polygon), or to its centroid
 * when the station has no boundary polygons.
 */
function distanceToStation(lat, lon, stationGeom) {
    const boundaries = stationGeom && Array.isArray(stationGeom.boundaries)
        ? stationGeom.boundaries
        : [];

    if (boundaries.length > 0) {
        let minDist = Infinity;
        for (const poly of boundaries) {
            if (!Array.isArray(poly) || poly.length === 0) continue;
            if (poly.length >= 3 && pointInPolygon(lat, lon, poly)) {
                return 0;
            }
            if (poly.length === 1) {
                const d = haversineDistance(lat, lon, poly[0][0], poly[0][1]);
                if (d < minDist) minDist = d;
                continue;
            }
            for (let i = 0; i < poly.length; i++) {
                const a = poly[i];
                const b = poly[(i + 1) % poly.length];
                const d = distanceToSegmentMeters(lat, lon, a, b);
                if (d < minDist) minDist = d;
            }
        }
        if (Number.isFinite(minDist)) return minDist;
    }

    if (stationGeom && isValidSGCoord(stationGeom.lat, stationGeom.lon)) {
        return haversineDistance(lat, lon, stationGeom.lat, stationGeom.lon);
    }

    return Infinity;
}

/**
 * Globally pre-assigns every OSM subway_entrance to at most ONE station.
 * Uses boundary/centroid distance (<=250m from boundary, <=300m from centroid),
 * breaking near-ties (<=25m) using explicit station-name mention in rawName.
 */
function assignOsmEntrancesToStations(osmEntrances, stationGeoms) {
    const assigned = new Map();
    const NEAR_TIE_METERS = 25;

    for (const entrance of osmEntrances) {
        if (!entrance || !isValidSGCoord(entrance.lat, entrance.lon)) continue;

        let minDist = Infinity;
        const candidates = [];

        for (const geom of stationGeoms) {
            const dist = distanceToStation(entrance.lat, entrance.lon, geom);
            if (!Number.isFinite(dist)) continue;
            const maxDist = geom.hasBoundaries ? 250 : 300;
            if (dist <= maxDist) {
                candidates.push({ geom, dist });
                if (dist < minDist) minDist = dist;
            }
        }

        if (candidates.length === 0) continue;

        const nearTies = candidates.filter(c => c.dist <= minDist + NEAR_TIE_METERS);
        let chosen = nearTies[0];

        if (nearTies.length > 1) {
            const rawName = (entrance.rawName || '').toLowerCase();
            if (rawName) {
                const nameMatches = nearTies.filter(c => c.geom.nameRegex && c.geom.nameRegex.test(rawName));
                if (nameMatches.length > 0) {
                    nameMatches.sort((a, b) => {
                        if (b.geom.name.length !== a.geom.name.length) {
                            return b.geom.name.length - a.geom.name.length;
                        }
                        return a.dist - b.dist;
                    });
                    chosen = nameMatches[0];
                } else {
                    nearTies.sort((a, b) => a.dist - b.dist);
                    chosen = nearTies[0];
                }
            } else {
                nearTies.sort((a, b) => a.dist - b.dist);
                chosen = nearTies[0];
            }
        }

        const key = chosen.geom.key;
        if (!assigned.has(key)) assigned.set(key, []);
        assigned.get(key).push({
            ...entrance,
            distanceToStation: chosen.dist,
        });
    }

    return assigned;
}


// ─── Exit Builder & Collision Resolution ─────────────────────────────────────

function buildStationExits({ spatialExits, operatorExits, ltaExits, assignedOsmEntrances, stationGeom, codes }) {
    const lrtOnly = isLrtOnlyStation(codes);
    const hasSpatialExits = Array.isArray(spatialExits) && spatialExits.length > 0;
    const rawExits = [];

    // Pre-compute which normalized exit names have colliding opposite-mode spatial exits
    const spatialModesByKey = new Map();
    if (hasSpatialExits) {
        for (const spatialExit of spatialExits) {
            const normName = normalizeExitName(spatialExit.exitCode);
            const key = normName.toLowerCase();
            if (!key) continue;
            if (!spatialModesByKey.has(key)) {
                spatialModesByKey.set(key, { hasMrt: false, hasLrt: false });
            }
            const entry = spatialModesByKey.get(key);
            if (spatialExit.isLrt === true) entry.hasLrt = true;
            else if (spatialExit.isLrt === false) entry.hasMrt = true;
        }
    }

    // 1. Add exits from spatial data and attach operator (or LTA fallback) landmarks
    if (hasSpatialExits) {
        for (const spatialExit of spatialExits) {
            const exitName = normalizeExitName(spatialExit.exitCode);
            const exitKey = exitName.toLowerCase();
            const isLrt = typeof spatialExit.isLrt === 'boolean'
                ? spatialExit.isLrt
                : (lrtOnly ? true : undefined);
            const modes = spatialModesByKey.get(exitKey);
            const hasOppositeMode = !!(modes && modes.hasMrt && modes.hasLrt);

            let matchedOp = null;
            if (typeof isLrt === 'boolean') {
                matchedOp = operatorExits.find(e => e.exitKey === exitKey && e.isLrt === isLrt) || null;
            }
            if (!matchedOp) {
                matchedOp = operatorExits.find(e =>
                    e.exitKey === exitKey &&
                    (typeof e.isLrt !== 'boolean' || !hasOppositeMode)
                ) || null;
            }

            let landmarks = matchedOp ? mergeLandmarks(matchedOp.landmarks) : [];
            if (landmarks.length === 0) {
                const matchedLta = ltaExits.find(e => e.exitKey === exitKey);
                if (matchedLta) {
                    landmarks = mergeLandmarks(matchedLta.landmarks);
                }
            }

            rawExits.push({
                exitName,
                coordinates: normalizeCoords(spatialExit.coordinates),
                landmarks,
                isLrt,
                fromSpatial: true,
            });
        }
    }

    // 2. Add scraped exits (operator + LTA) missing from spatial data
    for (const scrapedExit of [...operatorExits, ...ltaExits]) {
        const exitName = scrapedExit.exitName;
        const exitKey = scrapedExit.exitKey;
        if (!exitKey) continue;

        const scrapedIsLrt = typeof scrapedExit.isLrt === 'boolean'
            ? scrapedExit.isLrt
            : (lrtOnly ? true : undefined);

        const exists = rawExits.some(e => {
            if (e.exitName.toLowerCase() !== exitKey) return false;
            if (typeof scrapedIsLrt === 'boolean' && typeof e.isLrt === 'boolean') {
                return e.isLrt === scrapedIsLrt;
            }
            return true;
        });

        if (!exists) {
            rawExits.push({
                exitName,
                coordinates: [],
                landmarks: mergeLandmarks(scrapedExit.landmarks),
                isLrt: scrapedIsLrt,
            });
        }
    }

    // 3. Patch empty coordinates from this station's assigned OSM entrances ONLY
    const osmForStation = assignedOsmEntrances || [];
    for (const exit of rawExits) {
        if (!exit.coordinates || exit.coordinates.length === 0) {
            const exitKey = exit.exitName.toLowerCase();
            const match = osmForStation.find(e => {
                const osmExitName = normalizeExitName(e.ref || e.name || '');
                return osmExitName.toLowerCase() === exitKey;
            });
            if (match) {
                exit.coordinates = normalizeCoords([match.lat, match.lon]);
            }
        }
    }

    // 4. Append OSM-only exits ONLY if station has 0 LTA spatial exits,
    //    OR it's a clean exit code not already present and within 120m of station boundary/centroid
    for (const osmExit of osmForStation) {
        const osmExitName = normalizeExitName(osmExit.ref || osmExit.name || '');
        const osmKey = osmExitName.toLowerCase();
        if (!osmKey) continue;

        const alreadyPresent = rawExits.some(e => e.exitName.toLowerCase() === osmKey);
        if (alreadyPresent) continue;

        const isCleanExitCode = /^Exit [A-Z0-9]+$/i.test(osmExitName);
        const dist = typeof osmExit.distanceToStation === 'number'
            ? osmExit.distanceToStation
            : distanceToStation(osmExit.lat, osmExit.lon, stationGeom);

        if (!hasSpatialExits || (isCleanExitCode && dist <= 120)) {
            rawExits.push({
                exitName: osmExitName,
                coordinates: normalizeCoords([osmExit.lat, osmExit.lon]),
                landmarks: [],
                isLrt: lrtOnly ? true : undefined,
            });
        }
    }

    // 5. Filter to valid "Exit " entries, resolve MRT+LRT collisions, and deduplicate
    const grouped = new Map();
    for (const e of rawExits) {
        const exitName = normalizeExitName(e.exitName);
        if (!exitName.toLowerCase().startsWith('exit ')) continue;
        const key = exitName.toLowerCase();
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push({
            exitName,
            coordinates: normalizeCoords(e.coordinates),
            landmarks: mergeLandmarks(e.landmarks),
            isLrt: e.isLrt,
            fromSpatial: Boolean(e.fromSpatial),
        });
    }

    const mergeGroup = (items, stationType) => {
        const firstValidCoords = items.find(i => i.coordinates && i.coordinates.length === 2);
        const exitObj = {
            exitName: items[0].exitName,
            coordinates: firstValidCoords ? firstValidCoords.coordinates : [],
            landmarks: mergeLandmarks(...items.map(i => i.landmarks)),
        };
        if (stationType) {
            exitObj.stationType = stationType;
        }
        return exitObj;
    };

    const finalExits = [];
    for (const group of grouped.values()) {
        const spatialMrt = group.filter(e => e.fromSpatial && e.isLrt === false);
        const spatialLrt = group.filter(e => e.fromSpatial && e.isLrt === true);
        if (spatialMrt.length > 0 && spatialLrt.length > 0) {
            const mrtItems = group.filter(e => e.isLrt === false);
            const lrtItems = group.filter(e => e.isLrt === true);
            finalExits.push(mergeGroup(mrtItems, 'MRT'));
            finalExits.push(mergeGroup(lrtItems, 'LRT'));
        } else {
            finalExits.push(mergeGroup(group));
        }
    }

    // 6. Drop redundant coordinate-less composite exits when all constituent exits already exist
    const existingExitKeys = new Set(finalExits.map(e => e.exitName.toLowerCase()));
    const dedupedExits = [];
    const droppedCompositeExits = [];

    for (const exit of finalExits) {
        const hasCoords = Array.isArray(exit.coordinates) && exit.coordinates.length === 2;
        const compositeMatch = !hasCoords
            ? exit.exitName.match(/^Exit\s+([A-Z0-9]+(?:\s*[&\/]\s*[A-Z0-9]+)+)$/i)
            : null;

        if (compositeMatch) {
            const parts = compositeMatch[1].split(/\s*[&\/]\s*/).map(p => p.trim()).filter(Boolean);
            const constituentKeys = parts.map(p => `exit ${p.toLowerCase()}`);
            if (parts.length >= 2 && constituentKeys.every(k => existingExitKeys.has(k))) {
                droppedCompositeExits.push({ exit, constituentKeys: new Set(constituentKeys) });
                continue;
            }
        }
        dedupedExits.push(exit);
    }

    for (const { exit: compExit, constituentKeys } of droppedCompositeExits) {
        if (!compExit.landmarks || compExit.landmarks.length === 0) continue;
        for (const target of dedupedExits) {
            if (constituentKeys.has(target.exitName.toLowerCase())) {
                target.landmarks = mergeLandmarks(target.landmarks, compExit.landmarks);
            }
        }
    }

    dedupedExits.sort((a, b) => {
        const cmp = a.exitName.localeCompare(b.exitName, undefined, { numeric: true });
        if (cmp !== 0) return cmp;
        const order = { MRT: 0, LRT: 1 };
        const aOrder = a.stationType ? (order[a.stationType] ?? 2) : 2;
        const bOrder = b.stationType ? (order[b.stationType] ?? 2) : 2;
        return aOrder - bOrder;
    });

    return dedupedExits;
}


// ─── Main Parser ─────────────────────────────────────────────────────────────

async function parseMRTData() {
    console.log('\n[Parser] Loading data files...');

    const osmData = JSON.parse(fs.readFileSync(path.join(RAW_MRT_DIR, 'osm_mrt_data.json'), "utf8"));
    const ltaMrtData = JSON.parse(fs.readFileSync(path.join(RAW_MRT_DIR, 'lta_mrt_data.json'), "utf8"));
    let operatorMrtData = [];
    try {
        operatorMrtData = JSON.parse(fs.readFileSync(path.join(RAW_MRT_DIR, 'operator_mrt_data.json'), "utf8"));
    } catch (e) { console.warn("[Parser] operator_mrt_data.json not found, proceeding without it."); }

    let citymapperMrtData = {};
    try {
        citymapperMrtData = JSON.parse(fs.readFileSync(path.join(RAW_MRT_DIR, 'citymapper_mrt_data.json'), "utf8"));
    } catch (e) { console.warn("[Parser] citymapper_mrt_data.json not found, proceeding without it."); }

    let sgraildataMrtData = {};
    try {
        sgraildataMrtData = JSON.parse(fs.readFileSync(path.join(RAW_MRT_DIR, 'sgraildata_mrt_data.json'), "utf8"));
    } catch (e) { console.warn("[Parser] sgraildata_mrt_data.json not found, proceeding without it."); }

    const ltaSpatialData = JSON.parse(fs.readFileSync(path.join(RAW_MRT_DIR, 'lta_spatial_data.json'), "utf8"));
    const lineRelationsData = JSON.parse(fs.readFileSync(path.join(RAW_MRT_DIR, 'mrt_lines_station_relation_data.json'), "utf8"));

    const osmStations = osmData.stations || [];
    const osmEntrances = osmData.entrances || [];
    const osmRoutes = osmData.routes || [];

    // Build lines early so missing stations can be included in global OSM entrance pre-assignment
    const outputLines = buildLines(osmRoutes, lineRelationsData);
    console.log(`[Parser] Built ${outputLines.length} line objects`);

    // ── Build canonical station name set & line-level LTA terminus index ───
    const canonicalStationNames = new Set();
    const normalizeStationKey = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    for (const s of (ltaSpatialData.stations || [])) {
        const key = normalizeStationKey(s.nameEn);
        if (key) canonicalStationNames.add(key);
    }
    for (const lineRel of (lineRelationsData || [])) {
        for (const s of (lineRel.stations || [])) {
            const key = normalizeStationKey(s.name);
            if (key) canonicalStationNames.add(key);
        }
    }
    const lineTimingContext = buildLineTimingContext(ltaMrtData, lineRelationsData, canonicalStationNames);

    // ── Prepare spatial stations ────────────────────────────────────────────
    const preparedSpatialStations = (ltaSpatialData.stations || []).map(ltaStation => {
        const codes = [...new Set((ltaStation.codes || []).map(normalizeStationCode).filter(Boolean))].sort();
        const osmMatch = findOsmStationMatch(osmStations, codes, ltaStation.nameEn);
        let stationLat = toFiniteFloat(ltaStation.latitude);
        let stationLon = toFiniteFloat(ltaStation.longitude);
        if (!isValidSGCoord(stationLat, stationLon)) {
            const citymapperCoord = citymapperMrtData[ltaStation.nameEn.toLowerCase()];
            if (citymapperCoord && isValidSGCoord(Number(citymapperCoord.lat), Number(citymapperCoord.lon))) {
                stationLat = toFiniteFloat(citymapperCoord.lat);
                stationLon = toFiniteFloat(citymapperCoord.lon);
                console.log(`[Parser] Used Citymapper coordinates for "${ltaStation.nameEn}": ${stationLat}, ${stationLon}`);
            } else if (osmMatch && isValidSGCoord(Number(osmMatch.lat), Number(osmMatch.lon))) {
                stationLat = toFiniteFloat(osmMatch.lat);
                stationLon = toFiniteFloat(osmMatch.lon);
            }
        }
        let rawBoundaries = Array.isArray(ltaStation.boundaries) ? ltaStation.boundaries : [];
        if (rawBoundaries.length === 0) {
            const sgrailBoundaries = sgraildataMrtData[ltaStation.nameEn.toLowerCase()];
            if (Array.isArray(sgrailBoundaries) && sgrailBoundaries.length > 0) {
                rawBoundaries = sgrailBoundaries;
                console.log(`[Parser] Used sgraildata boundaries for "${ltaStation.nameEn}"`);
            }
        }

        return {
            ltaStation,
            name: ltaStation.nameEn,
            codes,
            osmMatch,
            lat: stationLat,
            lon: stationLon,
            rawBoundaries,
        };
    });

    // ── Reconcile codes & identify truly missing fallback stations ──────────
    const existingCodes = new Set(preparedSpatialStations.flatMap(s => s.codes));

    // First pass: merge new codes into existing stations that share the same name
    for (const line of outputLines) {
        for (const lineStn of line.stations) {
            const stnCode = normalizeStationCode(lineStn.code);
            if (!existingCodes.has(stnCode)) {
                const existingStation = preparedSpatialStations.find(
                    s => s.name.toLowerCase() === lineStn.name.toLowerCase()
                );
                if (existingStation) {
                    existingStation.codes.push(stnCode);
                    existingStation.codes = [...new Set(existingStation.codes.map(normalizeStationCode).filter(Boolean))].sort();
                    existingCodes.add(stnCode);
                    console.log(`[Parser] Merged new code ${stnCode} into existing station "${existingStation.name}"`);
                }
            }
        }
    }

    // Second pass: group truly missing stations by lowercased name
    const missingByName = {};
    for (const line of outputLines) {
        for (const lineStn of line.stations) {
            const stnCode = normalizeStationCode(lineStn.code);
            if (!existingCodes.has(stnCode)) {
                const key = lineStn.name.toLowerCase();
                if (!missingByName[key]) {
                    missingByName[key] = {
                        name: lineStn.name,
                        codes: [],
                        latitude: 0,
                        longitude: 0,
                    };
                }
                if (!missingByName[key].codes.includes(stnCode)) {
                    missingByName[key].codes.push(stnCode);
                }
            }
        }
    }

    const preparedFallbackStations = Object.values(missingByName).map(missing => {
        const codes = [...new Set(missing.codes.map(normalizeStationCode).filter(Boolean))].sort();
        const osmMatch = findOsmStationMatch(osmStations, codes, missing.name);

        let lat = 0, lon = 0;
        const citymapperCoord = citymapperMrtData[missing.name.toLowerCase()];
        if (citymapperCoord && isValidSGCoord(Number(citymapperCoord.lat), Number(citymapperCoord.lon))) {
            lat = toFiniteFloat(citymapperCoord.lat);
            lon = toFiniteFloat(citymapperCoord.lon);
            console.log(`[Parser] Used Citymapper coordinates for "${missing.name}": ${lat}, ${lon}`);
        } else if (osmMatch && osmMatch.lat && osmMatch.lon) {
            lat = toFiniteFloat(osmMatch.lat);
            lon = toFiniteFloat(osmMatch.lon);
        }

        if (!lat || !lon) {
            console.warn(`[Parser] ⚠ No coordinates found for "${missing.name}" — will default to 0,0`);
        }

        const rawBoundaries = Array.isArray(sgraildataMrtData[missing.name.toLowerCase()])
            ? sgraildataMrtData[missing.name.toLowerCase()]
            : [];
        if (rawBoundaries.length > 0) {
            console.log(`[Parser] Used sgraildata boundaries for "${missing.name}"`);
        }

        return {
            name: missing.name,
            codes,
            osmMatch,
            lat,
            lon,
            rawBoundaries,
        };
    });

    // ── Global OSM entrance pre-assignment across ALL stations ──────────────
    const allStationGeoms = [...preparedSpatialStations, ...preparedFallbackStations].map(s => ({
        key: s.name.toLowerCase(),
        name: s.name,
        nameRegex: s.name ? new RegExp(`\\b${escapeRegExp(s.name.toLowerCase())}\\b`, 'i') : null,
        lat: s.lat,
        lon: s.lon,
        boundaries: s.rawBoundaries,
        hasBoundaries: s.rawBoundaries.length > 0,
    }));
    const stationGeomByKey = new Map(allStationGeoms.map(g => [g.key, g]));
    const assignedOsmEntrancesByStation = assignOsmEntrancesToStations(osmEntrances, allStationGeoms);

    // ── Build main station objects ──────────────────────────────────────────
    const outputStations = [];

    for (const prep of preparedSpatialStations) {
        const { ltaStation, codes, osmMatch, lat, lon, rawBoundaries } = prep;
        const stationKey = ltaStation.nameEn.toLowerCase();
        const nameZh = ltaStation.nameZh || (osmMatch && osmMatch.nameZh) || '';
        const nameTa = (osmMatch && osmMatch.nameTa) || '';

        const relevantOperatorData = findOperatorData(ltaMrtData, operatorMrtData, codes, ltaStation.nameEn, lineTimingContext);
        const finalExits = buildStationExits({
            spatialExits: ltaStation.exits || [],
            operatorExits: relevantOperatorData.operatorExits,
            ltaExits: relevantOperatorData.ltaExits,
            assignedOsmEntrances: assignedOsmEntrancesByStation.get(stationKey) || [],
            stationGeom: stationGeomByKey.get(stationKey),
            codes,
        });

        const boundaries = rawBoundaries.map(poly => polyline.encode(poly));

        const station = {
            name: ltaStation.nameEn,
            "name-chinese": nameZh,
            "name-tamil": nameTa,
            codes,
            latitude: lat,
            longitude: lon,
            trainFirstLastData: relevantOperatorData.trainFirstLastData || [],
            exits: finalExits,
            amenities: relevantOperatorData.amenities || [],
            boundaries,
        };

        if (ltaStation.hasDuplicateExits) {
            station.exitDataApproximate = true;
        }

        outputStations.push(station);
    }

    outputStations.sort((a, b) => a.name.localeCompare(b.name));
    console.log(`[Parser] Built ${outputStations.length} station objects`);

    // ── Build fallback station objects ──────────────────────────────────────
    if (preparedFallbackStations.length > 0) {
        console.log(`[Parser] Reconciling ${preparedFallbackStations.length} station(s) missing from spatial data: ${preparedFallbackStations.map(s => s.name).join(', ')}`);

        for (const prep of preparedFallbackStations) {
            const { name, codes, osmMatch, lat, lon, rawBoundaries } = prep;
            const stationKey = name.toLowerCase();
            const relevantOperatorData = findOperatorData(ltaMrtData, operatorMrtData, codes, name, lineTimingContext);
            const finalExits = buildStationExits({
                spatialExits: [],
                operatorExits: relevantOperatorData.operatorExits,
                ltaExits: relevantOperatorData.ltaExits,
                assignedOsmEntrances: assignedOsmEntrancesByStation.get(stationKey) || [],
                stationGeom: stationGeomByKey.get(stationKey),
                codes,
            });

            outputStations.push({
                name,
                "name-chinese": (osmMatch && osmMatch.nameZh) || '',
                "name-tamil": (osmMatch && osmMatch.nameTa) || '',
                codes,
                latitude: lat,
                longitude: lon,
                trainFirstLastData: relevantOperatorData.trainFirstLastData || [],
                exits: finalExits,
                amenities: relevantOperatorData.amenities || [],
                boundaries: rawBoundaries.map(poly => polyline.encode(poly)),
            });
        }

        outputStations.sort((a, b) => a.name.localeCompare(b.name));
        console.log(`[Parser] Station count after reconciliation: ${outputStations.length}`);
    }

    // ── Final validation & atomic write ─────────────────────────────────────
    for (const stn of outputStations) {
        stn.codes = [...new Set(stn.codes.map(normalizeStationCode).filter(Boolean))].sort();
        stn.latitude = toFiniteFloat(stn.latitude);
        stn.longitude = toFiniteFloat(stn.longitude);
    }
    for (const line of outputLines) {
        for (const stn of line.stations) {
            stn.code = normalizeStationCode(stn.code);
        }
    }

    const mrtData = {
        stations: outputStations,
        lines: outputLines,
    };

    const outputPath = path.join(OUTPUT_MRT_DIR, 'mrt.json');
    const tmpPath = `${outputPath}.tmp`;
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(mrtData), 'utf8');
    fs.renameSync(tmpPath, outputPath);
    console.log("\n[Parser] MRT data generated and saved successfully!");
}


// ─── Line Builder ────────────────────────────────────────────────────────────

/**
 * Builds the line objects from OSM route data + LTA relations.
 *
 * OSM has individual route relations per direction. We merge them by line.
 * LRT loops (Sengkang/Punggol) are unified into STL/PTL.
 */
function buildLines(osmRoutes, lineRelationsData) {
    const lines = [];

    // LRT line classification
    const lrtLineMap = {
        'BPL': { type: 'lrt' },
        'STL': { type: 'lrt' },
        'PTL': { type: 'lrt' },
    };

    const routesByLineCode = {};

    for (const route of osmRoutes) {
        let lineCode = null;

        // Try matching by ref first
        if (route.ref && lineCodeToName[route.ref]) {
            lineCode = route.ref;
        }

        // Try matching by name
        if (!lineCode) {
            for (const [code, name] of Object.entries(lineCodeToName)) {
                if (route.name.includes(name) || route.name.replace(/-/g, ' ').includes(name.replace(/-/g, ' '))) {
                    lineCode = code;
                    break;
                }
            }
        }

        // Try matching LRT loops
        if (!lineCode) {
            if (/sengkang/i.test(route.name)) lineCode = 'STL';
            else if (/punggol/i.test(route.name)) lineCode = 'PTL';
            else if (/bukit\s*panjang/i.test(route.name)) lineCode = 'BPL';
        }

        if (lineCode) {
            if (!routesByLineCode[lineCode]) {
                routesByLineCode[lineCode] = [];
            }
            routesByLineCode[lineCode].push(route);
        } else {
            console.warn(`[Parser] Could not classify OSM route: "${route.name}" (ref: ${route.ref})`);
        }
    }

    // Build line objects
    for (const lineRelation of lineRelationsData) {
        const lineCode = lineRelation.lineCode;
        const lineName = lineRelation.lineName;
        const osmLineRoutes = routesByLineCode[lineCode] || [];

        const linePolylines = [];
        const seenSegments = new Set();

        for (const route of osmLineRoutes) {
            for (const segment of (route.segments || [])) {
                if (!Array.isArray(segment) || segment.length === 0) continue;
                const fwdHash = segment.map(p => `${p[0].toFixed(6)},${p[1].toFixed(6)}`).join('|');
                const revHash = [...segment].reverse().map(p => `${p[0].toFixed(6)},${p[1].toFixed(6)}`).join('|');
                const canonicalHash = fwdHash < revHash ? fwdHash : revHash;
                if (!seenSegments.has(canonicalHash)) {
                    seenSegments.add(canonicalHash);
                    linePolylines.push(polyline.encode(segment));
                }
            }
        }

        const isLrt = !!lrtLineMap[lineCode];

        lines.push({
            name: lineName,
            lineColor: officialLineColors[lineCode] || '#888888',
            code: lineCode,
            type: isLrt ? 'lrt' : 'mrt',
            stations: lineRelation.stations.map(stn => ({
                code: normalizeStationCode(stn.code),
                name: stn.name,
            })),
            polyline: linePolylines,
        });
    }

    return lines;
}


// ─── Operator & LTA Data Lookup ──────────────────────────────────────────────

/**
 * Auto-discover canonical LTA terminus directions per line from single-line
 * stations in lta_mrt_data.json so operator fallback only fills genuine LTA
 * line gaps (never appending stale pre-CCL6 SMRT labels or transfer advisories).
 */
function buildLineTimingContext(ltaData, lineRelationsData, canonicalStationNames) {
    const codeToLine = new Map();
    for (const lineRel of (lineRelationsData || [])) {
        for (const stn of (lineRel.stations || [])) {
            const code = normalizeStationCode(stn.code);
            if (code) codeToLine.set(code, lineRel.lineCode);
        }
    }

    const lineDirCounts = {};
    for (const entry of (ltaData || [])) {
        if (!entry || !entry.id) continue;
        const codes = entry.id.split('-').map(normalizeStationCode).filter(Boolean);
        const lines = [...new Set(codes.map(c => codeToLine.get(c)).filter(Boolean))];
        if (lines.length !== 1) continue;
        const line = lines[0];
        if (line === 'EWL' && codes.every(c => c.startsWith('CG'))) continue;

        if (!lineDirCounts[line]) lineDirCounts[line] = {};
        for (const dir of (entry.directions || [])) {
            if (!hasTrainTimes(dir)) continue;
            const towards = cleanTowards(dir.towards);
            if (!towards) continue;
            lineDirCounts[line][towards] = (lineDirCounts[line][towards] || 0) + 1;
        }
    }

    const lineTermini = {};
    for (const [line, counts] of Object.entries(lineDirCounts)) {
        const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
        const maxCount = sorted[0] ? sorted[0][1] : 0;
        lineTermini[line] = sorted
            .filter(([, count]) => count >= Math.max(2, maxCount * 0.2))
            .slice(0, 2)
            .map(([towards]) => towards);
    }

    return { codeToLine, lineTermini, canonicalStationNames };
}

/**
 * Finds Operator & LTA station data (train times, exits, landmarks, amenities)
 * matching the station codes. LTA train timings are primary; Operator directions
 * are appended ONLY to fill genuine line-level gaps missing from LTA (e.g.
 * Dhoby Ghaut NEL HarbourFront, Tampines DTL Expo, Sengkang/Punggol LRT loops),
 * preferring the operator that actually runs the missing line.
 */
function findOperatorData(ltaData, operatorData, stationCodes, stationName = '', timingContext = null) {
    const normalizedCodes = [...new Set((stationCodes || []).map(normalizeStationCode).filter(Boolean))].sort();
    const canonicalStationNames = (timingContext && timingContext.canonicalStationNames) || new Set();
    const result = {
        trainFirstLastData: [],
        operatorExits: [],
        ltaExits: [],
        amenities: [],
    };

    const seenTowards = new Set();
    const seenAmenities = new Set();
    const pushAmenity = (amObj) => {
        if (!amObj || typeof amObj.name !== 'string') return;
        const name = amObj.name.trim();
        if (!name) return;
        const key = `${name.toLowerCase()}|${amObj.type || ''}|${amObj.unit || ''}`;
        if (!seenAmenities.has(key)) {
            seenAmenities.add(key);
            result.amenities.push({ ...amObj, name });
        }
    };

    const foodKeywords = [
        "cafe", "bakery", "restaurant", "food", "macdonald", "burger", "salad",
        "eat", "donut", "coffee", "bean", "tea", "juice", "cake", "pastry", "pastries",
    ];

    // 1. Primary train timings & fallback exits from ALL matching LTA entries
    const ltaExitsMap = new Map();
    for (const entry of ltaData) {
        if (!entry || !entry.id) continue;
        const ltaCodes = entry.id.split('-').map(normalizeStationCode).filter(Boolean).sort();
        const exactMatch = normalizedCodes.join('-') === ltaCodes.join('-');
        const codeMatch = normalizedCodes.some(c =>
            c === entry.id || c === normalizeStationCode(entry.id) || ltaCodes.includes(c)
        );
        if (exactMatch || codeMatch) {
            if (Array.isArray(entry.directions)) {
                for (const dir of entry.directions) {
                    if (!hasTrainTimes(dir)) continue;
                    const normTowards = normalizeTowards(dir.towards);
                    if (!normTowards || seenTowards.has(normTowards)) continue;
                    seenTowards.add(normTowards);
                    result.trainFirstLastData.push({
                        ...dir,
                        firstTrain: normalizeTimingEntries(dir.firstTrain),
                        lastTrain: normalizeTimingEntries(dir.lastTrain),
                    });
                }
            }
            if (Array.isArray(entry.exits)) {
                for (const exit of entry.exits) {
                    if (!exit || typeof exit.exit !== 'string') continue;
                    const exitName = normalizeExitName(exit.exit);
                    const exitKey = exitName.toLowerCase();
                    if (!exitKey) continue;
                    if (!ltaExitsMap.has(exitKey)) {
                        ltaExitsMap.set(exitKey, {
                            exitName,
                            exitKey,
                            landmarks: mergeLandmarks(exit.landmarks),
                        });
                    } else {
                        const existing = ltaExitsMap.get(exitKey);
                        existing.landmarks = mergeLandmarks(existing.landmarks, exit.landmarks);
                    }
                }
            }
        }
    }
    result.ltaExits = Array.from(ltaExitsMap.values());

    // Drop duplicate LTA directions that copy a canonical line terminus's exact
    // schedule under a stale/non-terminus label (e.g. Xilin DT36 listing both
    // "Expo" and "Sungei Bedok" with identical timings).
    if (timingContext && result.trainFirstLastData.length > 1) {
        const { codeToLine, lineTermini } = timingContext;
        const stationLines = [...new Set(normalizedCodes.map(c => codeToLine.get(c)).filter(Boolean))];
        const canonicalTerminiNorms = new Set();
        for (const line of stationLines) {
            for (const terminus of (lineTermini[line] || [])) {
                const tn = normalizeTowards(terminus);
                if (tn) {
                    canonicalTerminiNorms.add(tn);
                    canonicalTerminiNorms.add(`${tn}${line.toLowerCase()}`);
                }
            }
        }
        const isCanonicalDir = (towards) => {
            const cleaned = cleanTowards(towards);
            if (/\b(East|West)\s+Loop\b/i.test(cleaned)) return true;
            const norm = normalizeTowards(cleaned);
            if (canonicalTerminiNorms.has(norm)) return true;
            const stripped = normalizeTowards(cleaned.replace(/\s*\([A-Z]{2,4}\)\s*$/i, ''));
            return Boolean(stripped && canonicalTerminiNorms.has(stripped));
        };

        const scheduleGroups = new Map();
        for (const dir of result.trainFirstLastData) {
            const sig = JSON.stringify({ firstTrain: dir.firstTrain, lastTrain: dir.lastTrain });
            if (!scheduleGroups.has(sig)) scheduleGroups.set(sig, []);
            scheduleGroups.get(sig).push(dir);
        }

        const staleDirs = new Set();
        for (const group of scheduleGroups.values()) {
            if (group.length < 2) continue;
            if (!group.some(d => isCanonicalDir(d.towards))) continue;
            for (const d of group) {
                if (!isCanonicalDir(d.towards)) {
                    staleDirs.add(d);
                }
            }
        }

        if (staleDirs.size > 0) {
            result.trainFirstLastData = result.trainFirstLastData.filter(d => !staleDirs.has(d));
            seenTowards.clear();
            for (const d of result.trainFirstLastData) {
                const norm = normalizeTowards(d.towards);
                if (norm) seenTowards.add(norm);
            }
        }
    }

    // 2. Exits, amenities, and candidate operator train timings
    const operatorExitsMap = new Map();
    const candidateOperatorDirs = [];
    for (const entry of operatorData) {
        if (!entry) continue;
        const entryCodes = (entry.codes || []).map(normalizeStationCode).filter(Boolean);
        const hasCodeMatch = normalizedCodes.some(c => entryCodes.includes(c));
        if (!hasCodeMatch) continue;

        if (Array.isArray(entry.exits)) {
            for (const exit of entry.exits) {
                if (!exit || typeof exit.exit !== 'string') continue;
                const exitName = normalizeExitName(exit.exit);
                const exitKey = exitName.toLowerCase();
                if (!exitKey) continue;
                const isLrt = typeof exit.isLrt === 'boolean' ? exit.isLrt : undefined;
                const modeKey = isLrt === true ? 'LRT' : isLrt === false ? 'MRT' : 'ANY';
                const dedupeKey = `${exitKey}|${modeKey}`;
                if (!operatorExitsMap.has(dedupeKey)) {
                    operatorExitsMap.set(dedupeKey, {
                        exitName,
                        exitKey,
                        isLrt,
                        landmarks: mergeLandmarks(exit.landmarks),
                    });
                } else {
                    const existing = operatorExitsMap.get(dedupeKey);
                    existing.landmarks = mergeLandmarks(existing.landmarks, exit.landmarks);
                }
            }
        }

        if (Array.isArray(entry.trainFirstLastData)) {
            for (const dir of entry.trainFirstLastData) {
                if (!hasTrainTimes(dir)) continue;
                if (!isValidOperatorDirection(dir.towards, canonicalStationNames)) continue;
                candidateOperatorDirs.push({
                    operator: entry.operator || '',
                    dir,
                });
            }
        }

        if (Array.isArray(entry.amenities)) {
            for (const am of entry.amenities) {
                if (!am || typeof am.name !== 'string') continue;
                if (am.type === 'facility') {
                    // Ignore facilities like wide faregates
                } else if (am.name.startsWith('ATM: ')) {
                    pushAmenity({ name: am.name.substring(5), type: 'ATM' });
                } else if (am.name.toLowerCase().startsWith('bicycle racks: ')) {
                    const val = (am.name.split(':')[1] || '').trim().toLowerCase();
                    if (val === 'yes' || val === 'true') {
                        pushAmenity({ name: 'Bicycle Racks', type: 'Bicycle Racks' });
                    }
                } else if (am.name.toLowerCase().startsWith('bicycle: ')) {
                    // Ignore
                } else if (am.name.startsWith('TransitLink Ticket Office')) {
                    const match = am.name.match(/^TransitLink Ticket Office(?:\s*:\s*(.*))?$/i);
                    const desc = match && match[1] ? match[1].trim() : '';
                    const obj = { name: 'TransitLink Ticket Office', type: 'ticket_office' };
                    if (desc) obj.description = desc;
                    pushAmenity(obj);
                } else {
                    const cloned = { ...am };
                    const nameLower = cloned.name.toLowerCase();
                    if (nameLower.includes('clinic') || nameLower.includes('medical') || nameLower.includes('dental')) {
                        cloned.type = 'clinic';
                    } else if (foodKeywords.some(kw => nameLower.includes(kw))) {
                        cloned.type = 'food';
                    }
                    pushAmenity(cloned);
                }
            }
        }
    }
    result.operatorExits = Array.from(operatorExitsMap.values());

    // 3. Fill genuine line-level LTA timing gaps from operator data
    const isCompleteDir = (d) =>
        Array.isArray(d.firstTrain) && d.firstTrain.length > 0 &&
        Array.isArray(d.lastTrain) && d.lastTrain.length > 0;
    const hasCompleteDirection =
        result.trainFirstLastData.some(isCompleteDir) ||
        candidateOperatorDirs.some(({ dir }) => isCompleteDir(dir));

    const appendOperatorDir = (dir) => {
        if (!isCompleteDir(dir) && hasCompleteDirection) return false;
        const normTowards = normalizeTowards(dir.towards);
        if (!normTowards || seenTowards.has(normTowards)) return false;
        seenTowards.add(normTowards);
        result.trainFirstLastData.push({
            ...dir,
            towards: cleanTowards(dir.towards),
            firstTrain: normalizeTimingEntries(dir.firstTrain),
            lastTrain: normalizeTimingEntries(dir.lastTrain),
        });
        return true;
    };

    if (result.trainFirstLastData.length === 0 || !timingContext) {
        // Fallback when LTA has zero timings for a station
        for (const { dir } of candidateOperatorDirs) {
            appendOperatorDir(dir);
        }
    } else {
        const { codeToLine, lineTermini } = timingContext;
        const stationLines = [...new Set(normalizedCodes.map(c => codeToLine.get(c)).filter(Boolean))];
        const stationNameNorm = normalizeTowards(stationName);

        for (const line of stationLines) {
            const preferredOp = SBST_LINES.has(line) ? 'SBST' : (SMRT_LINES.has(line) ? 'SMRT' : '');

            // LRT town-centre hubs (STC / PTC): supplement East & West Loop timings if absent from LTA
            const isLrtHub = (line === 'STL' && normalizedCodes.includes('STC')) ||
                (line === 'PTL' && normalizedCodes.includes('PTC'));
            if (isLrtHub) {
                const loopCandidates = candidateOperatorDirs.filter(({ operator, dir }) =>
                    /\b(East|West)\s+Loop\b/i.test(cleanTowards(dir.towards)) &&
                    (!preferredOp || operator === preferredOp)
                );
                for (const { dir } of loopCandidates) {
                    appendOperatorDir(dir);
                }
                continue;
            }

            // Skip main EWL termini checks for Changi Airport branch-only codes (CG1, CG2)
            if (line === 'EWL') {
                const ewlCodes = normalizedCodes.filter(c => codeToLine.get(c) === 'EWL');
                if (ewlCodes.length > 0 && ewlCodes.every(c => c.startsWith('CG'))) continue;
            }

            for (const terminus of (lineTermini[line] || [])) {
                const termNorm = normalizeTowards(terminus);
                if (!termNorm || termNorm === stationNameNorm) continue;
                const alreadyPresent =
                    seenTowards.has(termNorm) ||
                    seenTowards.has(`${termNorm}${line.toLowerCase()}`);
                if (alreadyPresent) continue;

                // Prefer the operator that actually runs this line (e.g. SBST for NEL at Dhoby Ghaut)
                const preferredMatch = candidateOperatorDirs.find(({ operator, dir }) =>
                    operator === preferredOp && normalizeTowards(dir.towards) === termNorm && isCompleteDir(dir)
                );
                const fallbackMatch = preferredMatch || candidateOperatorDirs.find(({ dir }) =>
                    normalizeTowards(dir.towards) === termNorm && isCompleteDir(dir)
                );
                if (fallbackMatch) {
                    appendOperatorDir(fallbackMatch.dir);
                }
            }
        }
    }

    return result;
}


module.exports = {
    parseMRTData,
    runMRTPipeline
};
