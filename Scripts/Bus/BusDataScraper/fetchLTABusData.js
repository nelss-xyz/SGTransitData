/**
 * fetchLTABusData.js
 * ==================
 * Fetches bus stop and service data from LTA's website XML APIs.
 * This covers Premium, City Direct, and Shuttle services that are
 * NOT available on the DataMall API.
 *
 * Saves results to:
 *   ./Data/Raw/bus/lta_stops.json        — All stops from bus_stops.xml
 *   ./Data/Raw/bus/lta_services.json     — Service list from bus_services.xml
 *   ./Data/Raw/bus/lta_routes.json       — Route stop sequences for special services
 *                                          (Premium, City Direct, Shuttle only)
 *
 * Key format in lta_routes.json:
 *   CITYDIRECT / numeric PREMIUM → keyed by service number (e.g. "651")
 *   -* PREMIUM / SHUTTLE*        → keyed by description string (e.g. "RWS 8 - ...")
 *
 * Special service categories scraped (not on DataMall):
 *   CITYDIRECT, PREMIUM, SHUTTLEATTRACTIONS, SHUTTLEHOSPITALS
 */

'use strict';

const fs = require('fs');
const path = require('path');
const xml2js = require('xml2js');
const { fetchTextWithRetry, atomicWriteJSON, sleep } = require('./httpUtils');

const LTA_BASE = 'https://www.lta.gov.sg/map/busService';
const LTA_STOPS_XML = `${LTA_BASE}/bus_stops.xml`;
const LTA_SERVICES_XML = `${LTA_BASE}/bus_services.xml`;
const LTA_ROUTE_BASE = `${LTA_BASE}/bus_route_xml`;

// Only fetch routes for services in these LTA-only categories
const SPECIAL_CATEGORIES = ['CITYDIRECT', 'PREMIUM', 'SHUTTLEATTRACTIONS', 'SHUTTLEHOSPITALS'];

const CONCURRENCY = 4;
const DELAY_MS = 150;
const RATE_LIMIT_BATCH_DELAY_MS = 12000;
const MAX_RETRIES = 3;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_FAILURE_RATIO = 0.1;

const RAW_DIR = path.resolve(__dirname, '../../../Data/Raw/bus');
const STOPS_OUT = path.join(RAW_DIR, 'lta_stops.json');
const SERVICES_OUT = path.join(RAW_DIR, 'lta_services.json');
const ROUTES_OUT = path.join(RAW_DIR, 'lta_routes.json');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function encodePathSegments(filePath) {
    return String(filePath)
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
}

function parseXML(xmlString) {
    return new Promise((resolve, reject) => {
        xml2js.parseString(xmlString, { trim: true, explicitArray: false }, (err, r) => {
            if (err) reject(err);
            else resolve(r);
        });
    });
}

// ─── Fetch LTA stop list ──────────────────────────────────────────────────────

async function fetchLTAStops() {
    console.log(`  Fetching ${LTA_STOPS_XML}...`);
    const xml = await fetchTextWithRetry(LTA_STOPS_XML, {
        maxRetries: MAX_RETRIES,
        timeoutMs: REQUEST_TIMEOUT_MS,
        logPrefix: '[LTA Bus]',
    });
    const parsed = await parseXML(xml);
    let rawStops = parsed && parsed.busstops && parsed.busstops.busstop;
    if (!rawStops) {
        throw new Error('Unexpected bus_stops.xml payload: missing busstops.busstop');
    }
    if (!Array.isArray(rawStops)) rawStops = [rawStops];

    const stops = [];
    for (const s of rawStops) {
        const code = s && s.$ && s.$.name ? String(s.$.name).trim() : '';
        if (!code) continue;
        const lat = parseFloat(s.coordinates && s.coordinates.lat);
        const lng = parseFloat(s.coordinates && s.coordinates.long);
        stops.push({
            code,
            name: typeof s.details === 'string' ? s.details.trim() : '',
            lat: Number.isFinite(lat) ? lat : null,
            lng: Number.isFinite(lng) ? lng : null,
        });
    }

    if (stops.length === 0) {
        throw new Error('Parsed 0 stops from bus_stops.xml; refusing to overwrite cache.');
    }

    console.log(`  Found ${stops.length} stops in LTA XML`);
    return stops;
}

// ─── Fetch LTA service list ───────────────────────────────────────────────────

