const cheerio = require('cheerio');
const fs = require('fs/promises');
const path = require('path');
const { REPO_ROOT, USER_AGENT, fetchWithRetry, atomicWriteJSON, sleep } = require('./httpUtils');

const SMRT_API_URL = 'https://connect.smrt.wwprojects.com/smrt/api/station_info/?name=';
const SBST_DROPDOWN_URL = 'https://www.sbstransit.com.sg/Ajax/StationDropdown';
const SBST_INFO_URL = 'https://www.sbstransit.com.sg/Service/TrainInformation';
const SBST_TIMING_URL = 'https://www.sbstransit.com.sg/first-train-last-train';

const LTA_SPATIAL_DATA_PATH = path.join(REPO_ROOT, 'Data/Raw/mrt/lta_spatial_data.json');
const LINE_RELATIONS_PATH = path.join(REPO_ROOT, 'Data/Raw/mrt/mrt_lines_station_relation_data.json');
const OUTPUT_FILE = path.join(REPO_ROOT, 'Data/Raw/mrt/operator_mrt_data.json');
const DELAY_MS = 200;
const REQUEST_TIMEOUT_MS = 20000;

function normalizeTimeToHHMM(raw) {
    if (raw == null) return null;
    const s = String(raw)
        .replace(/\*+$/g, '')
        .replace(/\s*hrs?\.?$/i, '')
        .trim();
    if (!s || /^[-–—]+$/.test(s) || /^n\/?a$/i.test(s)) return null;

    // 12-hour format: e.g. "5:31 am", "12:04 am", "11:45pm", "5.31 AM"
    let m = s.match(/^(\d{1,2})[:.](\d{2})\s*(am|pm)$/i);
    if (m) {
        let hour = parseInt(m[1], 10);
        const min = m[2];
        const mer = m[3].toLowerCase();
        if (mer === 'am') {
            if (hour === 12) hour = 0;
        } else if (hour !== 12) {
            hour += 12;
        }
        if (hour >= 0 && hour <= 23 && parseInt(min, 10) <= 59) {
            return `${String(hour).padStart(2, '0')}${min}`;
        }
        return null;
    }

    // 24-hour format with separator: e.g. "05:31", "5:31", "23.59"
    m = s.match(/^(\d{1,2})[:.](\d{2})$/);
    if (m) {
        const hour = parseInt(m[1], 10);
        const min = m[2];
        if (hour >= 0 && hour <= 23 && parseInt(min, 10) <= 59) {
            return `${String(hour).padStart(2, '0')}${min}`;
        }
        return null;
    }

    // Compact 3-4 digit format: e.g. "0531", "531", "0004"
    m = s.match(/^(\d{3,4})$/);
    if (m) {
        const padded = m[1].padStart(4, '0');
        const hour = parseInt(padded.slice(0, 2), 10);
        const min = parseInt(padded.slice(2, 4), 10);
        if (hour >= 0 && hour <= 23 && min <= 59) {
            return padded;
        }
        return null;
    }

    return null;
}

function cleanDestinationName(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let s = raw.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    s = s.replace(/^(?:(?:first\/last|first|last)\s+train(?:\s+service)?(?:\s+terminating\s+at|\s+towards|\s+to)?|towards|to)\s+/i, '');
    s = s.replace(/^(?:[A-Z]{2,3}\d+\s+)+/, '');
    s = s.replace(/\s+via\s+.*$/i, '');
    s = s.replace(/\bharbour\s+front\b/gi, 'HarbourFront');
    return s.trim();
}

