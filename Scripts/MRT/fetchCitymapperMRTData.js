const fs = require('fs');
const path = require('path');
const { REPO_ROOT, fetchWithRetry, atomicWriteJSON } = require('./httpUtils');

const CITYMAPPER_URL = 'https://citymapper.com/api/2/routeinfo?route_ids=SingaporeMRTCircleLine%2CSingaporeMRTDowntownLine%2CSingaporeMRTEastwestLine%2CSingaporeMRTNortheastLine%2CSingaporeMRTNorthsouthLine%2CCM_SingaporeMRT_tel%2CSingaporeLRTBukitPanjangLine%2CSingaporeLRTPunggolLineEastLoop%2CSingaporeLRTPunggolLineWestLoop%2CSingaporeLRTSengkangLineEastLoop%2CSingaporeLRTSengkangLineWestLoop&region_id=sg-singapore&weekend=1&status_format=rich';
const OUTPUT_FILE = path.join(REPO_ROOT, 'Data/Raw/mrt/citymapper_mrt_data.json');

async function fetchCitymapperMRTData() {
    console.log('[Citymapper] Fetching data from Citymapper...');
    try {
        const data = await fetchWithRetry(CITYMAPPER_URL, {
            timeoutMs: 20000,
            maxRetries: 3,
            responseType: 'json',
        });

        // Extract stops and structure them by name for easy lookup
        const stationCoords = {};
        if (data && data.stops && typeof data.stops === 'object') {
            for (const stop of Object.values(data.stops)) {
                if (stop && stop.name && Array.isArray(stop.coords) && stop.coords.length === 2) {
                    stationCoords[stop.name.toLowerCase()] = {
                        lat: stop.coords[0],
                        lon: stop.coords[1],
                    };
                }
            }
        }

        const count = Object.keys(stationCoords).length;
        if (count === 0) {
            throw new Error('Citymapper API returned 0 valid station coordinates.');
        }

        atomicWriteJSON(OUTPUT_FILE, stationCoords);
        console.log(`[Citymapper] Successfully fetched and cached coordinates for ${count} stations.`);
    } catch (error) {
        if (fs.existsSync(OUTPUT_FILE)) {
            console.warn(`[Citymapper] WARNING: Fetch failed (${error.message}). Preserving existing cache at ${OUTPUT_FILE}.`);
            return;
        }
        console.error('[Citymapper] Error fetching data and no existing cache available:', error.message);
        throw error;
    }
}

module.exports = {
    fetchCitymapperMRTData,
};

if (require.main === module) {
    fetchCitymapperMRTData().catch((err) => {
        console.error('[Citymapper] Fatal error:', err.message);
        process.exit(1);
    });
}