async function fetchLTAServices() {
    console.log(`  Fetching ${LTA_SERVICES_XML}...`);
    const xml = await fetchTextWithRetry(LTA_SERVICES_XML, {
        maxRetries: MAX_RETRIES,
        timeoutMs: REQUEST_TIMEOUT_MS,
        logPrefix: '[LTA Bus]',
    });
    const parsed = await parseXML(xml);
    const root = parsed && parsed.bus_service_list;
    if (!root || typeof root !== 'object') {
        throw new Error('Unexpected bus_services.xml payload: missing bus_service_list');
    }

    const services = [];

    for (const [category, section] of Object.entries(root)) {
        if (!section || typeof section !== 'object') continue;
        let svcList = section.bus_service;
        if (!svcList) continue;
        if (!Array.isArray(svcList)) svcList = [svcList];

        for (const svc of svcList) {
            if (!svc || !svc.number) continue;
            let routeFiles = [];
            if (svc.routeFile && svc.routeFile.file) {
                routeFiles = (Array.isArray(svc.routeFile.file)
                    ? svc.routeFile.file
                    : [svc.routeFile.file]
                )
                    .map((f) => (typeof f === 'string' ? f.trim() : ''))
                    .filter(Boolean);
            }
            services.push({
                number: String(svc.number).trim(),
                category,
                description: typeof svc.description === 'string' ? svc.description.trim() || null : null,
                routeFiles,
            });
        }
    }

    if (services.length === 0) {
        throw new Error('Parsed 0 services from bus_services.xml; refusing to overwrite cache.');
    }

    console.log(`  Found ${services.length} services in LTA XML`);
    return services;
}

// ─── Fetch LTA route XMLs for special services ────────────────────────────────

