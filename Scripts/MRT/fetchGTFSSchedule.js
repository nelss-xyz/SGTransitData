'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');

const REPO_ROOT = path.resolve(__dirname, '../..');
const OUTPUT_DIR = path.join(REPO_ROOT, 'Data', 'GTFS-MRT');
const SCHEDULES_DIR = path.join(OUTPUT_DIR, 'gtfs-schedules');
const CALENDAR_FILE = path.join(OUTPUT_DIR, 'gtfs-calendar.json');

const GTFS_API_URL = 'https://datamall2.mytransport.sg/ltaodataservice/GTFSScheduleTrain';
const SHARED_PLATFORM_HUBS = new Set(['STC', 'PTC', 'BP1']);

const STATION_CODE_ALIASES = {
    CE1: 'CC34',
    CE2: 'CC33',
};

function normalizeStationCode(raw) {
    if (!raw) return '';
    const trimmed = raw.trim().toUpperCase();
    return STATION_CODE_ALIASES[trimmed] || trimmed;
}

function parseCSVLine(line) {
    const result = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuotes) {
            if (ch === '"') {
                if (i + 1 < line.length && line[i + 1] === '"') {
                    current += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                current += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ',') {
            result.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    result.push(current.trim());
    return result;
}

function parseCSV(text) {
    if (!text) return [];
    const cleaned = text.replace(/^\uFEFF/, '');
    const lines = cleaned.split(/\r?\n/);
    let headerIdx = -1;
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim().length > 0) {
            headerIdx = i;
            break;
        }
    }
    if (headerIdx === -1) return [];

    const headers = parseCSVLine(lines[headerIdx]);
    const rows = [];
    for (let i = headerIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line || line.trim().length === 0) continue;
        const values = parseCSVLine(line);
        const obj = {};
        for (let j = 0; j < headers.length; j++) {
            obj[headers[j]] = j < values.length ? values[j] : '';
        }
        rows.push(obj);
    }
    return rows;
}

function parseTimeToSeconds(timeStr) {
    if (!timeStr) return null;
    const parts = timeStr.trim().split(':');
    if (parts.length !== 3) return null;
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) return null;
    return h * 3600 + m * 60 + s;
}

function extractEntryText(zip, fileName) {
    const entry = zip.getEntries().find((e) => {
        const base = path.basename(e.entryName).toLowerCase();
        return base === fileName.toLowerCase();
    });
    if (!entry) return null;
    return entry.getData().toString('utf8');
}

function resolveStationCodeForStop(stop) {
    const stopId = (stop.stop_id || '').trim().toUpperCase();
    const stopCode = normalizeStationCode(stop.stop_code || '');
    const parentStation = normalizeStationCode(stop.parent_station || '');

    // Tanah Merah Changi Airport branch: CG / CG_A / CG_B with parent EW4
    if (parentStation === 'EW4' && (stopCode === 'CG' || stopId.startsWith('CG'))) {
        return 'EW4';
    }

    // Prefer valid station code from parent_station when stop_code is missing or generic
    if (/^[A-Z]{2,3}\d{0,2}$/.test(stopCode)) {
        return stopCode;
    }
    if (/^[A-Z]{2,3}\d{0,2}$/.test(parentStation)) {
        return parentStation;
    }
    // Fallback: extract station code prefix from stop_id (e.g., "EW13_A" -> "EW13")
    const match = stopId.match(/^([A-Z]{2,3}\d{0,2})(?:[_-].*)?$/);
    if (match) {
        return normalizeStationCode(match[1]);
    }
    return '';
}

function extractPlatformLabel(stop, stationCode) {
    const rawPlatform = (stop.platform_code || '').trim();
    if (rawPlatform) {
        return rawPlatform;
    }
    const stopId = (stop.stop_id || '').trim();
    const idx = stopId.indexOf('_');
    if (idx !== -1 && idx + 1 < stopId.length) {
        return stopId.slice(idx + 1).replace(/_/g, ' / ');
    }
    const stopName = (stop.stop_name || '').trim();
    const platMatch = stopName.match(/platform\s+([A-Z0-9]+(?:\s*\/\s*[A-Z0-9]+)*)/i);
    if (platMatch) {
        return platMatch[1].replace(/\s*\/\s*/g, ' / ');
    }
    if (stopId.startsWith(stationCode)) {
        const suffix = stopId.slice(stationCode.length).replace(/^[_-]+/, '');
        if (suffix) return suffix;
    }
    return '';
}

