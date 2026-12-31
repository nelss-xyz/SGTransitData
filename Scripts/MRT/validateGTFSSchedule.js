'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const OUTPUT_DIR = path.join(REPO_ROOT, 'Data', 'GTFS-MRT');
const CALENDAR_FILE = path.join(OUTPUT_DIR, 'gtfs-calendar.json');
const SCHEDULES_DIR = path.join(OUTPUT_DIR, 'gtfs-schedules');

const MAX_TOTAL_BYTES = 15 * 1024 * 1024;
const MIN_STATION_FILES = 150;

function assert(condition, message) {
    if (!condition) {
        throw new Error(`Validation failed: ${message}`);
    }
}

function validateGTFSSchedule() {
    assert(fs.existsSync(CALENDAR_FILE), `Missing ${CALENDAR_FILE}`);
    assert(fs.existsSync(SCHEDULES_DIR), `Missing ${SCHEDULES_DIR}`);

    const calendarRaw = fs.readFileSync(CALENDAR_FILE, 'utf8');
    const calendar = JSON.parse(calendarRaw);
    assert(
        calendar && typeof calendar.services === 'object' && Object.keys(calendar.services).length > 0,
        'gtfs-calendar.json must contain non-empty services'
    );
    assert(Array.isArray(calendar.exceptions), 'gtfs-calendar.json must contain exceptions array');

    const files = fs.readdirSync(SCHEDULES_DIR).filter((f) => f.endsWith('.json')).sort();
    assert(
        files.length >= MIN_STATION_FILES,
        `Expected >= ${MIN_STATION_FILES} station files, found ${files.length}`
    );

    let totalBytes = Buffer.byteLength(calendarRaw, 'utf8');
    let totalDirections = 0;

    for (const file of files) {
        const filePath = path.join(SCHEDULES_DIR, file);
        const raw = fs.readFileSync(filePath, 'utf8');
        totalBytes += Buffer.byteLength(raw, 'utf8');

        const data = JSON.parse(raw);
        const expectedCode = file.replace(/\.json$/, '');
        assert(data.stationCode === expectedCode, `${file}: stationCode mismatch (${data.stationCode})`);
        assert(Array.isArray(data.directions) && data.directions.length > 0, `${file}: empty directions`);

        for (const dir of data.directions) {
            totalDirections++;
            assert(typeof dir.stopId === 'string' && dir.stopId.length > 0, `${file}: missing stopId`);
            assert(dir.services && typeof dir.services === 'object', `${file}: missing services`);

            for (const [sid, times] of Object.entries(dir.services)) {
                assert(calendar.services[sid], `${file}: unknown service_id ${sid}`);
                assert(Array.isArray(times) && times.length > 0, `${file}: empty times for ${sid}`);
                for (let i = 0; i < times.length; i++) {
                    const t = times[i];
                    assert(Number.isInteger(t) && t >= 0, `${file}: invalid time ${t} in ${sid}`);
                    if (i > 0) {
                        assert(
                            t > times[i - 1],
                            `${file}: times not strictly ascending for ${dir.stopId}/${sid} at index ${i} (${times[i - 1]} >= ${t})`
                        );
                    }
                }
            }
        }
    }

    // Check EW4.json includes Changi Airport branch platform(s)
    const ew4Path = path.join(SCHEDULES_DIR, 'EW4.json');
    assert(fs.existsSync(ew4Path), 'Missing EW4.json');
    const ew4 = JSON.parse(fs.readFileSync(ew4Path, 'utf8'));
    const hasChangiBranch = ew4.directions.some(
        (d) =>
            (d.stopId && d.stopId.toUpperCase().startsWith('CG')) ||
            (d.headsign && /changi|expo/i.test(d.headsign))
    );
    assert(
        hasChangiBranch,
        `EW4.json missing Changi Airport branch direction. Found: ${ew4.directions
            .map((d) => `${d.stopId}(${d.headsign})`)
            .join(', ')}`
    );

    // Ensure CE1 / CE2 are normalized to CC34 / CC33
    assert(!fs.existsSync(path.join(SCHEDULES_DIR, 'CE1.json')), 'CE1.json should be normalized to CC34.json');
    assert(!fs.existsSync(path.join(SCHEDULES_DIR, 'CE2.json')), 'CE2.json should be normalized to CC33.json');

    // Check total size < 15 MB
    assert(
        totalBytes < MAX_TOTAL_BYTES,
        `Total output size ${(totalBytes / 1048576).toFixed(2)} MB exceeds 15 MB limit`
    );

    // Print spot checks
    const ew13Path = path.join(SCHEDULES_DIR, 'EW13.json');
    const ew13 = fs.existsSync(ew13Path) ? JSON.parse(fs.readFileSync(ew13Path, 'utf8')) : null;
    const cc4Path = path.join(SCHEDULES_DIR, 'CC4.json');
    const cc4 = fs.existsSync(cc4Path) ? JSON.parse(fs.readFileSync(cc4Path, 'utf8')) : null;

    console.log(`PASS: ${files.length} stations, ${totalDirections} directions, ${(totalBytes / 1048576).toFixed(2)} MB total`);
    console.log(`  EW4 directions: ${ew4.directions.map((d) => `${d.stopId}[plat=${d.platform}]->${d.headsign}`).join(' | ')}`);
    if (ew13) {
        console.log(`  EW13 directions: ${ew13.directions.map((d) => `${d.stopId}[plat=${d.platform}]->${d.headsign}`).join(' | ')}`);
    }
    if (cc4) {
        console.log(`  CC4 directions: ${cc4.directions.map((d) => `${d.stopId}[plat=${d.platform}]->${d.headsign}`).join(' | ')}`);
    }
    console.log(`  Services: ${Object.keys(calendar.services).join(', ')}`);
    console.log(`  Exceptions: ${calendar.exceptions.length}`);
}

if (require.main === module) {
    try {
        validateGTFSSchedule();
    } catch (err) {
        console.error(err.message);
        process.exit(1);
    }
}

module.exports = { validateGTFSSchedule };
