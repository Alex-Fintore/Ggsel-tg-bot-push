const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { retryDelay } = require('./RetryPolicy');
const activeLeases = new Set();
function processStart(pid) {
    if (process.platform === 'linux') {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':' +
            stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    }
    return require('node:child_process').execFileSync('ps', ['-p', String(pid), '-o', 'lstart='],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

// Proven non-delivery retries survive outages; uncertain POSTs require review.
class DeliveryStore {
    constructor(filename, { now = Date.now, random = Math.random, alive, processStart: started = processStart } = {}) {
        this.now = now;
        this.random = random;
        this.processStart = started;
        this.ownerStart = started(process.pid);
        if (!this.ownerStart) throw new Error('process_start_unavailable');
        this.alive = alive || (pid => {
            try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
        });
        fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
        if (!fs.existsSync(filename)) fs.closeSync(fs.openSync(filename, 'wx', 0o600));
        this.db = new DatabaseSync(filename);
        this.db.exec(`
            PRAGMA busy_timeout=5000;
            PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS checkpoint (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS delivery (
                key TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
                available_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
                owner INTEGER, owner_start TEXT, error TEXT, receipt TEXT);
        `);
        if (!this.db.prepare('PRAGMA table_info(delivery)').all().some(c => c.name === 'owner_start')) {
            this.db.exec('ALTER TABLE delivery ADD COLUMN owner_start TEXT');
        }
    }
    ownerAlive(pid, started) {
        if (!started || !this.alive(pid)) return false;
        try { return this.processStart(pid) === started; }
        catch (e) { if (['ENOENT', 'ESRCH'].includes(e.code) || e.status === 1) return false; throw e; }
    }
    transaction(fn) {
        this.db.exec('BEGIN IMMEDIATE');
        try { const result = fn(); this.db.exec('COMMIT'); return result; }
        catch (e) { this.db.exec('ROLLBACK'); throw e; }
    }
    get(key) {
        const row = this.db.prepare('SELECT value FROM checkpoint WHERE key=?').get(key);
        return row ? JSON.parse(row.value) : null;
    }
    set(key, value) {
        this.db.prepare('INSERT INTO checkpoint VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(key, JSON.stringify(value));
    }
    advance(key, value) {
        this.db.prepare(`INSERT INTO checkpoint VALUES (?,?) ON CONFLICT(key) DO UPDATE
            SET value=CAST(MAX(CAST(checkpoint.value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`)
            .run(key, JSON.stringify(Number(value)));
    }
    enqueue(key, kind, payload, checkpoint) {
        return this.transaction(() => {
            if (kind === 'ggsel' && !this.db.prepare('SELECT 1 FROM delivery WHERE key=?').get(key)) {
                if (Number(this.get('armUntil') || 0) <= this.now()) throw new Error('reply_not_armed');
                this.set('armUntil', 0);
            }
            this.db.prepare('INSERT OR IGNORE INTO delivery(key,kind,payload,available_at,created_at) VALUES (?,?,?,?,?)')
                .run(key, kind, JSON.stringify(payload), this.now(), this.now());
            if (checkpoint) this.advance(checkpoint.key, checkpoint.value);
        });
    }
    enqueueNotifications(key, payloads, checkpoint) {
        this.transaction(() => {
            payloads.forEach((payload, index) => this.db.prepare("INSERT OR IGNORE INTO delivery(key,kind,payload,available_at,created_at) VALUES (?,'telegram',?,?,?)")
                .run(payloads.length === 1 ? key : `${key}#${index}`, JSON.stringify(payload), this.now(), this.now()));
            if (checkpoint) this.advance(checkpoint.key, checkpoint.value);
        });
    }
    acquire(name) {
        const token = this.transaction(() => {
            const old = this.get(name);
            if (old && this.ownerAlive(old.pid, old.started) &&
                (old.pid !== process.pid || activeLeases.has(old.token))) return null;
            const lease = { pid: process.pid, started: this.ownerStart, token: require('crypto').randomUUID() };
            this.set(name, lease);
            return lease.token;
        });
        if (token) activeLeases.add(token);
        return token;
    }
    release(name, token) {
        try { this.transaction(() => { if (this.get(name)?.token === token) this.set(name, null); }); }
        finally { activeLeases.delete(token); }
    }
    claim() {
        return this.transaction(() => {
            for (const row of this.db.prepare("SELECT * FROM delivery WHERE state IN ('preparing','sending')").all()) {
                if (!this.ownerAlive(row.owner, row.owner_start)) {
                    this.db.prepare('UPDATE delivery SET state=?,error=?,owner=NULL,owner_start=NULL WHERE key=?')
                        .run(row.state === 'sending' ? 'ambiguous' : 'pending',
                            row.state === 'sending' ? 'restart_delivery_unknown' : 'restart_before_send', row.key);
                    if (row.state === 'sending') this.warnFailure(row, 'ambiguous');
                }
            }
            const row = this.db.prepare("SELECT * FROM delivery WHERE state='pending' AND available_at<=? AND COALESCE((SELECT CAST(value AS INTEGER) FROM checkpoint WHERE key='cooldown:'||delivery.kind),0)<=? ORDER BY created_at,key LIMIT 1").get(this.now(), this.now());
            if (!row) return null;
            this.db.prepare("UPDATE delivery SET state='preparing',attempts=attempts+1,owner=?,owner_start=? WHERE key=?").run(process.pid, this.ownerStart, row.key);
            return { ...row, attempts: row.attempts + 1, payload: JSON.parse(row.payload) };
        });
    }
    warnFailure(row, state) {
        if (row.key.startsWith('fail:')) return; // A failed warning must not generate another warning.
        const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
        const chatId = row.kind === 'ggsel' ? payload.ackChatId : payload.chatId;
        if (!chatId) return;
        const text = row.kind === 'ggsel'
            ? (state === 'ambiguous'
                ? `⚠️ Delivery of reply to order ${payload.invoiceId} is unconfirmed. Check the seller chat before resending.`
                : `⚠️ Reply to order ${payload.invoiceId} was rejected. Check the delivery queue.`)
            : `⚠️ Уведомление ${row.key}: ${state === 'ambiguous' ? 'доставка не подтверждена' : 'отправка отклонена'}. Проверьте очередь и Telegram перед повторной отправкой.`;
        this.db.prepare("INSERT OR IGNORE INTO delivery(key,kind,payload,available_at,created_at) VALUES (?,'telegram',?,?,?)")
            .run(`fail:${row.key}`, JSON.stringify({ chatId, text, options: { parseMode: null } }), this.now(), this.now());
    }
    async processOne(prepare, send) {
        const row = this.claim();
        if (!row) return false;
        let sending = false;
        try {
            const context = await prepare(row);
            this.db.prepare("UPDATE delivery SET state='sending' WHERE key=? AND state='preparing' AND owner=? AND owner_start=?")
                .run(row.key, process.pid, this.ownerStart);
            sending = true;
            const receipt = await send(row, context);
            this.transaction(() => {
                this.db.prepare("UPDATE delivery SET state='sent',receipt=?,error=NULL,owner=NULL,owner_start=NULL WHERE key=? AND state='sending' AND owner=? AND owner_start=?")
                    .run(JSON.stringify(receipt ?? null), row.key, process.pid, this.ownerStart);
                if (row.kind === 'ggsel') {
                    this.db.prepare("INSERT OR IGNORE INTO delivery(key,kind,payload,available_at,created_at) VALUES (?,'telegram',?,?,?)")
                        .run(`ack:${row.key}`, JSON.stringify({ chatId: row.payload.ackChatId,
                            text: `✅ Reply sent to order ${row.payload.invoiceId}`, options: { silent: true } }), this.now(), this.now());
                }
            });
        } catch (error) {
            const outcome = error.deliveryOutcome || (sending ? 'ambiguous' : 'retry');
            const state = outcome === 'ambiguous' ? 'ambiguous'
                : outcome === 'dead' ? 'dead' : 'pending';
            this.transaction(() => {
                this.db.prepare('UPDATE delivery SET state=?,error=?,available_at=?,owner=NULL,owner_start=NULL WHERE key=? AND owner=? AND owner_start=?')
                    .run(state, error.safeCode || 'delivery_failed',
                        this.now() + Math.max(error.retryAfterMs || 0, Math.min(retryDelay(row.attempts, 0, this.random), 30 * 60 * 1000)), row.key, process.pid, this.ownerStart);
                if (['dead', 'ambiguous'].includes(state)) this.warnFailure(row, state);
                if (error.retryAfterMs) this.advance(`cooldown:${row.kind}`, this.now() + error.retryAfterMs);
            });
        }
        return true;
    }
    deliveryState(key) {
        return this.db.prepare('SELECT state FROM delivery WHERE key=?').get(key)?.state;
    }
    cancelPending(key, reason) {
        this.db.prepare("UPDATE delivery SET state='dead',error=? WHERE key=? AND state='pending'")
            .run(reason, key);
    }
    summary() {
        return this.db.prepare('SELECT state,count(*) AS count,min(created_at) AS oldest_at,max(attempts) AS attempts FROM delivery GROUP BY state').all();
    }
    close() { this.db.close(); }
}
module.exports = DeliveryStore;