function cleanHeadsign(raw) {
    if (!raw) return '';
    return raw.replace(/\s+/g, ' ').trim();
}

function pickDominantValue(countMap) {
    let best = '';
    let bestCount = -1;
    for (const [val, count] of countMap.entries()) {
        if (!val) continue;
        if (count > bestCount || (count === bestCount && val.localeCompare(best) < 0)) {
            best = val;
            bestCount = count;
        }
    }
    return best;
}

async function fetchGTFSZipBuffer() {
    const accountKey = process.env.LTA_ACCOUNT_KEY || process.env.ACCKEY;
    if (!accountKey) {
        throw new Error('Missing LTA_ACCOUNT_KEY (or ACCKEY) environment variable.');
    }

    const metaRes = await fetch(GTFS_API_URL, {
        headers: {
            AccountKey: accountKey,
            Accept: 'application/json',
        },
        signal: AbortSignal.timeout(30000),
    });

    if (!metaRes.ok) {
        throw new Error(`GTFSScheduleTrain API returned HTTP ${metaRes.status}`);
    }

    const meta = await metaRes.json();
    const zipUrl = meta?.value?.[0]?.link || meta?.value?.[0]?.Link || meta?.link || meta?.Link;
    if (!zipUrl) {
        throw new Error('GTFSScheduleTrain response missing download Link.');
    }

    console.log('Downloading GTFS schedule ZIP...');
    const zipRes = await fetch(zipUrl, {
        signal: AbortSignal.timeout(60000),
    });
    if (!zipRes.ok) {
        throw new Error(`Failed to download GTFS ZIP: HTTP ${zipRes.status}`);
    }

    const arrayBuffer = await zipRes.arrayBuffer();
    console.log(`Downloaded ${(arrayBuffer.byteLength / 1048576).toFixed(2)} MB ZIP.`);
    return Buffer.from(arrayBuffer);
}