function expandDayLabel(rawLabel) {
    const s = String(rawLabel ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!s) return [];

    if (/(mon|monday)s?\s*(to|-|–|—)\s*(sun|sunday)s?/.test(s) || /\bdaily\b|\beveryday\b/.test(s)) {
        return ['Mon - Fri', 'Sat', 'Sun / PH'];
    }
    if (/(mon|monday)s?\s*(to|-|–|—)\s*(sat|saturday)s?/.test(s)) {
        return ['Mon - Fri', 'Sat'];
    }
    if (/(mon|monday)s?\s*(to|-|–|—)\s*(fri|friday)s?/.test(s) || /\bweekday/.test(s)) {
        return ['Mon - Fri'];
    }
    if (/\bweekends?\b/.test(s)) {
        return ['Sat', 'Sun / PH'];
    }

    const hasSat = /\bsat(urday)?s?\b/.test(s);
    const hasSunPh = /\bsun(day)?s?\b|\bph\b|public\s*holiday/.test(s);
    if (hasSat && hasSunPh) return ['Sat', 'Sun / PH'];
    if (hasSat) return ['Sat'];
    if (hasSunPh) return ['Sun / PH'];

    return [String(rawLabel).trim()];
}

function pushTiming(arr, dayLabel, rawTime) {
    const time = normalizeTimeToHHMM(rawTime);
    if (!time) return;
    const days = expandDayLabel(dayLabel);
    for (const day of days) {
        if (!arr.some((entry) => entry.day === day)) {
            arr.push({ day, time });
        }
    }
}

function getMatchingSbstLines(codes) {
    const matched = [];
    if (codes.some((c) => c.startsWith('NE'))) matched.push('NEL');
    if (codes.some((c) => c.startsWith('DT'))) matched.push('DTL');
    if (codes.some((c) => /^(ST|SE|SW)/.test(c))) matched.push('SKG LRT');
    if (codes.some((c) => /^(PT|PE|PW)/.test(c))) matched.push('PGL LRT');
    return matched;
}

function lookupSbstCode(line, stationName, sbstDropdownByLine, sbstDropdownOptions) {
    const target = stationName.trim().toLowerCase();
    const lineOptions = sbstDropdownByLine[line] || [];
    const exactLineMatch = lineOptions.find((op) => op.name.trim().toLowerCase() === target);
    if (exactLineMatch) return exactLineMatch.code;

    const fallbackMatch = sbstDropdownOptions.find((op) => op.name.trim().toLowerCase() === target);
    return fallbackMatch ? fallbackMatch.code : '';
}

function normalizeSbstExitLabel(rawHeading) {
    const cleaned = String(rawHeading ?? '')
        .replace(/\s+/g, ' ')
        .replace(/[:\-–—]+\s*$/, '')
        .trim();
    if (!cleaned) return '';
    if (/^Exit\b/i.test(cleaned)) {
        return cleaned.replace(/^exit\b/i, 'Exit');
    }
    return `Exit ${cleaned}`;
}

/**
 * Traverses a Cheerio container DOM (`.contents()`) to extract bold-headed sections
 * and their line-separated items. Properly decodes HTML entities and handles unclosed
 * `<b>`/`<strong>` tags (which cause parse5 to nest `<br>` and body text inside the tag).
 */
