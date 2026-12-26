const fs = require('fs');
const xlsx = require('xlsx');
const shapefile = require('shapefile');
const proj4 = require('proj4');
const AdmZip = require('adm-zip');
const path = require('path');
require('dotenv').config({ quiet: true });
const { REPO_ROOT, USER_AGENT, fetchWithRetry, atomicWriteJSON } = require('./httpUtils');

const RAW_DIR = path.join(REPO_ROOT, 'Data/Raw/LTA');
const RELATIONS_FILE = path.join(REPO_ROOT, 'Data/Raw/mrt/mrt_lines_station_relation_data.json');
const OUTPUT_FILE = path.join(REPO_ROOT, 'Data/Raw/mrt/lta_spatial_data.json');

const DATAMALL_GEO_BASE = 'https://datamall2.mytransport.sg/ltaodataservice/GeospatialWholeIsland';
const LTA_URLS = {
    boundaries: 'https://datamall.lta.gov.sg/content/dam/datamall/datasets/Geospatial/TrainStation_Sep2026.zip',
    exits: 'https://datamall.lta.gov.sg/content/dam/datamall/datasets/Geospatial/TrainStationExit.zip',
    codes: 'https://datamall.lta.gov.sg/content/dam/datamall/datasets/Geospatial/Train%20Station%20Codes%20and%20Chinese%20Names.zip',
};

const DOWNLOAD_HEADERS = {
    'User-Agent': USER_AGENT,
    'Accept': '*/*',
    'Referer': 'https://datamall.lta.gov.sg/content/datamall/en/static-data.html',
};

const MAX_DOWNLOAD_ATTEMPTS = 4;
const REQUEST_TIMEOUT_MS = 30000;

async function resolveGeospatialApiUrl(datasetId) {
    const accountKey = process.env.LTA_ACCOUNT_KEY;
    if (!accountKey) return null;

    const apiUrl = `${DATAMALL_GEO_BASE}?ID=${encodeURIComponent(datasetId)}`;
    const data = await fetchWithRetry(apiUrl, {
        headers: {
            AccountKey: accountKey,
            accept: 'application/json',
        },
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxRetries: MAX_DOWNLOAD_ATTEMPTS,
        responseType: 'json',
    });
    const link = data && Array.isArray(data.value) && data.value[0] && data.value[0].Link;
    if (!link) {
        throw new Error(`No download Link returned by GeospatialWholeIsland for ID=${datasetId}`);
    }
    return link;
}

async function downloadAndExtract(url, destFolder, { apiDatasetId = null } = {}) {
    let downloadUrl = url;
    let headers = DOWNLOAD_HEADERS;

    if (apiDatasetId && process.env.LTA_ACCOUNT_KEY) {
        try {
            const s3Link = await resolveGeospatialApiUrl(apiDatasetId);
            if (s3Link) {
                downloadUrl = s3Link;
                headers = { 'User-Agent': USER_AGENT };
            }
        } catch (err) {
            console.warn(`[LTA] GeospatialWholeIsland API lookup failed for ${apiDatasetId} (${err.message}); falling back to static URL.`);
        }
    }

    const buffer = await fetchWithRetry(downloadUrl, {
        headers,
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxRetries: MAX_DOWNLOAD_ATTEMPTS,
        responseType: 'buffer',
    });

    // Validate zip before touching the existing directory
    const zip = new AdmZip(buffer);
    const entries = zip.getEntries();
    if (!entries || entries.length === 0) {
        throw new Error(`Downloaded ZIP archive from ${downloadUrl} is empty.`);
    }

    const tmpFolder = `${destFolder}.tmp.${process.pid}`;
    const bakFolder = `${destFolder}.bak.${process.pid}`;

    fs.rmSync(tmpFolder, { recursive: true, force: true });
    fs.mkdirSync(tmpFolder, { recursive: true });
    zip.extractAllTo(tmpFolder, true);

    try {
        fs.rmSync(bakFolder, { recursive: true, force: true });
        if (fs.existsSync(destFolder)) {
            fs.renameSync(destFolder, bakFolder);
        }
        fs.renameSync(tmpFolder, destFolder);
        fs.rmSync(bakFolder, { recursive: true, force: true });
    } catch (err) {
        if (!fs.existsSync(destFolder) && fs.existsSync(bakFolder)) {
            try {
                fs.renameSync(bakFolder, destFolder);
            } catch {
                // ignore restore failure
            }
        }
        fs.rmSync(tmpFolder, { recursive: true, force: true });
        throw err;
    }
}