function buildGTFSMRTData(zipBuffer) {
    const zip = new AdmZip(zipBuffer);

    const feedInfoRows = parseCSV(extractEntryText(zip, 'feed_info.txt'));
    const calendarRows = parseCSV(extractEntryText(zip, 'calendar.txt'));
    const calendarDateRows = parseCSV(extractEntryText(zip, 'calendar_dates.txt'));
    const routeRows = parseCSV(extractEntryText(zip, 'routes.txt'));
    const stopRows = parseCSV(extractEntryText(zip, 'stops.txt'));
    const tripRows = parseCSV(extractEntryText(zip, 'trips.txt'));
    const stopTimeRows = parseCSV(extractEntryText(zip, 'stop_times.txt'));

    console.log(
        `Parsed: ${calendarRows.length} services, ${calendarDateRows.length} exceptions, ` +
        `${routeRows.length} routes, ${stopRows.length} stops, ${tripRows.length} trips, ${stopTimeRows.length} stop_times`
    );

    // Build calendar
    const services = {};
    for (const row of calendarRows) {
        if (!row.service_id) continue;
        services[row.service_id] = {
            monday: Number(row.monday) || 0,
            tuesday: Number(row.tuesday) || 0,
            wednesday: Number(row.wednesday) || 0,
            thursday: Number(row.thursday) || 0,
            friday: Number(row.friday) || 0,
            saturday: Number(row.saturday) || 0,
            sunday: Number(row.sunday) || 0,
            startDate: row.start_date || '',
            endDate: row.end_date || '',
        };
    }

    const exceptions = [];
    for (const row of calendarDateRows) {
        if (!row.service_id || !row.date) continue;
        exceptions.push({
            serviceId: row.service_id,
            date: row.date,
            exceptionType: Number(row.exception_type) || 0,
        });
    }

    const feedInfo = feedInfoRows[0]
        ? {
            publisherName: feedInfoRows[0].feed_publisher_name || '',
            lang: feedInfoRows[0].feed_lang || '',
            startDate: feedInfoRows[0].feed_start_date || '',
            endDate: feedInfoRows[0].feed_end_date || '',
            version: feedInfoRows[0].feed_version || '',
        }
        : null;

    // Routes map
    const routesById = new Map();
    for (const row of routeRows) {
        if (!row.route_id) continue;
        routesById.set(row.route_id, {
            routeId: row.route_id,
            shortName: row.route_short_name || row.route_id,
            longName: row.route_long_name || '',
            routeType: Number(row.route_type),
        });
    }

    // Stops map (location_type === '0' only)
    const stopsById = new Map();
    for (const row of stopRows) {
        const locType = (row.location_type || '0').trim();
        if (locType !== '0') continue;
        const stopId = (row.stop_id || '').trim();
        if (!stopId) continue;

        const stationCode = resolveStationCodeForStop(row);
        if (!stationCode) continue;

        const platform = extractPlatformLabel(row, stationCode);
        stopsById.set(stopId, {
            stopId,
            stationCode,
            rawStopCode: (row.stop_code || '').trim().toUpperCase(),
            parentStation: (row.parent_station || '').trim().toUpperCase(),
            stopName: row.stop_name || '',
            platform,
        });
    }

    // Trips map
    const tripsById = new Map();
    for (const row of tripRows) {
        if (!row.trip_id) continue;
        tripsById.set(row.trip_id, {
            tripId: row.trip_id,
            routeId: row.route_id || '',
            serviceId: row.service_id || '',
            headsign: cleanHeadsign(row.trip_headsign),
            directionId: row.direction_id !== '' ? Number(row.direction_id) : null,
        });
    }

    // Group stop_times by trip_id
    const stopTimesByTrip = new Map();
    for (const row of stopTimeRows) {
        const tripId = row.trip_id;
        if (!tripId || !tripsById.has(tripId)) continue;
        let arr = stopTimesByTrip.get(tripId);
        if (!arr) {
            arr = [];
            stopTimesByTrip.set(tripId, arr);
        }
        arr.push(row);
    }

    // Aggregate per stationCode -> directionKey -> direction accumulator
    const stationsMap = new Map();

    for (const [tripId, rawStops] of stopTimesByTrip.entries()) {
        if (rawStops.length <= 1) continue;
        const trip = tripsById.get(tripId);
        if (!trip.serviceId || !services[trip.serviceId]) continue;

        // Sort by stop_sequence ascending
        rawStops.sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));

        // Drop the final stop (alighting-only terminus stop)
        rawStops.pop();

        let prevSecs = null;
        for (let i = 0; i < rawStops.length; i++) {
            const st = rawStops[i];
            const seq = Number(st.stop_sequence);
            const isFirst = seq === 1 || i === 0;
            const timeStr = isFirst
                ? (st.departure_time || st.arrival_time)
                : (st.arrival_time || st.departure_time);

            let secs = parseTimeToSeconds(timeStr);
            if (secs === null) continue;

            // Normalize post-midnight times: LTA wraps 00:xx-03:xx instead of 24:xx-27:xx
            if (prevSecs === null) {
                if (secs < 4 * 3600) {
                    secs += 86400;
                }
            } else {
                while (secs < prevSecs) {
                    secs += 86400;
                }
            }
            prevSecs = secs;

            const stopInfo = stopsById.get((st.stop_id || '').trim());
            if (!stopInfo) continue;

            const headsign = cleanHeadsign(st.stop_headsign) || trip.headsign;
            const isSharedHub = SHARED_PLATFORM_HUBS.has(stopInfo.stationCode);
            const directionKey = isSharedHub
                ? `${stopInfo.stopId}::${headsign}`
                : stopInfo.stopId;

            let dirMap = stationsMap.get(stopInfo.stationCode);
            if (!dirMap) {
                dirMap = new Map();
                stationsMap.set(stopInfo.stationCode, dirMap);
            }

            let acc = dirMap.get(directionKey);
            if (!acc) {
                acc = {
                    stopId: stopInfo.stopId,
                    platform: stopInfo.platform,
                    routeCounts: new Map(),
                    headsignCounts: new Map(),
                    directionIdCounts: new Map(),
                    services: new Map(),
                };
                dirMap.set(directionKey, acc);
            }

            if (trip.routeId) {
                acc.routeCounts.set(trip.routeId, (acc.routeCounts.get(trip.routeId) || 0) + 1);
            }
            if (headsign) {
                acc.headsignCounts.set(headsign, (acc.headsignCounts.get(headsign) || 0) + 1);
            }
            if (trip.directionId !== null && Number.isFinite(trip.directionId)) {
                acc.directionIdCounts.set(
                    trip.directionId,
                    (acc.directionIdCounts.get(trip.directionId) || 0) + 1
                );
            }

            let timeSet = acc.services.get(trip.serviceId);
            if (!timeSet) {
                timeSet = new Set();
                acc.services.set(trip.serviceId, timeSet);
            }
            timeSet.add(Math.round(secs));
        }
    }

    // Finalize station payloads
    const stationPayloads = {};
    for (const [stationCode, dirMap] of stationsMap.entries()) {
        const directions = [];
        for (const acc of dirMap.values()) {
            const routeId = pickDominantValue(acc.routeCounts);
            const headsign = pickDominantValue(acc.headsignCounts);
            const routeInfo = routesById.get(routeId);

            let dominantDirId = null;
            let bestDirCount = -1;
            for (const [dirId, count] of acc.directionIdCounts.entries()) {
                if (count > bestDirCount) {
                    bestDirCount = count;
                    dominantDirId = dirId;
                }
            }

            const servicesObj = {};
            const sortedServiceIds = Array.from(acc.services.keys()).sort();
            for (const sid of sortedServiceIds) {
                const sortedTimes = Array.from(acc.services.get(sid)).sort((a, b) => a - b);
                if (sortedTimes.length > 0) {
                    servicesObj[sid] = sortedTimes;
                }
            }

            if (Object.keys(servicesObj).length === 0) continue;

            directions.push({
                stopId: acc.stopId,
                platform: acc.platform,
                routeId,
                lineCode: routeInfo ? routeInfo.shortName : routeId,
                headsign,
                directionId: dominantDirId,
                services: servicesObj,
            });
        }

        // Stable sort by platform then stopId then headsign
        directions.sort((a, b) => {
            const pCmp = (a.platform || '').localeCompare(b.platform || '');
            if (pCmp !== 0) return pCmp;
            const sCmp = a.stopId.localeCompare(b.stopId);
            if (sCmp !== 0) return sCmp;
            return (a.headsign || '').localeCompare(b.headsign || '');
        });

        stationPayloads[stationCode] = {
            stationCode,
            directions,
        };
    }

    const calendarPayload = {
        feedInfo,
        services,
        exceptions,
    };

    return { calendarPayload, stationPayloads };
}