function parseSbstSections($, $container) {
    const sections = [];
    let currentSection = null;
    let currentLine = '';

    const flushLine = () => {
        if (currentSection) {
            const cleaned = currentLine.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
            if (cleaned) {
                currentSection.lines.push(cleaned);
            }
        }
        currentLine = '';
    };

    const startSection = (heading) => {
        flushLine();
        const cleanedHeading = String(heading ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
        if (cleanedHeading) {
            currentSection = { heading: cleanedHeading, lines: [] };
            sections.push(currentSection);
        } else {
            currentSection = null;
        }
    };

    const walk = (nodes) => {
        nodes.each((_, node) => {
            if (node.type === 'text') {
                currentLine += node.data || '';
                return;
            }
            if (node.type !== 'tag') return;

            const tagName = (node.tagName || node.name || '').toLowerCase();
            if (tagName === 'br') {
                flushLine();
                return;
            }

            if (tagName === 'b' || tagName === 'strong') {
                const $el = $(node);
                const children = $el.contents();
                const hasBr = $el.find('br').length > 0;
                const hasNestedHeading = $el.find('b, strong').length > 0;

                if (hasBr || hasNestedHeading) {
                    // Unclosed bold tag swallowed subsequent <br>/body text or next heading
                    let headingText = '';
                    let bodyStarted = false;
                    const bodyNodes = [];

                    children.each((__, child) => {
                        if (!bodyStarted) {
                            if (child.type === 'text') {
                                headingText += child.data || '';
                                return;
                            }
                            const childTag = (child.tagName || child.name || '').toLowerCase();
                            if (childTag === 'br') {
                                startSection(headingText);
                                bodyStarted = true;
                                return;
                            }
                            if (childTag === 'b' || childTag === 'strong') {
                                startSection(headingText);
                                bodyStarted = true;
                                bodyNodes.push(child);
                                return;
                            }
                            headingText += $(child).text();
                        } else {
                            bodyNodes.push(child);
                        }
                    });

                    if (!bodyStarted) {
                        startSection(headingText);
                    } else if (bodyNodes.length > 0) {
                        walk($(bodyNodes));
                    }
                } else {
                    startSection($el.text());
                }
                return;
            }

            const isBlock = tagName === 'div' || tagName === 'p' || tagName === 'li';
            if (isBlock) flushLine();
            walk($(node).contents());
            if (isBlock) flushLine();
        });
    };

    walk($container.contents());
    flushLine();
    return sections;
}

function expandRowCells($, $row) {
    const cells = [];
    $row.find('th, td').each((_, cell) => {
        const $cell = $(cell);
        const text = $cell.text().replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
        const span = Math.max(1, parseInt($cell.attr('colspan') || '1', 10) || 1);
        for (let s = 0; s < span; s++) {
            cells.push(text);
        }
    });
    return cells;
}

function parseSbstTimingTables($time) {
    const byCode = new Map();
    const byName = new Map();

    const addEntry = (map, key, dirData) => {
        if (!key) return;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(dirData);
    };

    $time('table').each((_, tableEl) => {
        const $table = $time(tableEl);
        const rows = $table.find('tr').toArray();
        if (rows.length < 3) return;

        const row0 = expandRowCells($time, $time(rows[0]));
        const row1 = expandRowCells($time, $time(rows[1]));
        if (row0.length < 2) return;

        const rawTitle = (row0[0] || '').trim();
        const firstHeaderRowCells = $time(rows[0]).find('th, td').toArray();
        const titleHasRowspan = (parseInt($time(firstHeaderRowCells[0]).attr('rowspan') || '1', 10) || 1) >= 2;

        const colTypes = [];
        for (let c = 1; c < row0.length; c++) {
            const headerText = (row0[c] || '').toLowerCase();
            if (/first\s*train/.test(headerText)) colTypes.push('first');
            else if (/last\s*train/.test(headerText)) colTypes.push('last');
            else colTypes.push(null);
        }

        const isSengkangLrt = /sengkang\s+town\s+centre/i.test(rawTitle);
        const isPunggolLrt = /punggol\s+town\s+centre/i.test(rawTitle);
        const isTowards = /^towards\s+/i.test(rawTitle);
        if (!isTowards && !isSengkangLrt && !isPunggolLrt) return;

        const cleanTitle = cleanDestinationName(rawTitle);

        for (let r = 2; r < rows.length; r++) {
            const cells = expandRowCells($time, $time(rows[r]));
            if (cells.length < 2) continue;
            const labelCell = (cells[0] || '').trim();
            if (!labelCell) continue;

            const firstTrain = [];
            const lastTrain = [];

            for (let i = 0; i < colTypes.length; i++) {
                const dataColIdx = i + 1;
                const dayHeaderIdx = titleHasRowspan ? i : dataColIdx;
                const dayHeader = row1[dayHeaderIdx] || '';
                const cellVal = cells[dataColIdx] || '';
                if (!dayHeader || !cellVal) continue;
                if (colTypes[i] === 'first') pushTiming(firstTrain, dayHeader, cellVal);
                else if (colTypes[i] === 'last') pushTiming(lastTrain, dayHeader, cellVal);
            }

            if (firstTrain.length === 0 && lastTrain.length === 0) continue;

            if (isSengkangLrt || isPunggolLrt) {
                const code = isSengkangLrt ? 'STC' : 'PTC';
                const townName = isSengkangLrt ? 'Sengkang' : 'Punggol';
                const dirData = {
                    towards: `${townName} ${labelCell}`.trim(),
                    firstTrain,
                    lastTrain,
                };
                addEntry(byCode, code, dirData);
                addEntry(byName, townName.toLowerCase(), dirData);
            } else {
                const match = labelCell.match(/^([A-Z]{2,3}\d+)\s+(.+)$/);
                const stationCode = match ? match[1].toUpperCase() : '';
                const stationName = (match ? match[2] : labelCell).trim().toLowerCase();
                const dirData = {
                    towards: cleanTitle,
                    firstTrain,
                    lastTrain,
                };
                if (stationCode) addEntry(byCode, stationCode, dirData);
                if (stationName) addEntry(byName, stationName, dirData);
            }
        }
    });

    return { byCode, byName };
}

async function fetchOperatorMRTData() {
    console.log('Loading spatial data to identify stations...');
    const spatialDataRaw = await fs.readFile(LTA_SPATIAL_DATA_PATH, 'utf8');
    const spatialData = JSON.parse(spatialDataRaw);

    // Build unified station list from spatial data + live LTA line relations so
    // newly opened stations are always queried from SMRT/SBST even if absent from LTA Excel.
    const stationsByName = new Map();
    const codeToName = new Map();
    for (const station of (spatialData.stations || [])) {
        const key = String(station.nameEn || '').trim().toLowerCase();
        if (!key) continue;
        const cloned = {
            nameEn: station.nameEn,
            codes: [...new Set((station.codes || []).map((c) => String(c).trim().toUpperCase()).filter(Boolean))],
        };
        stationsByName.set(key, cloned);
        for (const c of cloned.codes) codeToName.set(c, key);
    }

    try {
        const relRaw = await fs.readFile(LINE_RELATIONS_PATH, 'utf8');
        const lineRelations = JSON.parse(relRaw);
        for (const lineRel of (Array.isArray(lineRelations) ? lineRelations : [])) {
            for (const stn of (lineRel.stations || [])) {
                const nameEn = String(stn.name || '').trim();
                const code = String(stn.code || '').trim().toUpperCase();
                if (!nameEn || !code) continue;
                const key = codeToName.get(code) || nameEn.toLowerCase();
                let entry = stationsByName.get(key);
                if (!entry) {
                    entry = { nameEn, codes: [] };
                    stationsByName.set(key, entry);
                }
                if (!entry.codes.includes(code)) entry.codes.push(code);
                codeToName.set(code, key);
            }
        }
    } catch {
        // Line relations file is optional when running standalone
    }

    const smrtStations = [];
    const sbstStations = [];

    const smrtPrefixes = ['NS', 'EW', 'CG', 'CC', 'CE', 'TE', 'BP'];
    const sbstPrefixes = ['NE', 'DT', 'ST', 'SE', 'SW', 'PT', 'PE', 'PW'];

    for (const station of stationsByName.values()) {
        let isSmrt = false;
        let isSbst = false;
        for (const code of station.codes) {
            const prefix = code.replace(/[0-9]/g, '');
            if (smrtPrefixes.includes(prefix)) isSmrt = true;
            if (sbstPrefixes.includes(prefix)) isSbst = true;
        }
        if (isSmrt) smrtStations.push(station);
        if (isSbst) sbstStations.push(station);
    }

    const allData = [];
    let smrtSuccessCount = 0;
    let sbstSuccessCount = 0;

    // 1. SMRT
    console.log(`\n--- Fetching SMRT data (${smrtStations.length} stations) ---`);
    for (let i = 0; i < smrtStations.length; i++) {
        const station = smrtStations[i];
        process.stdout.write(`SMRT [${i + 1}/${smrtStations.length}]: ${station.nameEn}... `);
        try {
            const data = await fetchWithRetry(`${SMRT_API_URL}${encodeURIComponent(station.nameEn)}`, {
                headers: {
                    'Origin': 'https://journey.smrt.com.sg',
                    'Referer': 'https://journey.smrt.com.sg/',
                    'Accept': 'application/json',
                    'User-Agent': USER_AGENT,
                },
                timeoutMs: REQUEST_TIMEOUT_MS,
                maxRetries: 3,
                responseType: 'json',
            });

            if (data && Array.isArray(data.results) && data.results.length > 0) {
                const sData = data.results[0];

                // Normalise train timings to LTA-compatible schema
                const trainFirstLastData = [];
                const addSmrtTimings = (targetArr, rawVal) => {
                    if (!rawVal) return;
                    if (typeof rawVal === 'string') {
                        pushTiming(targetArr, 'Daily', rawVal);
                    } else if (typeof rawVal === 'object') {
                        if (rawVal.weekday) pushTiming(targetArr, 'Mon - Fri', rawVal.weekday);
                        if (rawVal.sat) pushTiming(targetArr, 'Sat', rawVal.sat);
                        if (rawVal.sun_public_holiday) pushTiming(targetArr, 'Sun / PH', rawVal.sun_public_holiday);
                    }
                };
                if (Array.isArray(sData.train_times)) {
                    for (const tt of sData.train_times) {
                        const rawDesc = typeof tt.description === 'string'
                            ? tt.description.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()
                            : '';
                        if (/^P\d+\s*\(Platform\s+\d+\)$/i.test(rawDesc)) continue;
                        const towards = cleanDestinationName(rawDesc);
                        if (!towards) continue;

                        const dirData = {
                            towards,
                            firstTrain: [],
                            lastTrain: [],
                        };
                        addSmrtTimings(dirData.firstTrain, tt.first_trains);
                        addSmrtTimings(dirData.lastTrain, tt.last_trains);

                        if (dirData.firstTrain.length > 0 || dirData.lastTrain.length > 0) {
                            trainFirstLastData.push(dirData);
                        }
                    }
                }

                // Normalise amenities
                const amenities = [];
                if (sData.amenities) {
                    for (const [key, val] of Object.entries(sData.amenities)) {
                        if (key === 'atm') {
                            if (Array.isArray(val)) {
                                val.forEach((atm) => amenities.push({ name: `ATM: ${atm.name}`, type: 'amenity' }));
                            }
                        } else {
                            amenities.push({ name: `${key}: ${val}`, type: 'amenity' });
                        }
                    }
                }
                if (Array.isArray(sData.shop)) {
                    sData.shop.forEach((sh) => amenities.push({ name: sh.shop, unit: sh.unit, type: 'shop' }));
                }

                const hasMrt = station.codes.some((c) => !c.startsWith('BP'));
                const hasBpl = station.codes.some((c) => c.startsWith('BP'));
                const exits = Array.isArray(sData.exit)
                    ? sData.exit.map((e) => {
                        const exitObj = {
                            exit: e.station_exit,
                            landmarks: e.description
                                ? e.description.split(',').map((l) => l.trim().replace(/^\d+\.\s*/, '')).filter((l) => l)
                                : [],
                        };
                        if (hasBpl && !hasMrt) {
                            exitObj.isLrt = true;
                        } else if (hasMrt && !hasBpl) {
                            exitObj.isLrt = false;
                        } else if (/\bLRT\b/i.test(`${e.station_exit || ''} ${e.description || ''}`)) {
                            exitObj.isLrt = true;
                        }
                        return exitObj;
                    })
                    : [];

                allData.push({
                    operator: 'SMRT',
                    source_name: station.nameEn,
                    codes: station.codes,
                    exits,
                    amenities,
                    trainFirstLastData,
                    alt_travel: sData.alt_travel,
                });
                smrtSuccessCount++;
                console.log('Done.');
            } else {
                console.log('No data found.');
            }
        } catch (err) {
            console.log('Error:', err.message);
        }
        await sleep(DELAY_MS);
    }

    // 2. SBST
    console.log(`\n--- Fetching SBS Transit data (${sbstStations.length} stations) ---`);
    console.log('Fetching SBST master station list...');
    const sbstDropdownOptions = [];
    const sbstDropdownByLine = {};
    const lines = ['NEL', 'DTL', 'SKG LRT', 'PGL LRT'];

    for (const line of lines) {
        sbstDropdownByLine[line] = [];
        try {
            const sbstHtml = await fetchWithRetry(SBST_DROPDOWN_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'User-Agent': USER_AGENT,
                },
                body: new URLSearchParams({ TrainLine: line }).toString(),
                timeoutMs: REQUEST_TIMEOUT_MS,
                maxRetries: 3,
                responseType: 'text',
            });
            const $sbst = cheerio.load(sbstHtml);
            $sbst('option').each((_, el) => {
                const code = ($sbst(el).attr('value') || '').trim();
                const name = $sbst(el).text().replace(/\s+/g, ' ').trim();
                if (!code || !name) return;
                const entry = { line, code, name };
                sbstDropdownByLine[line].push(entry);
                if (!sbstDropdownOptions.some((o) => o.line === line && o.code === code)) {
                    sbstDropdownOptions.push(entry);
                }
            });
        } catch (err) {
            console.warn(`[SBST] Failed to fetch station dropdown for ${line}: ${err.message}`);
        }
    }

    if (sbstDropdownOptions.length === 0) {
        throw new Error('SBST station dropdown returned 0 options; aborting to prevent SMRT-only overwrite.');
    }

    console.log('Fetching SBST master first/last train timing page...');
    let sbstTimings = { byCode: new Map(), byName: new Map() };
    try {
        const timeHtml = await fetchWithRetry(SBST_TIMING_URL, {
            headers: { 'User-Agent': USER_AGENT },
            timeoutMs: REQUEST_TIMEOUT_MS,
            maxRetries: 3,
            responseType: 'text',
        });
        const $time = cheerio.load(timeHtml);
        sbstTimings = parseSbstTimingTables($time);
        console.log(`Parsed SBST master timings for ${sbstTimings.byCode.size} station codes.`);
    } catch (err) {
        console.warn(`[SBST] Failed to fetch master timing page (${SBST_TIMING_URL}): ${err.message}`);
    }

    if (sbstStations.length > 0 && sbstTimings.byCode.size === 0) {
        throw new Error('SBST master timing table returned 0 stations; aborting to prevent incomplete overwrite.');
    }

    for (let i = 0; i < sbstStations.length; i++) {
        const station = sbstStations[i];
        process.stdout.write(`SBST [${i + 1}/${sbstStations.length}]: ${station.nameEn}... `);

        const matchingLines = getMatchingSbstLines(station.codes);
        const exits = [];
        const amenities = [];
        const trainFirstLastData = [];
        const seenTowards = new Set();
        const appendTimings = (entries) => {
            if (!Array.isArray(entries)) return;
            for (const t of entries) {
                const key = t.towards.toLowerCase();
                if (!seenTowards.has(key)) {
                    seenTowards.add(key);
                    trainFirstLastData.push({
                        towards: t.towards,
                        firstTrain: t.firstTrain.map((x) => ({ ...x })),
                        lastTrain: t.lastTrain.map((x) => ({ ...x })),
                    });
                }
            }
        };
        let matchedAnyLine = false;
        let succeededAnyLine = false;

        for (const trainLine of matchingLines) {
            const sbstCode = lookupSbstCode(trainLine, station.nameEn, sbstDropdownByLine, sbstDropdownOptions);
            if (!sbstCode) continue;
            matchedAnyLine = true;

            const isLrt = trainLine === 'SKG LRT' || trainLine === 'PGL LRT';
            const query = new URLSearchParams({ TrainLine: trainLine, Station: sbstCode }).toString();

            try {
                // Fetch info page
                const infoHtml = await fetchWithRetry(`${SBST_INFO_URL}?${query}`, {
                    headers: { 'User-Agent': USER_AGENT },
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    maxRetries: 3,
                    responseType: 'text',
                });
                const $info = cheerio.load(infoHtml);

                // Parse exits using DOM traversal
                $info('h4').each((_, el) => {
                    const title = $info(el).text().replace(/\s+/g, ' ').trim();
                    if (title === 'Exits') {
                        const $p = $info(el).nextAll('p').first();
                        if ($p.length === 0) return;

                        const sections = parseSbstSections($info, $p);
                        for (const section of sections) {
                            const exitLabel = normalizeSbstExitLabel(section.heading);
                            if (!exitLabel) continue;
                            const landmarks = section.lines
                                .map((l) => l.replace(/^[:\-–—]\s*/, '').trim())
                                .filter((l) => l.length > 0 && l !== 'No place of interest');

                            const exists = exits.some(
                                (e) => e.exit.toLowerCase() === exitLabel.toLowerCase() && Boolean(e.isLrt) === isLrt
                            );
                            if (!exists) {
                                exits.push({ exit: exitLabel, landmarks, isLrt });
                            }
                        }
                    } else if (title.includes('Facilities Found') || title.includes('Common Facilities')) {
                        const $p = $info(el).nextAll('p').first();
                        if ($p.length === 0) return;

                        const sections = parseSbstSections($info, $p);
                        for (const section of sections) {
                            const facName = section.heading.replace(/[:\-–—]+\s*$/, '').trim();
                            if (!facName) continue;
                            if (!amenities.some((a) => a.name.toLowerCase() === facName.toLowerCase() && a.type === 'facility')) {
                                amenities.push({ name: facName, type: 'facility' });
                            }
                        }
                    }
                });

                // Attach timings from pre-parsed SBST master table map
                const codeMatches = sbstTimings.byCode.get(sbstCode.toUpperCase());
                if (codeMatches && codeMatches.length > 0) {
                    appendTimings(codeMatches);
                }

                succeededAnyLine = true;
            } catch (err) {
                console.warn(`\n[SBST] Error fetching ${station.nameEn} (${trainLine}/${sbstCode}): ${err.message}`);
            }

            await sleep(DELAY_MS);
        }

        if (matchedAnyLine && trainFirstLastData.length === 0) {
            for (const code of station.codes) {
                appendTimings(sbstTimings.byCode.get(code.toUpperCase()));
            }
            if (trainFirstLastData.length === 0) {
                appendTimings(sbstTimings.byName.get(station.nameEn.trim().toLowerCase()));
            }
        }

        if (!matchedAnyLine) {
            console.log('Skipped (no SBST code match).');
            continue;
        }

        if (succeededAnyLine) {
            allData.push({
                operator: 'SBST',
                source_name: station.nameEn,
                codes: station.codes,
                exits,
                amenities,
                trainFirstLastData,
            });
            sbstSuccessCount++;
            console.log('Done.');
        } else {
            console.log('Failed all matching SBST lines.');
        }
    }

    if (smrtStations.length > 0 && smrtSuccessCount === 0) {
        throw new Error(`Refusing to overwrite ${OUTPUT_FILE}: fetched 0/${smrtStations.length} SMRT stations.`);
    }
    if (sbstStations.length > 0 && sbstSuccessCount === 0) {
        throw new Error(`Refusing to overwrite ${OUTPUT_FILE}: fetched 0/${sbstStations.length} SBST stations.`);
    }
    if (allData.length === 0) {
        throw new Error(`Refusing to overwrite ${OUTPUT_FILE}: fetched 0 operator records.`);
    }

    console.log(`\nSaving ${allData.length} records to ${OUTPUT_FILE}...`);
    atomicWriteJSON(OUTPUT_FILE, allData);
    console.log('Complete!');
}

module.exports = { fetchOperatorMRTData };

if (require.main === module) {
    fetchOperatorMRTData().catch((err) => {
        console.error('[Operator MRT] Fatal error:', err.message);
        process.exit(1);
    });
}
