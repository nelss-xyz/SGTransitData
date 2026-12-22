const path = require('path');
require('dotenv').config({ quiet: true });
const { REPO_ROOT, atomicWriteJSON, sleep } = require('./httpUtils');

const DEFAULT_OVERPASS_ENDPOINTS = [
    'https://overpass.openstreetmap.fr/api/interpreter',
    'https://overpass-api.de/api/interpreter',
    'https://maps.vk.com/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
];
const OVERPASS_ENDPOINTS = process.env.OVERPASS_URL
    ? [process.env.OVERPASS_URL, ...DEFAULT_OVERPASS_ENDPOINTS.filter((u) => u !== process.env.OVERPASS_URL)]
    : DEFAULT_OVERPASS_ENDPOINTS;

const REQUEST_TIMEOUT_MS = 45000;
const MAX_RETRY_ROUNDS = 3;
const RETRY_BASE_DELAY_MS = 5000;
const OUTPUT_FILE = path.join(REPO_ROOT, 'Data/Raw/mrt/osm_mrt_data.json');

// Singapore bounding box (south, west, north, east) used to pre-filter spatial
// lookups before applying the exact Singapore admin area polygon.
const SG_BBOX = '1.15,103.58,1.48,104.10';

let preferredEndpoint = null;

/**
 * Fetches all Singapore MRT/LRT data from OpenStreetMap via the Overpass API.
 *
 * Makes 2 requests:
 *   1. Stations and subway entrances
 *   2. Rail line route geometries
 *
 * Parses the raw OSM data into a structured intermediate JSON format
 * that MRTDataParser.js can consume.
 */

async function fetchFromOverpassEndpoint(endpoint, query, description) {
    const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Accept': 'application/json',
            'User-Agent': `SGTransitDataScript ${process.env.CONTACT_EMAIL}`,
        },
        body: new URLSearchParams({ data: query }).toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const bodyText = await response.text();

    if (!response.ok) {
        const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 160);
        throw new Error(`HTTP ${response.status}${snippet ? ` (${snippet})` : ''}`);
    }

    let data;
    try {
        data = JSON.parse(bodyText);
    } catch {
        // Some Overpass mirrors return HTTP 200 with an XHTML error page on backend failure
        const snippet = bodyText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
        throw new Error(`Invalid JSON response (${snippet || 'empty body'})`);
    }

    if (data.remark && /error|timed?\s*out|memory/i.test(data.remark)) {
        throw new Error(`Overpass runtime remark: ${data.remark}`);
    }

    if (!Array.isArray(data.elements) || data.elements.length === 0) {
        throw new Error(`Unexpected empty Overpass result for ${description}`);
    }

    return data;
}

async function queryOverpass(query, description) {
    console.log(`[OSM] Fetching ${description}...`);

    if (!process.env.CONTACT_EMAIL) {
        throw new Error('No CONTACT_EMAIL found in .env — required for OSM User-Agent');
    }

    const endpoints = preferredEndpoint
        ? [preferredEndpoint, ...OVERPASS_ENDPOINTS.filter((u) => u !== preferredEndpoint)]
        : OVERPASS_ENDPOINTS;

    const errors = [];

    for (let round = 1; round <= MAX_RETRY_ROUNDS; round++) {
        for (const endpoint of endpoints) {
            try {
                const data = await fetchFromOverpassEndpoint(endpoint, query, description);
                preferredEndpoint = endpoint;
                console.log(`[OSM] Got ${data.elements.length} elements for ${description} (via ${endpoint})`);
                return data;
            } catch (err) {
                const message = err && err.message ? err.message : String(err);
                console.warn(`[OSM] Attempt ${round}/${MAX_RETRY_ROUNDS} failed on ${endpoint} (${description}): ${message}`);
                errors.push(`[round ${round}] ${endpoint}: ${message}`);
            }
        }

        if (round < MAX_RETRY_ROUNDS) {
            const delayMs = RETRY_BASE_DELAY_MS * round;
            console.log(`[OSM] All Overpass endpoints failed in round ${round}; retrying in ${delayMs / 1000}s...`);
            await sleep(delayMs);
        }
    }

    throw new Error(
        `Overpass API error (${description}) after ${MAX_RETRY_ROUNDS} rounds across ${endpoints.length} endpoints:\n  ${errors.join('\n  ')}`
    );
}


// ─── Query 1: Stations and Subway Entrances ──────────────────────────────────

const QUERY_STATIONS = `
[out:json][timeout:60][bbox:${SG_BBOX}];
area["ISO3166-1"="SG"]["admin_level"="2"]->.sg;

// All MRT/LRT stations (nodes, ways, and relations)
// Includes subway, light_rail, and monorail (BP/PE/PW LRT are tagged as monorail)
(
  nwr(area.sg)["railway"="station"]["station"~"subway|light_rail|monorail"];
  nwr(area.sg)["railway"="station"]["public_transport"="station"]["ref"~"^(BP|PE|PW|SE|SW|STC|PTC)"];
  node(area.sg)["railway"="subway_entrance"];
);
out center;
`;


