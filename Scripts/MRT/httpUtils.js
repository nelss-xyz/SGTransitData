const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function atomicWriteJSON(filePath, data, { pretty = true } = {}) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const serialized = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(tmpPath, serialized, 'utf-8');
        fs.renameSync(tmpPath, filePath);
    } catch (err) {
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
            // ignore cleanup failure
        }
        throw err;
    }
}

function hasHeader(headers, targetName) {
    const lower = targetName.toLowerCase();
    return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

async function fetchWithRetry(url, {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 20000,
    maxRetries = 3,
    retry403 = true,
    responseType = 'text',
} = {}) {
    const finalHeaders = { ...headers };
    if (!hasHeader(finalHeaders, 'user-agent')) {
        finalHeaders['User-Agent'] = USER_AGENT;
    }

    const attempts = Math.max(1, maxRetries);
    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            const fetchOptions = {
                method,
                headers: finalHeaders,
                signal: AbortSignal.timeout(timeoutMs),
            };
            if (body !== undefined) {
                fetchOptions.body = body;
            }

            const res = await fetch(url, fetchOptions);
            if (!res.ok) {
                if (res.body && typeof res.body.cancel === 'function') {
                    await res.body.cancel().catch(() => {});
                }
                const err = new Error(`HTTP ${res.status} for ${url}`);
                err.statusCode = res.status;
                throw err;
            }

            if (responseType === 'buffer') {
                return Buffer.from(await res.arrayBuffer());
            }
            if (responseType === 'json') {
                return await res.json();
            }
            return await res.text();
        } catch (err) {
            lastError = err;
            const status = err && err.statusCode;

            // Never retry 404
            if (status === 404) {
                throw err;
            }

            const retryable = !status || status === 429 || status >= 500 || (status === 403 && retry403);
            if (retryable && attempt < attempts) {
                const baseMs = (status === 403 || status === 429) ? 5000 : 1000;
                const capMs = (status === 403 || status === 429) ? 30000 : 15000;
                const jitterMs = Math.floor(Math.random() * 1000);
                const delayMs = Math.min(capMs, baseMs * (2 ** (attempt - 1))) + jitterMs;
                await sleep(delayMs);
                continue;
            }
            throw err;
        }
    }

    throw lastError;
}

module.exports = {
    REPO_ROOT,
    USER_AGENT,
    sleep,
    atomicWriteJSON,
    fetchWithRetry,
};
