'use strict';

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

const DEFAULT_USER_AGENT =
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_REDIRECTS = 5;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Atomically write JSON to disk via a temporary file + rename so partial or
 * failed runs never corrupt an existing cache.
 */
function atomicWriteJSON(filePath, data, { pretty = false } = {}) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    const serialized = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    try {
        fs.writeFileSync(tmpPath, serialized, 'utf8');
        fs.renameSync(tmpPath, filePath);
    } catch (err) {
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
            // ignore unlink error
        }
        throw err;
    }
}

/**
 * Perform a single HTTP(S) GET request with redirect resolution, timeout,
 * proper response draining, and stream error handling.
 */
function fetchTextOnce(
    url,
    {
        timeoutMs = DEFAULT_TIMEOUT_MS,
        headers = {},
        maxRedirects = DEFAULT_MAX_REDIRECTS,
    } = {},
    redirectCount = 0
) {
    return new Promise((resolve, reject) => {
        let parsedUrl;
        try {
            parsedUrl = new URL(url);
        } catch (err) {
            return reject(new Error(`Invalid URL: ${url} (${err.message})`));
        }

        const lib = parsedUrl.protocol === 'https:' ? https : http;
        const reqHeaders = {
            'User-Agent': DEFAULT_USER_AGENT,
            Accept: '*/*',
            ...headers,
        };

        const req = lib.get(
            parsedUrl,
            {
                headers: reqHeaders,
                timeout: timeoutMs,
            },
            (res) => {
                if (
                    res.statusCode >= 300 &&
                    res.statusCode < 400 &&
                    res.headers.location
                ) {
                    res.resume();
                    if (redirectCount >= maxRedirects) {
                        return reject(
                            new Error(`Too many redirects (>${maxRedirects}) for ${url}`)
                        );
                    }
                    let nextUrl;
                    try {
                        nextUrl = new URL(res.headers.location, parsedUrl).href;
                    } catch (err) {
                        return reject(
                            new Error(
                                `Invalid redirect Location "${res.headers.location}" from ${url}`
                            )
                        );
                    }
                    return fetchTextOnce(
                        nextUrl,
                        { timeoutMs, headers, maxRedirects },
                        redirectCount + 1
                    )
                        .then(resolve)
                        .catch(reject);
                }

                if (res.statusCode !== 200) {
                    res.resume();
                    const err = new Error(`HTTP ${res.statusCode} for ${url}`);
                    err.statusCode = res.statusCode;
                    return reject(err);
                }

                const chunks = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('error', reject);
                res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            }
        );

        req.on('timeout', () => {
            req.destroy(new Error(`Timeout after ${timeoutMs}ms for ${url}`));
        });
        req.on('error', reject);
    });
}

/**
 * Fetch text with bounded exponential backoff + jitter on transient failures
 * (network errors, timeouts, 403, 429, 5xx). Never retries 404.
 */
async function fetchTextWithRetry(
    url,
    {
        maxRetries = 3,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        headers = {},
        maxRedirects = DEFAULT_MAX_REDIRECTS,
        rateLimitBaseMs = 10000,
        retryBaseMs = 2000,
        retry403 = true,
        onRateLimit = null,
        logPrefix = '',
    } = {}
) {
    let lastError;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await fetchTextOnce(url, { timeoutMs, headers, maxRedirects });
        } catch (err) {
            lastError = err;
            const status = err && err.statusCode;
            if (status === 404) throw err;

            const isRateLimited = status === 429 || (retry403 && status === 403);
            if (isRateLimited && typeof onRateLimit === 'function') {
                onRateLimit(status, url);
            }

            const retryable = !status || isRateLimited || status >= 500;
            if (retryable && attempt < maxRetries) {
                const jitter = Math.floor(Math.random() * 1000);
                const delayMs =
                    (isRateLimited ? rateLimitBaseMs : retryBaseMs) * attempt + jitter;
                if (isRateLimited && logPrefix) {
                    console.warn(
                        `\n  ${logPrefix} Rate-limited (${status}) on ${url}; backing off ${(delayMs / 1000).toFixed(1)}s (attempt ${attempt}/${maxRetries})...`
                    );
                }
                await sleep(delayMs);
                continue;
            }
            throw err;
        }
    }
    throw lastError;
}

module.exports = {
    DEFAULT_USER_AGENT,
    sleep,
    atomicWriteJSON,
    fetchTextOnce,
    fetchTextWithRetry,
};