function writeOutput({ calendarPayload, stationPayloads }) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    if (fs.existsSync(SCHEDULES_DIR)) {
        fs.rmSync(SCHEDULES_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(SCHEDULES_DIR, { recursive: true });

    fs.writeFileSync(CALENDAR_FILE, JSON.stringify(calendarPayload), 'utf8');

    const codes = Object.keys(stationPayloads).sort();
    let totalBytes = Buffer.byteLength(JSON.stringify(calendarPayload), 'utf8');

    for (const code of codes) {
        const filePath = path.join(SCHEDULES_DIR, `${code}.json`);
        const content = JSON.stringify(stationPayloads[code]);
        fs.writeFileSync(filePath, content, 'utf8');
        totalBytes += Buffer.byteLength(content, 'utf8');
    }

    console.log(
        `Wrote gtfs-calendar.json and ${codes.length} station files ` +
        `(${(totalBytes / 1048576).toFixed(2)} MB total) to ${OUTPUT_DIR}`
    );
}

async function runGTFSMRTPipeline() {
    const zipBuffer = await fetchGTFSZipBuffer();
    const result = buildGTFSMRTData(zipBuffer);
    writeOutput(result);
    return result;
}

if (require.main === module) {
    runGTFSMRTPipeline().catch((err) => {
        console.error('GTFS MRT pipeline failed:', err.message);
        process.exit(1);
    });
}

module.exports = {
    runGTFSMRTPipeline,
    buildGTFSMRTData,
    normalizeStationCode,
    parseTimeToSeconds,
};
