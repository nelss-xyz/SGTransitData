/**
 * fetchDatamallBusData.js
 * ======================
 * Fetches raw bus stop, service, and route data from the LTA DataMall API.
 * Saves results to:
 *   ./Data/Raw/bus/datamall_stops.json
 *   ./Data/Raw/bus/datamall_services.json
 *   ./Data/Raw/bus/datamall_routes.json
 *
 * Requires LTA_ACCOUNT_KEY in .env
 */

'use strict';

require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const { fetchTextWithRetry, atomicWriteJSON, sleep } = require('./httpUtils');

const DATAMALL_BASE = 'https://datamall2.mytransport.sg/ltaodataservice';
const PAGE_SIZE = 500;
const MAX_PAGES = 200;
const PAGE_DELAY_MS = 75;
const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 4;

const RAW_DIR = path.resolve(__dirname, '../../../Data/Raw/bus');
const STOPS_OUT = path.join(RAW_DIR, 'datamall_stops.json');
const SERVICES_OUT = path.join(RAW_DIR, 'datamall_services.json');
const ROUTES_OUT = path.join(RAW_DIR, 'datamall_routes.json');

// ─── HTTP helper ─────────────────────────────────────────────────────────────

async function fetchJSON(url, headers = {}) {
    const raw = await fetchTextWithRetry(url, {
        maxRetries: MAX_RETRIES,
        timeoutMs: REQUEST_TIMEOUT_MS,
        headers,
        retry403: false,
        logPrefix: '[DataMall]',
    });

    let data;
    try {
        data = JSON.parse(raw);
    } catch (err) {
        throw new Error(`Invalid JSON response for ${url}: ${err.message}`);
    }

    if (data && (data.fault || data['odata.error'])) {
        const msg = JSON.stringify(data.fault || data['odata.error']);
        throw new Error(`DataMall API fault for ${url}: ${msg}`);
    }

    if (!data || !Array.isArray(data.value)) {
        throw new Error(`Unexpected DataMall payload (missing array "value") for ${url}`);
    }

    return data;
}

// ─── Paginated DataMall fetch ─────────────────────────────────────────────────

async function fetchAll(endpoint) {
    const accountKey = (process.env.LTA_ACCOUNT_KEY || '').trim();
    if (!accountKey) {
        throw new Error('LTA_ACCOUNT_KEY is not set in your environment / .env file.');
    }

    const headers = { AccountKey: accountKey, accept: 'application/json' };
    const results = [];
    let skip = 0;

    for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
        const url = `${DATAMALL_BASE}/${endpoint}?$skip=${skip}`;
        const data = await fetchJSON(url, headers);
        const page = data.value;
        results.push(...page);
        process.stdout.write(`\r  ${endpoint}: fetched ${results.length} records...`);
        if (page.length < PAGE_SIZE) {
            console.log(); // newline
            return results;
        }
        skip += PAGE_SIZE;
        await sleep(PAGE_DELAY_MS);
    }

    console.log();
    throw new Error(`DataMall pagination exceeded safety limit (${MAX_PAGES} pages) for ${endpoint}`);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function fetchDatamallBusData() {
    console.log('[DataMall] Fetching bus data from LTA DataMall API...');

    if (!fs.existsSync(RAW_DIR)) {
        fs.mkdirSync(RAW_DIR, { recursive: true });
    }

    // Fetch all three endpoints in sequence (DataMall rate limits apply)
    const stops = await fetchAll('BusStops');
    if (stops.length === 0) throw new Error('DataMall returned 0 BusStops; refusing to overwrite cache.');
    atomicWriteJSON(STOPS_OUT, stops);
    console.log(`  ✓ Saved ${stops.length} stops → ${STOPS_OUT}`);

    const services = await fetchAll('BusServices');
    if (services.length === 0) throw new Error('DataMall returned 0 BusServices; refusing to overwrite cache.');
    atomicWriteJSON(SERVICES_OUT, services);
    console.log(`  ✓ Saved ${services.length} service records → ${SERVICES_OUT}`);

    const routes = await fetchAll('BusRoutes');
    if (routes.length === 0) throw new Error('DataMall returned 0 BusRoutes; refusing to overwrite cache.');
    atomicWriteJSON(ROUTES_OUT, routes);
    console.log(`  ✓ Saved ${routes.length} route-stop records → ${ROUTES_OUT}`);

    console.log('[DataMall] Done.\n');
}

if (require.main === module) {
    fetchDatamallBusData().catch((err) => {
        console.error('[DataMall] Fatal error:', err);
        process.exit(1);
    });
}

module.exports = { fetchDatamallBusData };
