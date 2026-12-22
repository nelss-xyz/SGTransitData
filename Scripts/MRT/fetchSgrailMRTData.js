const fs = require('fs');
const path = require('path');
const { REPO_ROOT, fetchWithRetry, atomicWriteJSON } = require('./httpUtils');

const SGRAILDATA_URL = 'https://raw.githubusercontent.com/cheeaun/sgraildata/master/data/raw/master-plan-2025-rail-station-layer-geojson.geojson';
const OUTPUT_FILE = path.join(REPO_ROOT, 'Data/Raw/mrt/sgraildata_mrt_data.json');

async function fetchSgrailMRTData() {
    console.log('[Sgraildata] Fetching Master Plan 2025 station boundaries...');
    try {
        const data = await fetchWithRetry(SGRAILDATA_URL, {
            timeoutMs: 20000,
            maxRetries: 3,
            responseType: 'json',
        });

        if (!data || !Array.isArray(data.features)) {
            throw new Error('Invalid GeoJSON payload: missing features array.');
        }

        const boundaries = {};

        for (const feature of data.features) {
            if (!feature?.properties?.NAME || !feature?.geometry?.type || !Array.isArray(feature.geometry.coordinates)) {
                continue;
            }

            const name = String(feature.properties.NAME).trim().toLowerCase();
            if (!name) continue;

            let polygons = [];
            if (feature.geometry.type === 'Polygon') {
                polygons = [feature.geometry.coordinates];
            } else if (feature.geometry.type === 'MultiPolygon') {
                polygons = feature.geometry.coordinates;
            }

            if (polygons.length > 0) {
                boundaries[name] ||= [];
                for (const poly of polygons) {
                    if (!Array.isArray(poly) || !Array.isArray(poly[0]) || poly[0].length === 0) continue;
                    // Extract exterior ring (first element) and flip to [lat, lon]
                    const extRing = poly[0].map((coord) => [coord[1], coord[0]]);
                    boundaries[name].push(extRing);
                }
            }
        }

        const count = Object.keys(boundaries).length;
        if (count === 0) {
            throw new Error('Sgraildata GeoJSON yielded 0 station boundaries.');
        }

        atomicWriteJSON(OUTPUT_FILE, boundaries);
        console.log(`[Sgraildata] Successfully cached boundaries for ${count} stations.`);
    } catch (error) {
        if (fs.existsSync(OUTPUT_FILE)) {
            console.warn(`[Sgraildata] WARNING: Fetch failed (${error.message}). Preserving existing cache at ${OUTPUT_FILE}.`);
            return;
        }
        console.error('[Sgraildata] Error fetching data and no existing cache available:', error.message);
        throw error;
    }
}

module.exports = {
    fetchSgrailMRTData,
};

if (require.main === module) {
    fetchSgrailMRTData().catch((err) => {
        console.error('[Sgraildata] Fatal error:', err.message);
        process.exit(1);
    });
}