// ─── Query 2: Rail Line Routes ───────────────────────────────────────────────

const QUERY_ROUTES = `
[out:json][timeout:60][bbox:${SG_BBOX}];
area["ISO3166-1"="SG"]["admin_level"="2"]->.sg;
rel(area.sg)["route"~"subway|light_rail|monorail"];
out geom;
`;


// ─── Data Processing ─────────────────────────────────────────────────────────

/**
 * Processes the raw Overpass response for Query 1 into structured data.
 *
 * Returns an object with:
 *   - stations: array of { osmId, osmType, name, nameZh, nameTa, ref, lat, lon, network, station }
 *   - entrances: array of { osmId, name, ref, rawName, stationName, network, lat, lon }
 */
function processStationsData(data) {
    const stations = [];
    const entrances = [];

    for (const el of data.elements) {
        if (!el.tags) continue;
        if (el.type !== 'node' && el.type !== 'way' && el.type !== 'relation') continue;

        const lat = el.type === 'node' ? el.lat : el.center && el.center.lat;
        const lon = el.type === 'node' ? el.lon : el.center && el.center.lon;

        const isRailStation =
            el.tags.railway === 'station' &&
            ((typeof el.tags.station === 'string' && /subway|light_rail|monorail/.test(el.tags.station)) ||
                (el.tags.public_transport === 'station' && Boolean(el.tags.ref)));

        if (isRailStation) {
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
            stations.push({
                osmId: el.id,
                osmType: el.type,
                name: el.tags.name || '',
                nameZh: el.tags['name:zh'] || el.tags['name:zh-Hans'] || '',
                nameTa: el.tags['name:ta'] || '',
                ref: el.tags.ref || '',
                lat,
                lon,
                network: el.tags.network || '',
                station: el.tags.station || '',
            });
        }

        if (el.type === 'node' && el.tags.railway === 'subway_entrance') {
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
            entrances.push({
                osmId: el.id,
                name: el.tags.ref || el.tags.name || 'Unlabeled',
                ref: el.tags.ref || '',
                rawName: el.tags.name || '',
                stationName: el.tags.station || el.tags.description || '',
                network: el.tags.network || '',
                lat,
                lon,
            });
        }
    }

    return {
        stations,
        entrances,
    };
}


/**
 * Processes the raw Overpass response for Query 2 (rail routes).
 *
 * Returns an array of route objects:
 *   { name, ref, colour, network, routeType, osmId, segments }
 */
function processRoutesData(data) {
    const routes = [];

    for (const el of data.elements) {
        if (el.type !== 'relation') continue;
        if (!el.tags || !el.tags.route) continue;

        // Extract the line geometry from the relation's way members
        const segments = [];
        for (const member of (el.members || [])) {
            if (member.type === 'way' && member.geometry && member.geometry.length > 0) {
                const coords = member.geometry.map((p) => [p.lat, p.lon]);
                segments.push(coords);
            }
        }

        if (segments.length > 0) {
            routes.push({
                name: el.tags.name || '',
                ref: el.tags.ref || '',
                colour: el.tags.colour || '',
                network: el.tags.network || '',
                routeType: el.tags.route,
                osmId: el.id,
                segments,
            });
        }
    }

    return routes;
}


// ─── Main ────────────────────────────────────────────────────────────────────

async function fetchOSMMRTData() {
    try {
        // Query 1: Stations and subway entrances
        const stationsRaw = await queryOverpass(QUERY_STATIONS, 'stations and subway entrances');

        // Brief delay to be respectful to the Overpass server
        console.log('[OSM] Waiting 5s before next query...');
        await sleep(5000);

        // Query 2: Rail line routes
        const routesRaw = await queryOverpass(QUERY_ROUTES, 'rail line routes');

        // Process both datasets
        const stationsData = processStationsData(stationsRaw);
        const routesData = processRoutesData(routesRaw);

        if (stationsData.stations.length === 0 || routesData.length === 0) {
            throw new Error(
                `Refusing to overwrite ${OUTPUT_FILE}: parsed ${stationsData.stations.length} stations and ${routesData.length} routes.`
            );
        }

        const output = {
            ...stationsData,
            routes: routesData,
            fetchedAt: new Date().toISOString(),
        };

        atomicWriteJSON(OUTPUT_FILE, output);
        console.log(`\n[OSM] All MRT data saved to ${OUTPUT_FILE}`);
        console.log(`[OSM] Summary: ${stationsData.stations.length} stations, ${stationsData.entrances.length} entrances, ${routesData.length} routes`);
    } catch (error) {
        console.error('[OSM] Fatal error fetching MRT data:', error);
        throw error;
    }
}

module.exports = { fetchOSMMRTData };

if (require.main === module) {
    fetchOSMMRTData().catch((err) => {
        console.error('[OSM] Fatal error:', err.message);
        process.exit(1);
    });
}