function findFileExt(dir, ext) {
    if (!fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir, { withFileTypes: true });
    for (const file of files) {
        const fullPath = path.join(dir, file.name);
        if (file.isDirectory()) {
            const found = findFileExt(fullPath, ext);
            if (found) return found;
        } else if (file.name.toLowerCase().endsWith(ext.toLowerCase())) {
            return fullPath;
        }
    }
    return null;
}

function cleanStationName(name) {
    if (!name) return '';
    return name.replace(/\s+(MRT|LRT)\s+STATION$/i, '')
               .replace(/\s+STATION$/i, '')
               .trim();
}

// SVY21 Projection Definition
proj4.defs('EPSG:3414', '+proj=tmerc +lat_0=1.366666666666667 +lon_0=103.8333333333333 +k=1 +x_0=28001.642 +y_0=38744.572 +ellps=WGS84 +units=m +no_defs');

function convertCoordinates(coords) {
    // Check if coords are already WGS84 lat/lon ([lon, lat])
    if (coords[0] >= 103 && coords[0] <= 105 && coords[1] >= 1 && coords[1] <= 2) {
        return [coords[1], coords[0]]; // Return [lat, lon]
    }
    // Convert from SVY21 [Easting, Northing] to WGS84 [lon, lat]
    const wgs = proj4('EPSG:3414', 'EPSG:4326', coords);
    return [wgs[1], wgs[0]]; // Return [lat, lon]
}

function normalizeExitCode(rawExitCode) {
    const label = String(rawExitCode ?? '').trim().replace(/^(?:LRT|MRT)\s+/i, '').trim();
    if (!label) return '';
    if (/^Exit\b/i.test(label)) {
        return label.replace(/^exit\b/i, 'Exit').replace(/\s+/g, ' ').trim();
    }
    return `Exit ${label}`;
}

