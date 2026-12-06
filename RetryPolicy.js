function retryAfter(value, now = Date.now()) {
    if (value == null || value === '') return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}
function retryDelay(attempt, minimum = 0, random = Math.random) {
    return Math.max(minimum || 0, 1500 * 2 ** (attempt - 1) * (1 + random()));
}
function deliveryError(code, outcome, wait = 0) {
    return Object.assign(new Error(code), { safeCode: code, deliveryOutcome: outcome, retryAfterMs: wait });
}
const POLL_INTERVAL_MS = 90000;
module.exports = { retryAfter, retryDelay, deliveryError, POLL_INTERVAL_MS };
