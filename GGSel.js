const request = require('request');
const crypto = require('crypto');
require('dotenv').config();

const MAX_RETRIES = 4;
let rateLimitedUntil = 0;
const RETRYABLE_ERROR_CODES = ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ESOCKETTIMEDOUT', 'ERR_REQUEST_TIMEOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED'];
const TOKEN_VALIDITY_DURATION = 110 * 60 * 1000; // 1 hour 50 minutes in milliseconds

// Token cache
let tokenCache = {
    token: null,
    timestamp: null
};

const DEBUG_MODE = process.env.DEBUG_MODE === 'true';

function logWithTimestamp(method, args) {
    const timestamp = new Date().toISOString();
    console[method](`[${timestamp}]`, ...args);
}

const logger = {
    log: (...args) => DEBUG_MODE && logWithTimestamp('log', args),
    error: (...args) => logWithTimestamp('error', args),
    warn: (...args) => DEBUG_MODE && logWithTimestamp('warn', args),
    info: (...args) => DEBUG_MODE && logWithTimestamp('info', args)
};


function isUnsafeReplyPayload(message) {
    const normalized = String(message || '').trim().toLowerCase();
    if (!normalized) return false;

    const blockedPatterns = [
        /^\[debug\]/,
        /\btest reply\b/,
        /\bsuccess probe\b/,
        /\baxios\b/,
        /\brequest\b/,
        /\bhelper success\b/,
        /\bsmoke\b/,
        /\bdebug from\b/
    ];

    return blockedPatterns.some((pattern) => pattern.test(normalized));
}

async function makeRequestWithRetry(options, attempt = 1) {
    const readOnly = options.retrySafe === true || ['GET', 'HEAD'].includes(String(options.method || 'GET').toUpperCase());
    const { retryAfter, retryDelay, deliveryError, POLL_INTERVAL_MS } = require('./RetryPolicy');
    const remaining = rateLimitedUntil - Date.now();
    if (remaining > 0) throw deliveryError('http_429', 'retry', remaining);
    const result = await new Promise(resolve => {
        request(options, (error, response, body) => resolve({ error, response, body }));
    });
    const { error, response, body } = result;
    const status = response?.statusCode;
    const wait = retryAfter(response?.headers?.['retry-after']);
    if (status === 429) {
        const pause = Math.max(wait, POLL_INTERVAL_MS);
        rateLimitedUntil = Date.now() + pause;
        throw deliveryError('http_429', 'retry', pause);
    }
    if (status === 401) clearTokenCache();
    if (!error && status >= 200 && status < 300) return { response, body };
    const code = error?.code || `http_${status || 'missing'}`;
    const transient = error ? RETRYABLE_ERROR_CODES.includes(error.code) : status >= 500;
    if (readOnly && transient && attempt < MAX_RETRIES) {
        await new Promise(resolve => setTimeout(resolve, retryDelay(attempt, wait)));
        return makeRequestWithRetry(options, attempt + 1);
    }
    // A POST may have been accepted before its response was lost. Never replay it here.
    const beforeSend = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(error?.code);
    const outcome = readOnly ? (transient ? 'retry' : 'dead')
        : beforeSend || status === 401 ? 'retry'
        : !error && status >= 400 && status < 500 ? 'dead' : 'ambiguous';
    throw deliveryError(code, outcome, wait);
}


async function getToken() {
    // Check if we have a valid cached token
    if (tokenCache.token && tokenCache.timestamp) {
        const tokenAge = Date.now() - tokenCache.timestamp;
        if (tokenAge < TOKEN_VALIDITY_DURATION) {
            logger.log(`Using cached token (age: ${Math.floor(tokenAge / 1000)}s)`);
            return tokenCache.token;
        } else {
            logger.log(`Cached token expired (age: ${Math.floor(tokenAge / 1000)}s), fetching new token...`);
        }
    }

    const headers = {
        'Content-Type': "application/json",
        'Accept': "application/json",
        'User-Agent': "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    };

    const timestamp = Date.now();
    // Consider moving secret key to environment variables
    const baba = (process.env.GGSEL_SECRET_KEY) + Math.round(timestamp).toString();
    const sign = crypto.createHash('sha256').update(baba).digest('hex');

    const token_json_request = {
        "seller_id": parseInt(process.env.GGSEL_SELLER_ID), // Use env var
        "timestamp": timestamp,
        "sign": sign
    };

    const options = {
        url: "https://seller.ggsel.com/api_sellers/api/apilogin",
        method: "POST",
        retrySafe: true, // Authentication has no buyer-message side effect.
        headers: headers,
        json: token_json_request,
        timeout: 10000 // Add a timeout
    };

    try {
        const { response, body } = await makeRequestWithRetry(options);
        // Ensure body and token exist
        if (body && body.token) {
            // Cache the token with current timestamp
            tokenCache.token = body.token;
            tokenCache.timestamp = Date.now();
            logger.log('New token obtained and cached');
            return body.token; // Resolve with token
        } else {
            logger.error("Token missing from GGSEL authentication response");
            throw new Error('Token not found in GGSel API response');
        }
    } catch (error) {
        logger.error("Error getting GGSel token:", error.message);
        throw error; // Re-throw the error to be caught by the caller
    }
}

// Function to clear token cache (useful for forcing a new token)
function clearTokenCache() {
    tokenCache.token = null;
    tokenCache.timestamp = null;
    logger.log('Token cache cleared');
}


async function sendChatMessage(token, invoiceId, message) {
    if (!token) {
        throw require('./RetryPolicy').deliveryError('token_required', 'dead');
    }
    if (!invoiceId) {
        throw require('./RetryPolicy').deliveryError('invoice_required', 'dead');
    }
    if (!message || !String(message).trim()) {
        throw require('./RetryPolicy').deliveryError('message_required', 'dead');
    }

    const normalizedMessage = String(message).trim();
    if (process.env.ALLOW_UNSAFE_GGSEL_REPLY !== 'true' && isUnsafeReplyPayload(normalizedMessage)) {
        throw require('./RetryPolicy').deliveryError('unsafe_reply_blocked', 'dead');
    }

    const options = {
        url: `https://seller.ggsel.com/api_sellers/api/debates/v2?token=${token}&id_i=${invoiceId}`,
        method: 'POST',
        followRedirect: false,
        followAllRedirects: false,
        headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        json: { message: normalizedMessage },
        timeout: 10000
    };

    const { response, body } = await makeRequestWithRetry(options);
    if (body && typeof body === 'object' && 'retval' in body && body.retval !== 0) {
        throw require('./RetryPolicy').deliveryError('ggsel_reply_rejected', 'dead');
    }

    if (response?.statusCode !== 200) {
        throw require("./RetryPolicy").deliveryError("ggsel_reply_unconfirmed", "ambiguous");
    }
    return {
        ok: true,
        statusCode: response?.statusCode || 200,
        body: body ?? null
    };
}

exports.getToken = getToken;
exports.clearTokenCache = clearTokenCache;
exports.makeRequestWithRetry = makeRequestWithRetry;
exports.sendChatMessage = sendChatMessage;