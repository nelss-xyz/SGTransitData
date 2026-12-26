const cheerio = require('cheerio');
const path = require('path');
const { REPO_ROOT, fetchWithRetry, atomicWriteJSON, sleep } = require('./httpUtils');

const BASE_URL = 'https://www.lta.gov.sg';
const INDEX_URL = `${BASE_URL}/map/mrt/index.xml`;
const OUTPUT_FILE = path.join(REPO_ROOT, 'Data/Raw/mrt/lta_mrt_data.json');
const DELAY_MS = 75;
const MAX_CONSECUTIVE_403 = 5;
const MAX_FAILURE_RATIO = 0.05;

function normalizeDayLabel(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let label = raw
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\bMon\s*-\s*Fri\b/gi, 'Mon - Fri');
    if (/^Sun(?:day)?$/i.test(label) || /^Sun\s*\/\s*PH$/i.test(label)) {
        label = 'Sun / PH';
    }
    return label;
}

function cleanTimeString(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let s = raw
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    // Strip redundant "Hrs" before optional parentheticals or at end of string
    s = s.replace(/\s*\bhrs?\.?(?=\s*(?:\(|$))/gi, '');
    // Close any unclosed parenthesis
    const openCount = (s.match(/\(/g) || []).length;
    const closeCount = (s.match(/\)/g) || []).length;
    if (openCount > closeCount) {
        s += ')'.repeat(openCount - closeCount);
    }
    return s.replace(/\s+/g, ' ').trim();
}

function isInsideNestedTab(el, tabRootEl) {
    let cur = el.parent;
    while (cur && cur !== tabRootEl) {
        const cls = (cur.attribs && cur.attribs.class) || '';
        if (/(?:^|\s)tab(?:\d+|-[\w-]+)?(?:\s|$)/i.test(cls)) {
            return true;
        }
        cur = cur.parent;
    }
    return false;
}

async function getMasterStationList() {
    console.log(`Fetching master station list from ${INDEX_URL}...`);
    try {
        const textData = await fetchWithRetry(INDEX_URL);
        const $ = cheerio.load(textData, { xmlMode: true });
        const stations = [];

        $('station').each((i, el) => {
            const node = $(el);
            const id = (node.attr('id') || '').trim();
            const name = (node.attr('name') || '').trim();
            const line = node.find('line').text().trim();
            const fileText = node.find('file').text().trim();

            if (!fileText) {
                console.warn(`[!] Skipping station with empty <file>: ${name || id || `index ${i}`}`);
                return;
            }

            let fileUrl;
            try {
                fileUrl = new URL(fileText, `${BASE_URL}/map/`).href;
            } catch (err) {
                console.warn(`[!] Skipping station with invalid <file> "${fileText}": ${name || id}`);
                return;
            }

            stations.push({ id, name, line, fileUrl });
            // Intentionally omitting <coordinates>
        });

        console.log(`Found ${stations.length} stations in index.`);
        return stations;
    } catch (error) {
        console.error('Failed to fetch index.xml:', error.message);
        throw error;
    }
}

async function getStationDetails(station) {
    const textData = await fetchWithRetry(station.fileUrl);
    // Repair unclosed table bodies before cheerio parses the DOM
    const sanitizedHtml = textData.replace(/<\/tbody>\s*(?!<\/table>)(?=<\/div\b|<div\b)/gi, '</tbody></table>');
    const $ = cheerio.load(sanitizedHtml);

    const details = {
        id: station.id,
        name: station.name,
        line: station.line,
        directions: [],
        exits: [],
    };

    // 1. Extract Train Timings & Directions
    const directions = [];
    $('.direction-picker label').each((i, el) => {
        directions.push($(el).text().trim());
    });

    const tabDivs = $('[class^="tab"], [class*=" tab"]').filter((i, el) => {
        const cls = $(el).attr('class') || '';
        return /(?:^|\s)tab\d+(?:\s|$)/i.test(cls);
    });
    if (tabDivs.length > directions.length) {
        const tabNames = [];
        tabDivs.each((i, el) => tabNames.push($(el).attr('class') || ''));
        console.warn(`\n[!] Warning: ${station.name} (${station.id}) has ${tabDivs.length} tab divs (${tabNames.join(', ')}) but only ${directions.length} direction label(s).`);
    }

    directions.forEach((dirName, index) => {
        const tabSelector = `.tab${index + 1}`;
        const $tab = $(tabSelector).first();

        if ($tab.length === 0) return;

        const dirData = {
            towards: dirName,
            firstTrain: [],
            lastTrain: [],
        };

        // Parse First Train table (excluding rows inside nested tab divs)
        $tab.find('.first-train tbody tr').each((i, el) => {
            if (isInsideNestedTab(el, $tab[0])) return;
            const day = normalizeDayLabel($(el).find('td').eq(0).text());
            const time = cleanTimeString($(el).find('td').eq(1).text());
            if (day && time) dirData.firstTrain.push({ day, time });
        });

        // Parse Last Train table (excluding rows inside nested tab divs)
        $tab.find('.last-train tbody tr').each((i, el) => {
            if (isInsideNestedTab(el, $tab[0])) return;
            const day = normalizeDayLabel($(el).find('td').eq(0).text());
            const time = cleanTimeString($(el).find('td').eq(1).text());
            if (day && time) dirData.lastTrain.push({ day, time });
        });

        details.directions.push(dirData);
    });

    // 2. Extract Exit Information
    $('h5').filter((i, el) => $(el).text().trim() === 'Exit Information')
        .next('table')
        .find('tbody tr')
        .each((i, el) => {
            const exitName = $(el).find('td').eq(0).text().trim();

            const landmarksHtml = $(el).find('td').eq(1).html() || '';
            const landmarks = landmarksHtml
                .replace(/<br\s*\/?>/gi, '\n')
                .split('\n')
                .map((str) => cheerio.load(`<span>${str}</span>`).text().trim())
                .filter((str) => str.length > 0 && str !== 'No place of interest');

            details.exits.push({ exit: exitName, landmarks });
        });

    return details;
}

async function retrieveLTAMRTData() {
    const stations = await getMasterStationList();
    if (stations.length === 0) {
        throw new Error('Master station list is empty; aborting to preserve existing cache.');
    }

    const allData = [];
    let failedCount = 0;
    let consecutive403 = 0;

    console.log(`Starting data extraction. A ${DELAY_MS}ms delay is applied between requests to respect the server.`);

    for (let i = 0; i < stations.length; i++) {
        const station = stations[i];
        process.stdout.write(`Scraping [${i + 1}/${stations.length}]: ${station.name} (${station.id})... `);

        try {
            const details = await getStationDetails(station);
            allData.push(details);
            consecutive403 = 0;
            console.log('Done.');
        } catch (error) {
            failedCount++;
            console.error(`\n[!] Error fetching details for ${station.name} (${station.id}): ${error.message}`);
            if (error && error.statusCode === 403) {
                consecutive403++;
                if (consecutive403 >= MAX_CONSECUTIVE_403) {
                    throw new Error(`Aborting LTA MRT scrape after ${consecutive403} consecutive HTTP 403 responses.`);
                }
            } else {
                consecutive403 = 0;
            }
        }

        // Rate limiting
        if (i < stations.length - 1) {
            await sleep(DELAY_MS);
        }
    }

    const failureRatio = failedCount / stations.length;
    if (allData.length === 0 || failureRatio > MAX_FAILURE_RATIO) {
        throw new Error(
            `Refusing to overwrite ${OUTPUT_FILE}: ${failedCount}/${stations.length} stations failed (${(failureRatio * 100).toFixed(1)}% > ${MAX_FAILURE_RATIO * 100}%), fetched ${allData.length}.`
        );
    }

    atomicWriteJSON(OUTPUT_FILE, allData);
    console.log(`\nExtraction complete! Saved ${allData.length} stations (${failedCount} failed) to ${OUTPUT_FILE}`);
}

module.exports = {
    retrieveLTAMRTData,
};

if (require.main === module) {
    retrieveLTAMRTData().catch((err) => {
        console.error('[LTA MRT] Fatal error:', err.message);
        process.exit(1);
    });
}
