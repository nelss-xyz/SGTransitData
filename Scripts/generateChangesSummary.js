'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MAX_LIST_ITEMS = 50;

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
    return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
}

function sortServiceNumbers(a, b) {
    const numA = parseInt(a, 10);
    const numB = parseInt(b, 10);
    if (!isNaN(numA) && !isNaN(numB) && numA !== numB) return numA - numB;
    if (!isNaN(numA) && isNaN(numB)) return -1;
    if (isNaN(numA) && !isNaN(numB)) return 1;
    return a.localeCompare(b);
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

function coordsDiffer(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return true;
    return a.some((val, i) => Math.abs((val || 0) - (b[i] || 0)) > 1e-6);
}

function diffStops(oldStops, newStops, lines) {
    if (!Array.isArray(oldStops) || !Array.isArray(newStops)) return false;

    const oldMap = new Map(oldStops.map((s) => [s.id, s]));
    const newMap = new Map(newStops.map((s) => [s.id, s]));

    const added = [];
    const removed = [];
    const nameChanged = [];
    const roadChanged = [];
    const locChanged = [];

    for (const [id, s] of newMap) {
        const prev = oldMap.get(id);
        if (!prev) {
            added.push(`\`${id}\` ${s.Name}`);
            continue;
        }
        if (prev.Name !== s.Name) {
            nameChanged.push(`\`${id}\` ${prev.Name} ⮕ ${s.Name}`);
        }
        if ((prev.Road || '') !== (s.Road || '')) {
            roadChanged.push(`\`${id}\` ${prev.Road || '(none)'} ⮕ ${s.Road || '(none)'}`);
        }
        if (coordsDiffer(prev.cords, s.cords)) {
            locChanged.push(`\`${id}\` ${(prev.cords || []).join(',')} ⮕ ${(s.cords || []).join(',')}`);
        }
    }

    for (const [id, s] of oldMap) {
        if (!newMap.has(id)) {
            removed.push(`\`${id}\` ${s.Name}`);
        }
    }

    const hasChanges =
        oldStops.length !== newStops.length ||
        added.length > 0 ||
        removed.length > 0 ||
        nameChanged.length > 0 ||
        roadChanged.length > 0 ||
        locChanged.length > 0;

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

    return true;
}

function diffServices(oldServices, newServices, lines) {
    if (!oldServices || !newServices) return false;

    const oldKeys = Object.keys(oldServices);
    const newKeys = Object.keys(newServices);

    const added = [];
    const removed = [];
    const routesChanged = [];

    for (const svc of newKeys.sort(sortServiceNumbers)) {
        const cur = newServices[svc];
        const prev = oldServices[svc];
        if (!prev) {
            added.push(`\`${svc}\` ${cur.name}`);
            continue;
        }
        if (JSON.stringify(prev.routes) !== JSON.stringify(cur.routes)) {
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
            routesChanged.push(`\`${svc}\` ${cur.name}: ${detail}`);
        }
    }

    for (const svc of oldKeys.sort(sortServiceNumbers)) {
        if (!newServices[svc]) {
            removed.push(`\`${svc}\` ${oldServices[svc].name}`);
        }
    }

    const hasChanges =
        oldKeys.length !== newKeys.length ||
        added.length > 0 ||
        removed.length > 0 ||
        routesChanged.length > 0;

    if (!hasChanges) return false;

    if (oldKeys.length !== newKeys.length) {
        lines.push('', `## Bus Services: ${oldKeys.length} ⮕ ${newKeys.length}`);
    } else {
        lines.push('', '## Bus Services');
    }

    pushBulletList(lines, '### Services added', added);
    pushBulletList(lines, '### Services removed', removed);
    pushBulletList(lines, '### Bus Stop Changes To Routes', routesChanged);

    return true;
}

function diffRouteLines(oldRouteLines, newRouteLines, newServices, lines) {
    if (!oldRouteLines || !newRouteLines) return false;

    const allSvcs = new Set([...Object.keys(oldRouteLines), ...Object.keys(newRouteLines)]);
    const changed = [];

    for (const svc of [...allSvcs].sort(sortServiceNumbers)) {
        if (JSON.stringify(oldRouteLines[svc]) !== JSON.stringify(newRouteLines[svc])) {
            const name = newServices && newServices[svc] ? ` ${newServices[svc].name}` : '';
            changed.push(`\`${svc}\`${name}`);
        }
    }

    if (changed.length === 0) return false;

    pushBulletList(lines, '## Bus Route Lines Changed', changed);
    return true;
}

function groupFirstLastByService(flObj) {
    const byService = new Map();
    for (const stopCode of Object.keys(flObj).sort()) {
        for (const entry of flObj[stopCode]) {
            const svc = entry.serviceNo;
            if (!byService.has(svc)) byService.set(svc, []);
            byService.get(svc).push([stopCode, entry]);
        }
    }
    return byService;
}

function diffFirstLastTimings(oldFL, newFL, lines) {
    if (!oldFL || !newFL) return false;

    const oldBySvc = groupFirstLastByService(oldFL);
    const newBySvc = groupFirstLastByService(newFL);
    const allSvcs = new Set([...oldBySvc.keys(), ...newBySvc.keys()]);
    const affected = [];

    for (const svc of [...allSvcs].sort(sortServiceNumbers)) {
        if (JSON.stringify(oldBySvc.get(svc) || null) !== JSON.stringify(newBySvc.get(svc) || null)) {
            affected.push(svc);
        }
    }

    if (affected.length === 0) return false;

    lines.push('', `## First / Last Bus Timings Changed (${affected.length} services)`, '');
    const shown = affected.slice(0, 100).map((s) => `\`${s}\``).join(', ');
    const suffix = affected.length > 100 ? `, *...and ${affected.length - 100} more*` : '';
    lines.push(`Affected services: ${shown}${suffix}`);
    return true;
}

function diffMRT(oldMRT, newMRT, lines) {
    if (!oldMRT || !newMRT) return false;

    const oldStations = new Map((oldMRT.stations || []).map((s) => [s.name, s]));
    const newStations = new Map((newMRT.stations || []).map((s) => [s.name, s]));

    const addedStations = [];
    const removedStations = [];
    const updatedStations = [];

    for (const [name, stn] of newStations) {
        const prev = oldStations.get(name);
        if (!prev) {
            addedStations.push(`**${name}** (${(stn.codes || []).join('/')})`);
            continue;
        }
        const diffs = [];
        if (JSON.stringify(prev.codes) !== JSON.stringify(stn.codes)) diffs.push('codes');
        if (JSON.stringify(prev.trainFirstLastData) !== JSON.stringify(stn.trainFirstLastData)) diffs.push('timings');
        if (JSON.stringify(prev.exits) !== JSON.stringify(stn.exits)) diffs.push('exits');
        if (JSON.stringify(prev.amenities) !== JSON.stringify(stn.amenities)) diffs.push('amenities');
        if (JSON.stringify(prev.boundaries) !== JSON.stringify(stn.boundaries)) diffs.push('boundaries');
        if (
            Math.abs((prev.latitude || 0) - (stn.latitude || 0)) > 1e-6 ||
            Math.abs((prev.longitude || 0) - (stn.longitude || 0)) > 1e-6
        ) {
            diffs.push('coordinates');
        }
        if (diffs.length > 0) {
            updatedStations.push(`**${name}** (${diffs.join(', ')})`);
        }
    }

    for (const [name, stn] of oldStations) {
        if (!newStations.has(name)) {
            removedStations.push(`**${name}** (${(stn.codes || []).join('/')})`);
        }
    }

    const oldLines = new Map((oldMRT.lines || []).map((l) => [l.code, l]));
    const newLines = new Map((newMRT.lines || []).map((l) => [l.code, l]));
    const updatedLines = [];

    for (const [code, line] of newLines) {
        const prev = oldLines.get(code);
        if (!prev) {
            updatedLines.push(`Added \`${code}\` ${line.name}`);
            continue;
        }
        const diffs = [];
        if (JSON.stringify(prev.stations) !== JSON.stringify(line.stations)) diffs.push('stations');
        if (JSON.stringify(prev.polyline) !== JSON.stringify(line.polyline)) diffs.push('polyline');
        if (diffs.length > 0) {
            updatedLines.push(`\`${code}\` ${line.name} (${diffs.join(', ')})`);
        }
    }

    for (const [code, line] of oldLines) {
        if (!newLines.has(code)) {
            updatedLines.push(`Removed \`${code}\` ${line.name}`);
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

    console.log(lines.join('\n'));
}

if (require.main === module) {
    main();
}
