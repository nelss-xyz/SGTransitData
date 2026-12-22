'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MAX_LIST_ITEMS = 50;
const MAX_PR_BODY_CHARS = 60000;
const TRUNCATION_FOOTER = '\n\n_...summary truncated to fit GitHub PR body limit._';

function readGitJSON(relPath) {
    try {
        const raw = execFileSync('git', ['show', `HEAD:${relPath}`], {
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

function readLocalJSON(relPath) {
    const fullPath = path.resolve(__dirname, '..', relPath);
    if (!fs.existsSync(fullPath)) return null;
    try {
        return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    } catch (err) {
        console.warn(`[generateChangesSummary] Warning: failed to parse ${relPath}: ${err.message}`);
        return null;
    }
}

function canonicalStringify(val) {
    if (val === null || typeof val !== 'object') {
        return JSON.stringify(val);
    }
    if (Array.isArray(val)) {
        return `[${val.map(canonicalStringify).join(',')}]`;
    }
    const keys = Object.keys(val).sort();
    const parts = keys
        .filter((k) => val[k] !== undefined)
        .map((k) => `${JSON.stringify(k)}:${canonicalStringify(val[k])}`);
    return `{${parts.join(',')}}`;
}

function escapeMd(val) {
    return String(val ?? '')
        .replace(/\r?\n/g, ' ')
        .replace(/`/g, '\\`');
}

function escapeCode(val) {
    return String(val ?? '')
        .replace(/\r?\n/g, ' ')
        .replace(/`/g, "'");
}

function sortServiceNumbers(a, b) {
    const sa = String(a ?? '');
    const sb = String(b ?? '');
    const numA = parseInt(sa, 10);
    const numB = parseInt(sb, 10);
    if (!isNaN(numA) && !isNaN(numB) && numA !== numB) return numA - numB;
    if (!isNaN(numA) && isNaN(numB)) return -1;
    if (isNaN(numA) && !isNaN(numB)) return 1;
    return sa.localeCompare(sb);
}

function pushBulletList(lines, heading, items) {
    if (items.length === 0) return;
    lines.push('', `${heading}: ${items.length}`, '');
    const shown = items.slice(0, MAX_LIST_ITEMS);
    for (const item of shown) {
        lines.push(`- ${item}`);
    }
    if (items.length > MAX_LIST_ITEMS) {
        lines.push(`- *...and ${items.length - MAX_LIST_ITEMS} more*`);
    }
}

function isFiniteNumber(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

function coordsDiffer(a, b) {
    const aValid = Array.isArray(a) && a.length === 2 && isFiniteNumber(a[0]) && isFiniteNumber(a[1]);
    const bValid = Array.isArray(b) && b.length === 2 && isFiniteNumber(b[0]) && isFiniteNumber(b[1]);
    if (!aValid && !bValid) return false;
    if (aValid !== bValid) return true;
    return Math.abs(a[0] - b[0]) > 1e-6 || Math.abs(a[1] - b[1]) > 1e-6;
}

function latLngDiffer(latA, lngA, latB, lngB) {
    const aValid = isFiniteNumber(latA) && isFiniteNumber(lngA);
    const bValid = isFiniteNumber(latB) && isFiniteNumber(lngB);
    if (!aValid && !bValid) return false;
    if (aValid !== bValid) return true;
    return Math.abs(latA - latB) > 1e-6 || Math.abs(lngA - lngB) > 1e-6;
}

function diffStops(oldStops, newStops, lines) {
    if (!Array.isArray(oldStops) && !Array.isArray(newStops)) return false;
    if (!Array.isArray(oldStops)) {
        lines.push('', `## Bus Stops (new file): ${newStops.length} stops`);
        return true;
    }
    if (!Array.isArray(newStops)) {
        lines.push('', `## Bus Stops (deleted file): previously ${oldStops.length} stops`);
        return true;
    }

    const oldMap = new Map(oldStops.map((s) => [s.id, s]));
    const newMap = new Map(newStops.map((s) => [s.id, s]));

    const added = [];
    const removed = [];
    const nameChanged = [];
    const roadChanged = [];
    const locChanged = [];
    const servicesChanged = [];

    for (const [id, s] of newMap) {
        const prev = oldMap.get(id);
        if (!prev) {
            added.push(`\`${escapeCode(id)}\` ${escapeMd(s.Name)}`);
            continue;
        }
        if (prev.Name !== s.Name) {
            nameChanged.push(`\`${escapeCode(id)}\` ${escapeMd(prev.Name)} ⮕ ${escapeMd(s.Name)}`);
        }
        if ((prev.Road || '') !== (s.Road || '')) {
            roadChanged.push(
                `\`${escapeCode(id)}\` ${escapeMd(prev.Road || '(none)')} ⮕ ${escapeMd(s.Road || '(none)')}`
            );
        }
        if (coordsDiffer(prev.cords, s.cords)) {
            const prevStr = Array.isArray(prev.cords) ? prev.cords.join(',') : '(none)';
            const curStr = Array.isArray(s.cords) ? s.cords.join(',') : '(none)';
            locChanged.push(`\`${escapeCode(id)}\` ${escapeMd(prevStr)} ⮕ ${escapeMd(curStr)}`);
        }
        const prevSvcs = [...(Array.isArray(prev.Services) ? prev.Services : [])].map(String).sort(sortServiceNumbers);
        const curSvcs = [...(Array.isArray(s.Services) ? s.Services : [])].map(String).sort(sortServiceNumbers);
        if (canonicalStringify(prevSvcs) !== canonicalStringify(curSvcs)) {
            const prevSet = new Set(prevSvcs);
            const curSet = new Set(curSvcs);
            const addedSvcs = curSvcs.filter((x) => !prevSet.has(x));
            const removedSvcs = prevSvcs.filter((x) => !curSet.has(x));
            const parts = [];
            if (addedSvcs.length) parts.push(`+${addedSvcs.map(escapeCode).join(', ')}`);
            if (removedSvcs.length) parts.push(`-${removedSvcs.map(escapeCode).join(', ')}`);
            servicesChanged.push(`\`${escapeCode(id)}\` ${escapeMd(s.Name)}: ${parts.join(' / ')}`);
        }
    }

    for (const [id, s] of oldMap) {
        if (!newMap.has(id)) {
            removed.push(`\`${escapeCode(id)}\` ${escapeMd(s.Name)}`);
        }
    }

    const hasChanges =
        oldStops.length !== newStops.length ||
        added.length > 0 ||
        removed.length > 0 ||
        nameChanged.length > 0 ||
        roadChanged.length > 0 ||
        locChanged.length > 0 ||
        servicesChanged.length > 0;

    if (!hasChanges) return false;

    if (oldStops.length !== newStops.length) {
        lines.push('', `## Bus Stops: ${oldStops.length} ⮕ ${newStops.length}`);
    } else {
        lines.push('', '## Bus Stops');
    }

    pushBulletList(lines, '### Stops added', added);
    pushBulletList(lines, '### Stops removed', removed);
    pushBulletList(lines, '### Stop names changed', nameChanged);
    pushBulletList(lines, '### Stop roads changed', roadChanged);
    pushBulletList(lines, '### Stop locations changed', locChanged);
    pushBulletList(lines, '### Stop services changed', servicesChanged);

    return true;
}

function diffServices(oldServices, newServices, lines) {
    if (!oldServices && !newServices) return false;
    if (!oldServices) {
        lines.push('', `## Bus Services (new file): ${Object.keys(newServices).length} services`);
        return true;
    }
    if (!newServices) {
        lines.push('', `## Bus Services (deleted file): previously ${Object.keys(oldServices).length} services`);
        return true;
    }

    const oldKeys = Object.keys(oldServices);
    const newKeys = Object.keys(newServices);

    const added = [];
    const removed = [];
    const nameChanged = [];
    const typeChanged = [];
    const routesChanged = [];

    for (const svc of newKeys.sort(sortServiceNumbers)) {
        const cur = newServices[svc];
        const prev = oldServices[svc];
        if (!prev) {
            added.push(`\`${escapeCode(svc)}\` ${escapeMd(cur.name)}`);
            continue;
        }
        if (prev.name !== cur.name) {
            nameChanged.push(`\`${escapeCode(svc)}\` ${escapeMd(prev.name)} ⮕ ${escapeMd(cur.name)}`);
        }
        if (prev.type !== cur.type) {
            typeChanged.push(`\`${escapeCode(svc)}\` ${escapeMd(prev.type)} ⮕ ${escapeMd(cur.type)}`);
        }
        if (canonicalStringify(prev.routes) !== canonicalStringify(cur.routes)) {
            const oldSet = new Set((prev.routes || []).flat());
            const newSet = new Set((cur.routes || []).flat());
            let addedStops = 0;
            let removedStops = 0;
            for (const s of newSet) if (!oldSet.has(s)) addedStops++;
            for (const s of oldSet) if (!newSet.has(s)) removedStops++;

            const parts = [];
            if (addedStops) parts.push(`+${addedStops}`);
            if (removedStops) parts.push(`-${removedStops}`);
            const detail = parts.length ? parts.join(', ') : 'order/directions updated';
            routesChanged.push(`\`${escapeCode(svc)}\` ${escapeMd(cur.name)}: ${detail}`);
        }
    }

    for (const svc of oldKeys.sort(sortServiceNumbers)) {
        if (!newServices[svc]) {
            removed.push(`\`${escapeCode(svc)}\` ${escapeMd(oldServices[svc].name)}`);
        }
    }

    const hasChanges =
        oldKeys.length !== newKeys.length ||
        added.length > 0 ||
        removed.length > 0 ||
        nameChanged.length > 0 ||
        typeChanged.length > 0 ||
        routesChanged.length > 0;

    if (!hasChanges) return false;

    if (oldKeys.length !== newKeys.length) {
        lines.push('', `## Bus Services: ${oldKeys.length} ⮕ ${newKeys.length}`);
    } else {
        lines.push('', '## Bus Services');
    }

    pushBulletList(lines, '### Services added', added);
    pushBulletList(lines, '### Services removed', removed);
    pushBulletList(lines, '### Service names changed', nameChanged);
    pushBulletList(lines, '### Service types changed', typeChanged);
    pushBulletList(lines, '### Bus Stop Changes To Routes', routesChanged);

    return true;
}

function diffRouteLines(oldRouteLines, newRouteLines, newServices, lines) {
    if (!oldRouteLines && !newRouteLines) return false;
    if (!oldRouteLines) {
        lines.push('', `## Bus Route Lines (new file): ${Object.keys(newRouteLines).length} services`);
        return true;
    }
    if (!newRouteLines) {
        lines.push('', `## Bus Route Lines (deleted file): previously ${Object.keys(oldRouteLines).length} services`);
        return true;
    }

    const allSvcs = new Set([...Object.keys(oldRouteLines), ...Object.keys(newRouteLines)]);
    const changed = [];

    for (const svc of [...allSvcs].sort(sortServiceNumbers)) {
        if (canonicalStringify(oldRouteLines[svc]) !== canonicalStringify(newRouteLines[svc])) {
            const name = newServices && newServices[svc] ? ` ${escapeMd(newServices[svc].name)}` : '';
            changed.push(`\`${escapeCode(svc)}\`${name}`);
        }
    }

    if (changed.length === 0) return false;

    pushBulletList(lines, '## Bus Route Lines Changed', changed);
    return true;
}

function groupFirstLastByService(flObj) {
    const byService = new Map();
    for (const stopCode of Object.keys(flObj).sort()) {
        const entries = Array.isArray(flObj[stopCode]) ? flObj[stopCode] : [];
        for (const entry of entries) {
            if (!entry || entry.serviceNo == null) continue;
            const svc = entry.serviceNo;
            if (!byService.has(svc)) byService.set(svc, []);
            byService.get(svc).push([stopCode, entry]);
        }
    }
    for (const list of byService.values()) {
        list.sort((a, b) => {
            if (a[0] !== b[0]) return String(a[0]).localeCompare(String(b[0]));
            const dirA = Number(a[1].direction ?? 0);
            const dirB = Number(b[1].direction ?? 0);
            if (dirA !== dirB) return dirA - dirB;
            return String(a[1].label ?? '').localeCompare(String(b[1].label ?? ''));
        });
    }
    return byService;
}

function diffFirstLastTimings(oldFL, newFL, lines) {
    if (!oldFL && !newFL) return false;
    if (!oldFL) {
        lines.push('', `## First / Last Bus Timings (new file): ${Object.keys(newFL).length} stops`);
        return true;
    }
    if (!newFL) {
        lines.push('', `## First / Last Bus Timings (deleted file): previously ${Object.keys(oldFL).length} stops`);
        return true;
    }

    const oldBySvc = groupFirstLastByService(oldFL);
    const newBySvc = groupFirstLastByService(newFL);
    const allSvcs = new Set([...oldBySvc.keys(), ...newBySvc.keys()]);
    const affected = [];

    for (const svc of [...allSvcs].sort(sortServiceNumbers)) {
        if (canonicalStringify(oldBySvc.get(svc) || null) !== canonicalStringify(newBySvc.get(svc) || null)) {
            affected.push(svc);
        }
    }

    if (affected.length === 0) return false;

    lines.push('', `## First / Last Bus Timings Changed (${affected.length} services)`, '');
    const shown = affected.slice(0, 100).map((s) => `\`${escapeCode(s)}\``).join(', ');
    const suffix = affected.length > 100 ? `, *...and ${affected.length - 100} more*` : '';
    lines.push(`Affected services: ${shown}${suffix}`);
    return true;
}

function stationKey(stn) {
    if (Array.isArray(stn.codes) && stn.codes.length > 0) {
        return [...stn.codes].map(String).sort().join('/');
    }
    return String(stn.name ?? '');
}

function diffMRT(oldMRT, newMRT, lines) {
    if (!oldMRT && !newMRT) return false;
    if (!oldMRT) {
        const sc = Array.isArray(newMRT.stations) ? newMRT.stations.length : 0;
        const lc = Array.isArray(newMRT.lines) ? newMRT.lines.length : 0;
        lines.push('', `## MRT / LRT Data (new file): ${sc} stations, ${lc} lines`);
        return true;
    }
    if (!newMRT) {
        const sc = Array.isArray(oldMRT.stations) ? oldMRT.stations.length : 0;
        const lc = Array.isArray(oldMRT.lines) ? oldMRT.lines.length : 0;
        lines.push('', `## MRT / LRT Data (deleted file): previously ${sc} stations, ${lc} lines`);
        return true;
    }

    const oldStations = new Map((oldMRT.stations || []).map((s) => [stationKey(s), s]));
    const newStations = new Map((newMRT.stations || []).map((s) => [stationKey(s), s]));

    const addedStations = [];
    const removedStations = [];
    const updatedStations = [];

    for (const [key, stn] of newStations) {
        const prev = oldStations.get(key);
        const codesStr = escapeMd((stn.codes || []).join('/'));
        const nameStr = escapeMd(stn.name);
        if (!prev) {
            addedStations.push(`**${nameStr}** (${codesStr})`);
            continue;
        }
        const diffs = [];
        if (prev.name !== stn.name) diffs.push('name');
        if ((prev['name-chinese'] || '') !== (stn['name-chinese'] || '')) diffs.push('name-chinese');
        if ((prev['name-tamil'] || '') !== (stn['name-tamil'] || '')) diffs.push('name-tamil');
        if (Boolean(prev.exitDataApproximate) !== Boolean(stn.exitDataApproximate)) {
            diffs.push('exitDataApproximate');
        }
        if (canonicalStringify(prev.codes) !== canonicalStringify(stn.codes)) diffs.push('codes');
        if (canonicalStringify(prev.trainFirstLastData) !== canonicalStringify(stn.trainFirstLastData)) {
            diffs.push('timings');
        }
        if (canonicalStringify(prev.exits) !== canonicalStringify(stn.exits)) diffs.push('exits');
        if (canonicalStringify(prev.amenities) !== canonicalStringify(stn.amenities)) diffs.push('amenities');
        if (canonicalStringify(prev.boundaries) !== canonicalStringify(stn.boundaries)) diffs.push('boundaries');
        if (latLngDiffer(prev.latitude, prev.longitude, stn.latitude, stn.longitude)) {
            diffs.push('coordinates');
        }
        if (diffs.length > 0) {
            updatedStations.push(`**${nameStr}** (${diffs.join(', ')})`);
        }
    }

    for (const [key, stn] of oldStations) {
        if (!newStations.has(key)) {
            removedStations.push(`**${escapeMd(stn.name)}** (${escapeMd((stn.codes || []).join('/'))})`);
        }
    }

    const oldLines = new Map((oldMRT.lines || []).map((l) => [l.code, l]));
    const newLines = new Map((newMRT.lines || []).map((l) => [l.code, l]));
    const updatedLines = [];

    for (const [code, line] of newLines) {
        const prev = oldLines.get(code);
        if (!prev) {
            updatedLines.push(`Added \`${escapeCode(code)}\` ${escapeMd(line.name)}`);
            continue;
        }
        const diffs = [];
        if (prev.name !== line.name) diffs.push('name');
        if (prev.lineColor !== line.lineColor) diffs.push('lineColor');
        if (prev.type !== line.type) diffs.push('type');
        if (canonicalStringify(prev.stations) !== canonicalStringify(line.stations)) diffs.push('stations');
        if (canonicalStringify(prev.polyline) !== canonicalStringify(line.polyline)) diffs.push('polyline');
        if (diffs.length > 0) {
            updatedLines.push(`\`${escapeCode(code)}\` ${escapeMd(line.name)} (${diffs.join(', ')})`);
        }
    }

    for (const [code, line] of oldLines) {
        if (!newLines.has(code)) {
            updatedLines.push(`Removed \`${escapeCode(code)}\` ${escapeMd(line.name)}`);
        }
    }

    const hasChanges =
        addedStations.length > 0 ||
        removedStations.length > 0 ||
        updatedStations.length > 0 ||
        updatedLines.length > 0;

    if (!hasChanges) return false;

    if (oldStations.size !== newStations.size) {
        lines.push('', `## MRT / LRT Data (Stations: ${oldStations.size} ⮕ ${newStations.size})`);
    } else {
        lines.push('', '## MRT / LRT Data');
    }

    pushBulletList(lines, '### Stations added', addedStations);
    pushBulletList(lines, '### Stations removed', removedStations);
    pushBulletList(lines, '### Stations updated', updatedStations);
    pushBulletList(lines, '### Lines changed', updatedLines);

    return true;
}

function capBody(text) {
    if (text.length <= MAX_PR_BODY_CHARS) return text;
    const limit = MAX_PR_BODY_CHARS - TRUNCATION_FOOTER.length;
    return text.slice(0, limit) + TRUNCATION_FOOTER;
}

function main() {
    const dateStr = new Date().toLocaleDateString('en-SG', {
        timeZone: 'Asia/Singapore',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
    });

    const lines = [`# Data Update — ${dateStr}`];

    const oldStops = readGitJSON('Data/Output/bus/stops.json');
    const newStops = readLocalJSON('Data/Output/bus/stops.json');
    const oldServices = readGitJSON('Data/Output/bus/services.json');
    const newServices = readLocalJSON('Data/Output/bus/services.json');
    const oldRouteLines = readGitJSON('Data/Output/bus/route_lines.json');
    const newRouteLines = readLocalJSON('Data/Output/bus/route_lines.json');
    const oldFL = readGitJSON('Data/Output/bus/first_last_timings.json');
    const newFL = readLocalJSON('Data/Output/bus/first_last_timings.json');
    const oldMRT = readGitJSON('Data/Output/mrt/mrt.json');
    const newMRT = readLocalJSON('Data/Output/mrt/mrt.json');

    let anyChange = false;
    anyChange = diffStops(oldStops, newStops, lines) || anyChange;
    anyChange = diffServices(oldServices, newServices, lines) || anyChange;
    anyChange = diffRouteLines(oldRouteLines, newRouteLines, newServices, lines) || anyChange;
    anyChange = diffFirstLastTimings(oldFL, newFL, lines) || anyChange;
    anyChange = diffMRT(oldMRT, newMRT, lines) || anyChange;

    if (!anyChange) {
        lines.push('', '_Output files changed (no structured diff detected)._');
    }

    console.log(capBody(lines.join('\n')));
}

if (require.main === module) {
    main();
}
