'use strict';

const { runBusPipeline } = require('./Scripts/Bus/BusDataScraper/BusDataParser');
const { runMRTPipeline } = require('./Scripts/MRT/MRTDataParser');

async function main() {
    await runBusPipeline();
    await runMRTPipeline();
}

main().catch((err) => {
    console.error('[Data Pipeline] Fatal error:', err);
    process.exit(1);
});
