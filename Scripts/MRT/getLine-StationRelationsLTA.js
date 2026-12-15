const fs = require('fs');
const path = require('path');

const XML_URL = 'https://www.lta.gov.sg/map/mrt/index.xml';
const HTML_URL = 'https://www.lta.gov.sg/map/mrt/line_list.html';
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_RETRIES = 3;
const REQUEST_TIMEOUT_MS = 20000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchTextWithRetry(url) {
    let lastError;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            const response = await fetch(url, {
                headers: { 'User-Agent': USER_AGENT },
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (!response.ok) {
                const err = new Error(`HTTP ${response.status} for ${url}`);
                err.statusCode = response.status;
                throw err;
            }
            return await response.text();
        } catch (err) {
            lastError = err;
            const status = err && err.statusCode;
            const retryable = !status || status === 403 || status === 429 || status >= 500;
            if (retryable && attempt < MAX_RETRIES) {
                const delayMs = status === 403 || status === 429 ? 10000 * attempt : 2000 * attempt;
                await sleep(delayMs);
                continue;
            }
            throw err;
        }
    }
    throw lastError;
}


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
        'ST': ['STL'],                                 // Sengkang Town Centre
        'SE': ['STL'],                                 // Sengkang East Loop
        'SW': ['STL'],                                 // Sengkang West Loop
        'PT': ['PTL'],                                 // Punggol Town Centre
        'PE': ['PTL'],                                 // Punggol East Loop
        'PW': ['PTL']                                  // Punggol West Loop
    };
    return mapping[prefix] || [];
}

async function formStationLineRelations() {
    try {
        console.log('Fetching live data from LTA servers...');

        let xmlContent = await fetchTextWithRetry(XML_URL);
        const htmlContent = await fetchTextWithRetry(HTML_URL);

        console.log('Data fetched successfully. Parsing...');

        // EDGE CASE: Strip out commented future stations in the XML
        xmlContent = xmlContent.replace(/<!--[\s\S]*?-->/g, '');

        // 1. Extract the base Lines from the HTML snippet
        const linesMap = {};
        const lineRegex = /data-id="([A-Z]{3})"[^>]*>[\s\S]*?&nbsp;([^<\n\r]+)/g;
        let match;

        while ((match = lineRegex.exec(htmlContent)) !== null) {
            const lineCode = match[1];
            const lineName = match[2].trim();
            linesMap[lineCode] = {
                lineCode: lineCode,
                lineName: lineName,
                stations: []
            };
        }

        // 2. Ensure STL and PTL are unified lines (overwrite whatever the HTML provided)
        linesMap['STL'] = { lineCode: 'STL', lineName: 'Sengkang LRT', stations: [] };
        linesMap['PTL'] = { lineCode: 'PTL', lineName: 'Punggol LRT', stations: [] };

        // 3. Extract Stations from XML
        const stationRegex = /<station id="([^"]+)" name="([^"]+)">\s*<code>([^<]+)<\/code>\s*<coordinates>([^<]*)<\/coordinates>/g;

        while ((match = stationRegex.exec(xmlContent)) !== null) {
            const rawName = match[2];
            const rawCode = match[3];
            const rawCoords = match[4].trim();

            // Split Interchange codes (e.g., "NS24-NE6-CC1" -> ["NS24", "NE6", "CC1"])
            const individualCodes = rawCode.split('-');

            individualCodes.forEach(rawStnCode => {
                let code = rawStnCode.trim();
                if (code === 'CE1') code = 'CC34';
                else if (code === 'CE2') code = 'CC33';

                const parentLines = getParentLines(code);

                // Push the station to all assigned parent lines
                parentLines.forEach(parentLine => {
                    if (linesMap[parentLine]) {
                        linesMap[parentLine].stations.push({
                            code: code,
                            name: rawName,
                        });
                    }
                });
            });
        }

        // 4. Convert mapping to final JSON array and save
        const finalJSON = Object.values(linesMap);
        const outputPath = './Data/Raw/mrt/mrt_lines_station_relation_data.json';
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        fs.writeFileSync(outputPath, JSON.stringify(finalJSON, null, 2));

        console.log('✅ Successfully extracted data and saved to mrt_lines_station_relation_data.json');

    } catch (error) {
        console.error('❌ An error occurred:', error.message);
        throw error;
    }
}

module.exports = {
    formStationLineRelations
}