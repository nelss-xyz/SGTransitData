'use strict';

const { runBusPipeline } = require('./Scripts/Bus/BusDataScraper/BusDataParser');
const { runMRTPipeline } = require('./Scripts/MRT/MRTDataParser');

async function main() {
    // Run MRT pipeline first so its LTA static/HTML requests complete before
    // the high-volume bus KML scrape (~850 requests to www.lta.gov.sg).
    await runMRTPipeline();
    await runBusPipeline();
}

main().catch((err) => {
    console.error('[Data Pipeline] Fatal error:', err);
    process.exit(1);
});
