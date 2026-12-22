const cheerio = require('cheerio');
const path = require('path');
const { REPO_ROOT, fetchWithRetry, atomicWriteJSON } = require('./httpUtils');

const XML_URL = 'https://www.lta.gov.sg/map/mrt/index.xml';
const HTML_URL = 'https://www.lta.gov.sg/map/mrt/line_list.html';
const OUTPUT_FILE = path.join(REPO_ROOT, 'Data/Raw/mrt/mrt_lines_station_relation_data.json');

const FALLBACK_LINE_NAMES = {
    EWL: 'East West Line',
    NSL: 'North South Line',
    NEL: 'North East Line',
    CCL: 'Circle Line',
    DTL: 'Downtown Line',
    TEL: 'Thomson-East Coast Line',
    BPL: 'Bukit Panjang LRT',
    STL: 'Sengkang LRT',
    PTL: 'Punggol LRT',
    JRL: 'Jurong Region Line',
    CRL: 'Cross Island Line',
};

function getParentLines(stationCode) {
    const prefix = stationCode.replace(/[0-9]/g, ''); // Strip numbers to get letters
    const mapping = {
        'EW': ['EWL'], 'CG': ['EWL'],                  // East-West Line + Changi Branch
        'NS': ['NSL'],                                 // North-South Line
        'NE': ['NEL'],                                 // North East Line
        'CC': ['CCL'], 'CE': ['CCL'],                  // Circle Line + Marina Bay Branch
        'DT': ['DTL'],                                 // Downtown Line
        'TE': ['TEL'],                                 // Thomson-East Coast Line
        'BP': ['BPL'],                                 // Bukit Panjang LRT
        'ST': ['STL'], 'STC': ['STL'],                 // Sengkang Town Centre
        'SE': ['STL'],                                 // Sengkang East Loop
        'SW': ['STL'],                                 // Sengkang West Loop
        'PT': ['PTL'], 'PTC': ['PTL'],                 // Punggol Town Centre
        'PE': ['PTL'],                                 // Punggol East Loop
        'PW': ['PTL'],                                 // Punggol West Loop
        'JR': ['JRL'], 'JE': ['JRL'], 'JW': ['JRL'], 'JS': ['JRL'], // Jurong Region Line
        'CR': ['CRL'], 'CP': ['CRL'],                  // Cross Island Line
    };
    return mapping[prefix] || [];
}

function ensureLine(linesMap, lineCode) {
    if (!linesMap[lineCode]) {
        linesMap[lineCode] = {
            lineCode,
            lineName: FALLBACK_LINE_NAMES[lineCode] || lineCode,
            stations: [],
        };
    }
    return linesMap[lineCode];
}

async function formStationLineRelations() {
    try {
        console.log('Fetching live data from LTA servers...');

        let xmlContent = await fetchWithRetry(XML_URL);
        const htmlContent = await fetchWithRetry(HTML_URL);

        console.log('Data fetched successfully. Parsing...');

        // Strip commented future stations before XML parsing
        xmlContent = xmlContent.replace(/<!--[\s\S]*?-->/g, '');

        // 1. Extract the base lines from the HTML snippet using cheerio
        const linesMap = {};
        const $html = cheerio.load(htmlContent);
        $html('[data-id]').each((_, el) => {
            const lineCode = ($html(el).attr('data-id') || '').trim().toUpperCase();
            if (!/^[A-Z]{3}$/.test(lineCode)) return;

            const rawText = $html(el).text().replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
            const cleanedName = rawText.replace(new RegExp(`^${lineCode}\\b[\\s\\-–:]*`, 'i'), '').trim();
            const lineName = cleanedName || FALLBACK_LINE_NAMES[lineCode] || lineCode;

            linesMap[lineCode] = {
                lineCode,
                lineName,
                stations: [],
            };
        });

        // 2. Ensure STL and PTL are unified lines (overwrite whatever the HTML provided)
        linesMap['STL'] = { lineCode: 'STL', lineName: 'Sengkang LRT', stations: [] };
        linesMap['PTL'] = { lineCode: 'PTL', lineName: 'Punggol LRT', stations: [] };

        // 3. Extract stations from XML using cheerio in xmlMode
        const $xml = cheerio.load(xmlContent, { xmlMode: true });
        const seenCodesByLine = new Map();

        $xml('station').each((_, el) => {
            const $stn = $xml(el);
            const rawName = ($stn.attr('name') || '').trim();
            const rawCode = $stn.find('code').text().trim();
            if (!rawName || !rawCode) return;

            // Split interchange codes (e.g., "NS24-NE6-CC1" -> ["NS24", "NE6", "CC1"])
            const individualCodes = rawCode.split('-');

            for (const rawStnCode of individualCodes) {
                let code = rawStnCode.trim().toUpperCase();
                if (!code) continue;
                if (code === 'CE1') code = 'CC34';
                else if (code === 'CE2') code = 'CC33';

                const parentLines = getParentLines(code);
                for (const parentLine of parentLines) {
                    const line = ensureLine(linesMap, parentLine);
                    let seen = seenCodesByLine.get(parentLine);
                    if (!seen) {
                        seen = new Set();
                        seenCodesByLine.set(parentLine, seen);
                    }
                    if (!seen.has(code)) {
                        seen.add(code);
                        line.stations.push({
                            code,
                            name: rawName,
                        });
                    }
                }
            }
        });

        // 4. Validate and save atomically
        const finalJSON = Object.values(linesMap);
        const totalStations = finalJSON.reduce((sum, line) => sum + line.stations.length, 0);
        if (finalJSON.length === 0 || totalStations === 0) {
            throw new Error(`Refusing to overwrite ${OUTPUT_FILE}: parsed ${finalJSON.length} lines and ${totalStations} stations.`);
        }

        atomicWriteJSON(OUTPUT_FILE, finalJSON);
        console.log(`✅ Successfully extracted data (${finalJSON.length} lines, ${totalStations} station entries) and saved to ${OUTPUT_FILE}`);
    } catch (error) {
        console.error('❌ An error occurred:', error.message);
        throw error;
    }
}

module.exports = {
    formStationLineRelations,
};

if (require.main === module) {
    formStationLineRelations().catch((err) => {
        console.error('[LTA Relations] Fatal error:', err.message);
        process.exit(1);
    });
}