async function fetchLTARoutes(services) {
    const specialServices = services.filter((s) => SPECIAL_CATEGORIES.includes(s.category));
    console.log(`  Fetching route XMLs for ${specialServices.length} special services...`);

    // Collect unique route files preserving deterministic order
    const uniqueFiles = [];
    const seenFiles = new Set();
    for (const svc of specialServices) {
        for (const file of svc.routeFiles) {
            if (!seenFiles.has(file)) {
                seenFiles.add(file);
                uniqueFiles.push(file);
            }
        }
    }

    const fileDataByName = new Map();
    let done = 0;
    let failedCount = 0;
    const total = uniqueFiles.length;

    // Fetch each unique file independently so Promise.all order never scrambles direction order
    for (let i = 0; i < uniqueFiles.length; i += CONCURRENCY) {
        const batch = uniqueFiles.slice(i, i + CONCURRENCY);
        let batchRateLimited = false;

        await Promise.all(
            batch.map(async (file) => {
                const url = `${LTA_ROUTE_BASE}/${encodePathSegments(file)}`;
                try {
                    const xml = await fetchTextWithRetry(url, {
                        maxRetries: MAX_RETRIES,
                        timeoutMs: REQUEST_TIMEOUT_MS,
                        onRateLimit: () => {
                            batchRateLimited = true;
                        },
                        logPrefix: '[LTA Bus]',
                    });
                    const parsed = await parseXML(xml);
                    const route = parsed && parsed.route;
                    if (!route) return;

                    let directions = route.direction;
                    if (!directions) return;
                    if (!Array.isArray(directions)) directions = [directions];

                    const dirData = directions.map((dir) => {
                        const dirName = (dir && dir.$ && dir.$.name) ? String(dir.$.name).trim() : '';
                        let stops = dir && dir.busstop;
                        if (!stops) return { name: dirName, stops: [] };
                        if (!Array.isArray(stops)) stops = [stops];
                        const stopCodes = stops
                            .map((s) => (typeof s === 'string' ? s.trim() : s && s.$ && s.$.name ? String(s.$.name).trim() : ''))
                            .filter(Boolean);
                        return { name: dirName, stops: stopCodes };
                    });

                    let parsedFare = null;
                    if (typeof route.fare === 'string' && route.fare.trim()) {
                        parsedFare = route.fare.trim();
                    }

                    let parsedSchedule = null;
                    if (route.schedule) {
                        if (typeof route.schedule === 'string' && route.schedule.trim()) {
                            parsedSchedule = route.schedule.trim();
                        } else if (typeof route.schedule.title === 'string' && route.schedule.title.trim()) {
                            parsedSchedule = route.schedule.title.trim();
                        }
                    }

                    fileDataByName.set(file, {
                        directions: dirData,
                        fare: parsedFare,
                        schedule: parsedSchedule,
                    });
                } catch (e) {
                    failedCount++;
                    console.warn(`\n  Warning: Failed to fetch ${url}: ${e.message}`);
                }
                done++;
            })
        );

        process.stdout.write(`\r  Route XMLs: ${done}/${total} fetched...`);
        if (i + CONCURRENCY < uniqueFiles.length) {
            await sleep(batchRateLimited ? RATE_LIMIT_BATCH_DELAY_MS : DELAY_MS);
        }
    }

    console.log(); // newline

    if (total > 0 && failedCount / total > MAX_FAILURE_RATIO) {
        throw new Error(
            `Aborting LTA route scrape: ${failedCount}/${total} (${((failedCount / total) * 100).toFixed(1)}%) route XMLs failed.`
        );
    }

    // Reassemble per-service directions in deterministic routeFiles order with sequence dedup
    const results = {};
    for (const svc of specialServices) {
        const entry = { directions: [], fare: null, schedule: null };
        const seenStopSeqs = new Set();

        for (const file of svc.routeFiles) {
            const fileData = fileDataByName.get(file);
            if (!fileData) continue;

            for (const dir of fileData.directions) {
                const seqKey = JSON.stringify(dir.stops);
                if (dir.stops.length > 0 && seenStopSeqs.has(seqKey)) {
                    continue;
                }
                if (dir.stops.length > 0) seenStopSeqs.add(seqKey);
                entry.directions.push(dir);
            }
            if (fileData.fare) entry.fare = fileData.fare;
            if (fileData.schedule) entry.schedule = fileData.schedule;
        }

        results[svc.number] = entry;
    }

    // Attach metadata from service list.
    // For SHUTTLEATTRACTIONS and SHUTTLEHOSPITALS, use description as key.
    // For PREMIUM services whose number starts with '-', also use description as key.
    // For CITYDIRECT and numeric PREMIUMs, keep the service number as key.
    const SHUTTLE_CATEGORIES = ['SHUTTLEATTRACTIONS', 'SHUTTLEHOSPITALS'];
    const enriched = {};
    for (const svc of specialServices) {
        const isShuttle = SHUTTLE_CATEGORIES.includes(svc.category);
        const isSpecialPremium = svc.category === 'PREMIUM' && svc.number.startsWith('-');
        const useDescriptionAsKey = Boolean((isShuttle || isSpecialPremium) && svc.description);

        let key = useDescriptionAsKey ? svc.description : svc.number;
        if (enriched[key]) {
            const disambiguated = `${key} (${svc.number})`;
            console.warn(`  Warning: Duplicate LTA service key "${key}"; disambiguating as "${disambiguated}"`);
            key = disambiguated;
        }

        const routeData = results[svc.number] || { directions: [], fare: null, schedule: null };

        enriched[key] = {
            category: svc.category,
            number: svc.number,
            description: useDescriptionAsKey ? null : svc.description,
            directions: routeData.directions,
            fare: routeData.fare,
            schedule: routeData.schedule,
        };
    }

    return enriched;
}

// ─── Main export ──────────────────────────────────────────────────────────────

async function fetchLTABusData() {
    console.log('[LTA Website] Fetching bus data from LTA website...');

    if (!fs.existsSync(RAW_DIR)) {
        fs.mkdirSync(RAW_DIR, { recursive: true });
    }

    const stops = await fetchLTAStops();
    const services = await fetchLTAServices();
    const routes = await fetchLTARoutes(services);

    atomicWriteJSON(STOPS_OUT, stops);
    console.log(`  ✓ Saved ${stops.length} stops → ${STOPS_OUT}`);

    atomicWriteJSON(SERVICES_OUT, services);
    console.log(`  ✓ Saved ${services.length} services → ${SERVICES_OUT}`);

    atomicWriteJSON(ROUTES_OUT, routes);
    console.log(`  ✓ Saved ${Object.keys(routes).length} special service routes → ${ROUTES_OUT}`);

    console.log('[LTA Website] Done.\n');
}

if (require.main === module) {
    fetchLTABusData().catch((err) => {
        console.error('[LTA Website] Fatal error:', err);
        process.exit(1);
    });
}

module.exports = { fetchLTABusData };