async function parseLTASpatialData() {
    console.log('[LTA] Fetching Datasets...');
    fs.mkdirSync(RAW_DIR, { recursive: true });

    // Download sequentially to avoid tripping datamall.lta.gov.sg burst limits;
    // Boundaries and Exits prefer the authenticated DataMall Geospatial API (S3).
    await downloadAndExtract(LTA_URLS.boundaries, path.join(RAW_DIR, 'Boundaries'), { apiDatasetId: 'TrainStation' });
    await downloadAndExtract(LTA_URLS.exits, path.join(RAW_DIR, 'Exits'), { apiDatasetId: 'TrainStationExit' });
    await downloadAndExtract(LTA_URLS.codes, path.join(RAW_DIR, 'Codes'));

    const CODES_FILE = findFileExt(path.join(RAW_DIR, 'Codes'), '.xls') || findFileExt(path.join(RAW_DIR, 'Codes'), '.xlsx');
    const BOUNDARIES_FILE = findFileExt(path.join(RAW_DIR, 'Boundaries'), '.shp');
    const EXITS_FILE = findFileExt(path.join(RAW_DIR, 'Exits'), '.shp');

    if (!CODES_FILE || !BOUNDARIES_FILE || !EXITS_FILE) {
        throw new Error('Failed to locate one or more required dataset files after extraction.');
    }

    console.log(`[LTA] Parsing Excel Codes (${CODES_FILE})...`);
    const workbook = xlsx.readFile(CODES_FILE);
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const excelData = xlsx.utils.sheet_to_json(sheet);

    const stationsByName = {};

    for (const row of excelData) {
        const nameEn = String(row.mrt_station_english ?? '').trim();
        let code = String(row.stn_code ?? '').trim();
        if (!nameEn || !code) continue;

        if (!stationsByName[nameEn]) {
            stationsByName[nameEn] = {
                nameEn,
                nameZh: String(row.mrt_station_chinese ?? '').trim(),
                codes: [],
                lines: [],
                boundaries: [],
                exits: [],
            };
        }

        let lineEn = String(row.mrt_line_english ?? '').trim();
        let lineZh = String(row.mrt_line_chinese ?? '').trim();

        // Normalize Circle Line Extension branch codes to Circle Line CC codes
        if (code === 'CE1') {
            code = 'CC34';
            lineEn = 'Circle Line';
            lineZh = '环线';
        } else if (code === 'CE2') {
            code = 'CC33';
            lineEn = 'Circle Line';
            lineZh = '环线';
        }

        if (!stationsByName[nameEn].codes.includes(code)) {
            stationsByName[nameEn].codes.push(code);
        }
        if (!stationsByName[nameEn].lines.some((l) => l.code === code)) {
            stationsByName[nameEn].lines.push({ code, lineEn, lineZh });
        }
    }

    const codeToStationName = {};
    for (const [nameEn, stn] of Object.entries(stationsByName)) {
        for (const code of stn.codes) {
            codeToStationName[code.toUpperCase()] = nameEn;
        }
    }

    // Supplement with live LTA station/line relations so newly opened stations
    // missing from LTA's Excel file still match Boundaries and Exits shapefiles
    if (fs.existsSync(RELATIONS_FILE)) {
        try {
            const lineRelations = JSON.parse(fs.readFileSync(RELATIONS_FILE, 'utf8'));
            let seededCount = 0;
            for (const lineRel of (Array.isArray(lineRelations) ? lineRelations : [])) {
                const lineEn = String(lineRel.lineName ?? '').trim();
                for (const stn of (lineRel.stations || [])) {
                    const nameEn = String(stn.name ?? '').trim();
                    let code = String(stn.code ?? '').trim().toUpperCase();
                    if (!nameEn || !code) continue;
                    if (code === 'CE1') code = 'CC34';
                    else if (code === 'CE2') code = 'CC33';

                    let matchKey = codeToStationName[code]
                        || Object.keys(stationsByName).find((k) => k.toLowerCase() === nameEn.toLowerCase());

                    if (!matchKey) {
                        matchKey = nameEn;
                        stationsByName[matchKey] = {
                            nameEn,
                            nameZh: '',
                            codes: [],
                            lines: [],
                            boundaries: [],
                            exits: [],
                        };
                        seededCount++;
                    }

                    if (!stationsByName[matchKey].codes.includes(code)) {
                        stationsByName[matchKey].codes.push(code);
                    }
                    if (!stationsByName[matchKey].lines.some((l) => l.code === code)) {
                        stationsByName[matchKey].lines.push({ code, lineEn, lineZh: '' });
                    }
                    codeToStationName[code] = matchKey;
                }
            }
            if (seededCount > 0) {
                console.log(`[LTA] Seeded ${seededCount} additional station(s) from live LTA line relations.`);
            }
        } catch (err) {
            console.warn(`[LTA] Warning: failed to read ${RELATIONS_FILE} (${err.message}); using Excel codes only.`);
        }
    }

    console.log('[LTA] Parsing Boundaries Shapefile...');
    const boundariesGeo = await shapefile.read(BOUNDARIES_FILE);
    for (const feature of (boundariesGeo.features || [])) {
        const props = feature?.properties;
        const geomType = feature?.geometry?.type;
        const geomCoords = feature?.geometry?.coordinates;
        if (!props || !geomType || !Array.isArray(geomCoords)) continue;

        const nameRaw = String(props.STN_NAM_DE ?? props.STN_NAM ?? '').trim();
        if (!nameRaw) continue;

        const cleanName = cleanStationName(nameRaw);

        // Match by English station name (older Mar2026 schema: STN_NAM_DE)
        let matchKey = Object.keys(stationsByName).find((k) => k.toLowerCase() === cleanName.toLowerCase());

        // Fallback: match by station code(s) (newer Sep2026+ schema: STN_NAM like "EW5" or "EW14 / NS26")
        if (!matchKey) {
            for (const rawPart of nameRaw.split(/\s*[\/-]\s*/)) {
                let code = rawPart.trim().toUpperCase();
                if (code === 'CE1') code = 'CC34';
                else if (code === 'CE2') code = 'CC33';
                if (codeToStationName[code]) {
                    matchKey = codeToStationName[code];
                    break;
                }
            }
        }

        if (matchKey) {
            let polygons = [];
            if (geomType === 'Polygon') {
                polygons = [geomCoords];
            } else if (geomType === 'MultiPolygon') {
                polygons = geomCoords;
            }

            for (const poly of polygons) {
                if (!Array.isArray(poly) || !Array.isArray(poly[0]) || poly[0].length === 0) continue;
                // A polygon is an array of linear rings. The first is exterior.
                const extRing = poly[0].map(convertCoordinates);
                stationsByName[matchKey].boundaries.push(extRing);
            }
        }
    }

    console.log('[LTA] Parsing Exits Shapefile...');
    const exitsGeo = await shapefile.read(EXITS_FILE);
    for (const feature of (exitsGeo.features || [])) {
        const props = feature?.properties;
        if (!props || feature?.geometry?.type !== 'Point' || !Array.isArray(feature.geometry.coordinates)) continue;

        const nameRaw = String(props.stn_name ?? '').trim();
        const exitCode = normalizeExitCode(props.exit_code);
        if (!nameRaw || !exitCode) continue;

        const cleanName = cleanStationName(nameRaw);
        const matchKey = Object.keys(stationsByName).find((k) => k.toLowerCase() === cleanName.toLowerCase());

        if (matchKey) {
            const isLrt = /LRT/i.test(nameRaw);
            const existingExit = stationsByName[matchKey].exits.find(
                (e) => e.exitCode.toLowerCase() === exitCode.toLowerCase() && Boolean(e.isLrt) === isLrt
            );

            // Deduplicate within (exitCode, isLrt) so MRT Exit A and LRT Exit A are both kept
            if (!existingExit) {
                const coords = convertCoordinates(feature.geometry.coordinates);
                stationsByName[matchKey].exits.push({
                    exitCode,
                    coordinates: coords,
                    isLrt,
                });
            } else {
                stationsByName[matchKey].hasDuplicateExits = true;
            }
        }
    }

    const outputStations = Object.values(stationsByName);
    if (outputStations.length === 0) {
        throw new Error(`Refusing to overwrite ${OUTPUT_FILE}: parsed 0 stations.`);
    }

    // Compute a centroid for each station to use as its main latitude/longitude
    for (const stn of outputStations) {
        if (stn.boundaries.length > 0 && stn.boundaries[0].length > 0) {
            const ring = stn.boundaries[0];
            let limit = ring.length;
            // Skip duplicate closing vertex on closed GeoJSON rings
            if (limit > 1 && ring[0][0] === ring[limit - 1][0] && ring[0][1] === ring[limit - 1][1]) {
                limit -= 1;
            }
            let latSum = 0, lonSum = 0, count = 0;
            for (let i = 0; i < limit; i++) {
                latSum += ring[i][0];
                lonSum += ring[i][1];
                count++;
            }
            if (count > 0) {
                stn.latitude = latSum / count;
                stn.longitude = lonSum / count;
            }
        } else if (stn.exits.length > 0) {
            let latSum = 0, lonSum = 0;
            for (const exit of stn.exits) {
                latSum += exit.coordinates[0];
                lonSum += exit.coordinates[1];
            }
            stn.latitude = latSum / stn.exits.length;
            stn.longitude = lonSum / stn.exits.length;
        }
    }

    const outputData = {
        stations: outputStations,
        fetchedAt: new Date().toISOString(),
    };

    atomicWriteJSON(OUTPUT_FILE, outputData);
    console.log(`[LTA] Saved spatial data (${outputStations.length} stations) to ${OUTPUT_FILE}`);
}

if (require.main === module) {
    parseLTASpatialData().catch((err) => {
        console.error('[LTA] Fatal error:', err.message);
        process.exit(1);
    });
}

module.exports = { parseLTASpatialData };
