const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const Store = require('../DeliveryStore');
const { deliveryError, retryAfter } = require('../RetryPolicy');

function fixture(t, options = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ggsel-test-'));
    const file = path.join(dir, 'state.sqlite');
    const store = new Store(file, options);
    t.after(() => { try { store.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
    return { store, file };
}
function load(name, mocks = {}, timers = [], env = {}, source = null) {
    const module = { exports: {} };
    const quiet = { log() {}, error() {}, warn() {}, info() {} };
    vm.runInNewContext(source || fs.readFileSync(path.join(__dirname, '..', name), 'utf8'), {
        module, exports: module.exports, __dirname: path.join(__dirname, '..'),
        process: { env }, console: quiet, Math: Object.assign(Object.create(Math), { random: () => 0 }),
        require: id => id in mocks ? mocks[id] : id === 'dotenv' ? { config() {} } :
            require(id.startsWith('.') ? path.join(__dirname, '..', id) : id),
        setTimeout: (fn, delay) => { timers.push(delay); if (name === "GGSel.js") queueMicrotask(fn); },
    });
    return module.exports;
}

test('durable enqueue, duplicate source, restart and successful delivery', async t => {
    const { store, file } = fixture(t);
    store.enqueue('order:1', 'telegram', { text: 'unchanged', chatId: 'fixture', options: {} }, { key: 'sale', value: 1 });
    store.enqueue('order:1', 'telegram', { text: 'duplicate' }, { key: 'sale', value: 1 });
    assert.equal(store.get('sale'), 1);
    const restarted = new Store(file);
    t.after(() => restarted.close());
    let sends = 0;
    await restarted.processOne(async () => null, async row => {
        sends++; assert.equal(row.payload.text, 'unchanged'); return { messageId: 1 };
    });
    await store.processOne(async () => null, async () => { sends++; });
    assert.equal(sends, 1);
    assert.equal(store.summary()[0].state, 'sent');
});

test('proven non-delivery survives a long outage and eventually sends once', async t => {
    let now = 0, sends = 0;
    const { store } = fixture(t, { now: () => now, random: () => 0 });
    store.enqueue('one', 'telegram', {});
    for (let attempt = 1; attempt <= 12; attempt++) {
        await store.processOne(async () => { throw deliveryError('auth_unavailable', 'retry', 10000); },
            async () => sends++);
        const row = store.db.prepare('SELECT * FROM delivery').get();
        assert.equal(row.attempts, attempt);
        assert.equal(row.state, 'pending');
        assert.ok(row.available_at >= now + 10000);
        assert.equal(await store.processOne(async () => null, async () => sends++), false);
        now = row.available_at;
    }
    assert.equal(sends, 0);
    await store.processOne(async () => null, async () => { sends++; return { messageId: 1 }; });
    assert.equal(sends, 1);
    assert.equal(store.summary()[0].state, 'sent');
});

test('timeout after acceptance is ambiguous; repeat and restart never resend', async t => {
    const { store, file } = fixture(t);
    store.enqueue('one', 'telegram', {});
    let accepted = 0;
    await store.processOne(async () => null, async () => {
        accepted++; throw deliveryError('ESOCKETTIMEDOUT', 'ambiguous');
    });
    const restart = new Store(file);
    t.after(() => restart.close());
    restart.enqueue('one', 'telegram', {});
    assert.equal(await restart.processOne(async () => null, async () => accepted++), false);
    assert.equal(accepted, 1);
    assert.equal(restart.summary()[0].state, 'ambiguous');
});

test('dead process before send is retryable, after send remains ambiguous', async t => {
    const { store, file } = fixture(t);
    store.enqueue('before', 'telegram', {});
    store.enqueue('after', 'telegram', {});
    store.db.prepare("UPDATE delivery SET owner=-1,state=CASE key WHEN 'before' THEN 'preparing' ELSE 'sending' END,attempts=1").run();
    const restart = new Store(file, { alive: pid => pid !== -1 });
    t.after(() => restart.close());
    let calls = 0;
    await restart.processOne(async () => null, async () => { calls++; return {}; });
    assert.equal(calls, 1);
    assert.equal(restart.db.prepare("SELECT state FROM delivery WHERE key='after'").get().state, 'ambiguous');
});

test('separate process cannot claim an in-flight event or overlapping poll', async t => {
    const { store, file } = fixture(t);
    store.enqueue('one', 'telegram', {});
    assert.ok(store.claim());
    const lease = store.acquire('poll');
    assert.ok(lease);
    const child = spawnSync(process.execPath, ['-e', `
        const Store=require('./DeliveryStore');
        const s=new Store(process.argv[1]);
        if(s.claim()!==null || s.acquire('poll')!==null) process.exit(2);
        s.close();
    `, file], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    store.release('poll', lease);
    assert.ok(store.acquire('poll'));
});

test('GGSEL 429 pauses all requests; safe reads retry 5xx and buyer POST never blindly retries', async () => {
    let limitedCalls = 0;
    const limited = load('GGSel.js', { request: (_options, cb) => {
        limitedCalls++;
        cb(null, { statusCode: 429, headers: { 'retry-after': '180' } }, {});
    } });
    for (const url of ['sales', 'chats']) {
        await assert.rejects(limited.makeRequestWithRetry({ method: 'GET', url }),
            err => err.safeCode === 'http_429' && err.retryAfterMs > 90000);
    }
    assert.equal(limitedCalls, 1);
    let calls = 0; const delays = [];
    const gg = load('GGSel.js', { request: (_options, cb) => {
        calls++; cb(null, { statusCode: calls < 3 ? 502 : 200 }, {});
    } }, delays);
    await gg.makeRequestWithRetry({ method: 'GET' });
    assert.equal(calls, 3);
    assert.ok(delays[0] >= 1500 && delays[0] <= 3000);
    assert.ok(delays[1] >= 3000 && delays[1] <= 6000);
    for (const code of [400, 502, 'ESOCKETTIMEDOUT']) {
        let posts = 0;
        const api = load('GGSel.js', { request: (_options, cb) => {
            posts++;
            if (typeof code === 'string') cb(Object.assign(new Error(code), { code }));
            else cb(null, { statusCode: code, headers: {} }, {});
        } });
        await assert.rejects(api.sendChatMessage('mock', 1, 'fixture reply'),
            e => e.deliveryOutcome === (code === 400 ? 'dead' : 'ambiguous'));
        assert.equal(posts, 1);
    }
    const api = load('GGSel.js', { request: (_options, cb) => cb(null, { statusCode: 200 }, '') });
    assert.equal((await api.sendChatMessage('mock', 1, 'fixture reply')).ok, true);
    assert.equal(retryAfter('Thu, 01 Jan 1970 00:00:10 GMT', 0), 10000);
});

test('Telegram accepted, rejected 429/403, server 5xx and timeout outcomes', async t => {
    const { store } = fixture(t);
    for (const [response, state] of [
        [{ status: 200, data: { ok: true, result: { message_id: 1 } } }, 'sent'],
        [{ status: 429, data: { ok: false, parameters: { retry_after: 17 } } }, 'retry'],
        [{ status: 403, data: { ok: false } }, 'dead'],
        [{ status: 502, data: {} }, 'ambiguous'],
        [null, 'ambiguous'],
    ]) {
        let calls = 0;
        const Notifier = load('TelegramNotifier.js', { axios: { post: async (_url, _data, config) => {
            calls++; assert.equal(config.timeout, 10000);
            if (!response) throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
            return response;
        } } });
        const notifier = new Notifier('mock', 'fixture', false, store);
        if (state === 'sent') assert.equal((await notifier.sendNow({ text: 'fixture', options: {} })).messageId, 1);
        else await assert.rejects(notifier.sendNow({ text: 'fixture', options: {} }),
            e => e.deliveryOutcome === state && (state !== 'retry' || e.retryAfterMs === 17000));
        assert.equal(calls, 1);
    }
});

test('rendered message and capture checkpoint commit together, no network', async t => {
    const { store } = fixture(t);
    const Notifier = load('TelegramNotifier.js', { axios: { post: () => assert.fail('network forbidden') } });
    const notifier = new Notifier('mock', 'fixture-chat', false, store);
    const sale = { invoice_id: 10, product: { name: 'Fixture', price_usd: 1 }, date: '2026-10-11' };
    await notifier.notifyNewOrder(sale);
    assert.equal(store.get('sale'), 10);
    const row = store.db.prepare('SELECT * FROM delivery').get();
    assert.equal(row.state, 'pending');
    assert.equal(JSON.parse(row.payload).chatId, 'fixture-chat');
    assert.match(JSON.parse(row.payload).text, /Fixture/);
    store.db.exec("CREATE TRIGGER fail_capture BEFORE INSERT ON delivery BEGIN SELECT RAISE(ABORT,'fixture failure'); END;");
    await assert.rejects(notifier.notifyNewOrder({ ...sale, invoice_id: 11 }));
    assert.equal(store.get('sale'), 10);
});


test('monitor resumes saved cursors, pages messages at API limit and does not recapture', async t => {
    const { store } = fixture(t);
    store.set('sale', 10);
    store.set('message:7', 1);
    const Notifier = load('TelegramNotifier.js', { axios: { post: () => assert.fail('network forbidden') } });
    const notifier = new Notifier('mock', 'fixture', false, store);
    const Monitor = load('GGSelChatMonitor.js', { './GGSel': { getToken: async () => 'mock' } });
    const beforeValues = [];
    function monitor() {
        const m = new Monitor({ store, onNewOrder: s => notifier.notifyNewOrder(s),
            onNewChat: (c,p) => notifier.notifyNewChat(c,p),
            onNewMessage: (c,n,msg,p) => notifier.notifyNewMessage(c,n,msg,p) });
        m.isRunning = true; m.isInitialized = true;
        m.fetchLastSales = async () => ({ retval: 0, sales: [
            { invoice_id: 11, date: '2026-10-11', product: { name: 'Fixture' } }, { invoice_id: 10 }] });
        m.fetchInvoiceDetails = async () => ({});
        m.fetchChats = async () => ({ cnt_pages: 1, items: [{ id_i: 7, product: 1 }] });
        m.fetchProduct = async () => 'Fixture';
        m.getChatBuyerEmail = async () => null;
        m.fetchMessages = async (_token, _chat, count, before) => {
            assert.equal(count, 100);
            beforeValues.push(before);
            return Array.from({ length: 101 }, (_,i) => ({ id: i+1, message: 'fixture' }))
                .filter(m => before == null || m.id <= before).reverse().slice(0,count);
        };
        return m;
    }
    await monitor().poll();
    assert.deepEqual(beforeValues, [null, 2]);
    assert.equal(store.get('sale'), 11);
    assert.equal(store.get('message:7'), 101);
    assert.equal(store.summary()[0].count, 2);
    await monitor().poll();
    assert.equal(store.summary()[0].count, 2);
});

test('late paid old invoice does not stop scanning newer orders below the window', async () => {
    const Monitor = load('GGSelChatMonitor.js', { './GGSel': {} });
    const captured = [], windows = [];
    const monitor = new Monitor({ onNewOrder: async sale => captured.push(sale.invoice_id) });
    monitor.isInitialized = true;
    monitor.lastSaleInvoiceId = 100;
    const sales = [90, ...Array.from({ length: 21 }, (_, i) => 121 - i), 100]
        .map(invoice_id => ({ invoice_id }));
    monitor.fetchLastSales = async (_token, top) => {
        windows.push(top); return { retval: 0, sales: sales.slice(0, top) };
    };
    monitor.fetchInvoiceDetails = async () => ({});
    assert.equal(await monitor.checkNewOrders('mock'), 21);
    assert.deepEqual(windows, [20, 40]);
    assert.deepEqual(captured, Array.from({ length: 21 }, (_, i) => 101 + i));
    assert.equal(monitor.lastSaleInvoiceId, 121);
});

test('reply entrypoint durably accepts once; ambiguous POST never emits success ack', async t => {
    const { store } = fixture(t);
    store.set('sale', 10); store.set('telegramOffset', 0); store.set('captureStartedAt', 0);
    let posts = 0;
    const Notifier = load('TelegramNotifier.js', { axios: { post: () => assert.fail('network forbidden') } });
    const app = load('startMonitor-Telegram.js', {
        './DeliveryStore': function () { return store; },
        './TelegramNotifier': Notifier,
        './GGSelChatMonitor': function () {},
        './GGSel': { getToken: async () => 'mock', sendChatMessage: async () => {
            posts++; throw deliveryError('timeout', 'ambiguous');
        } },
    }, [], { TELEGRAM_BOT_TOKEN: 'mock', TELEGRAM_CHAT_ID: 'fixture',
        TELEGRAM_ALLOWED_USER_ID: 'fixture-user' });
    const message = { from: { id: 'fixture-user' }, chat: { id: 'fixture' }, text: '/reply 7 fixture message' };
    store.set('armUntil', Date.now()+60000);
    await app.handleTelegramReplyMessage(message, 1);
    assert.equal(store.get('telegramOffset'), 2);
    assert.equal(store.get('armUntil'), 0);
    await app.handleTelegramReplyMessage(message, 1);
    await app.drainDeliveries();
    assert.equal(posts, 1);
    assert.equal(store.db.prepare("SELECT state FROM delivery WHERE key='reply:1'").get().state, 'ambiguous');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM delivery WHERE key='ack:reply:1'").get().n, 0);
    await app.drainDeliveries();
    assert.equal(posts, 1);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM delivery WHERE key='fail:reply:1'").get().n, 1);
});

test('successful buyer reply commits exactly one owner acknowledgement locally', async t => {
    const { store } = fixture(t);
    store.set('armUntil', Date.now()+60000);
    store.enqueue('reply:1', 'ggsel', { invoiceId: 7, message: 'fixture', ackChatId: 'fixture' },
        { key: 'telegramOffset', value: 2 });
    await store.processOne(async () => null, async () => ({ ok: true }));
    const ack = store.db.prepare("SELECT * FROM delivery WHERE key='ack:reply:1'").get();
    assert.equal(JSON.parse(ack.payload).text, '✅ Reply sent to order 7');
    assert.equal(ack.state, 'pending');
    assert.equal(store.db.prepare("SELECT state FROM delivery WHERE key='reply:1'").get().state, 'sent');
});

test('actual child exit between transport and receipt recovers as ambiguous', async t => {
    const { store, file } = fixture(t);
    store.enqueue('crash', 'telegram', {});
    const child = spawnSync(process.execPath, ['-e', `
        const Store=require('./DeliveryStore');
        const s=new Store(process.argv[1]);
        s.processOne(async()=>null,async()=>process.exit(0));
    `, file], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(await store.processOne(async () => null, async () => assert.fail('must not resend')), false);
    assert.equal(store.summary()[0].state, 'ambiguous');
});

test('order/chat/message notification text matches the unmodified deployed source', async t => {
    const { store } = fixture(t);
    const Notifier = load('TelegramNotifier.js', { axios: {} });
    const current = new Notifier('mock', 'fixture', false, store);
    const rendered = [];
    current.sendMessage = async text => rendered.push(text);
    const sale = { invoice_id: 2, date: '2026-10-11', product: { name: 'Fixture', price_usd: 1 } };
    const chat = { id_i: 7, last_message: '2026-10-11', email: 'fixture@example.test' };
    await current.notifyNewOrder(sale);
    await current.notifyNewChat(chat, 'Fixture');
    await current.notifyNewMessage(chat, 1, [{ id: 1, message: '<fixture & text>' }], 'Fixture');
    assert.deepEqual(rendered, require('./notification-text.json'));
});


test('rate rejection pauses other messages of the same transport across restart', async t => {
    let now = 0;
    const { store, file } = fixture(t, { now: () => now, random: () => 0 });
    store.enqueue('a', 'telegram', {}); store.enqueue('b', 'telegram', {});
    let calls = 0;
    await store.processOne(async () => null, async () => {
        calls++; throw deliveryError('telegram_429', 'retry', 30000);
    });
    const restart = new Store(file, { now: () => now });
    t.after(() => restart.close());
    assert.equal(await restart.processOne(async () => null, async () => calls++), false);
    now = 30000;
    await restart.processOne(async () => null, async () => { calls++; return {}; });
    assert.equal(calls, 2);
});

test('state CLI requires explicit baseline, refuses reset, status prints aggregates only', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ggsel-cli-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'state.sqlite'), baseline = path.join(dir, 'baseline.json');
    fs.writeFileSync(baseline, JSON.stringify({ sale: 10, telegramOffset: 2, messages: { 7: 1 } }));
    const env = { ...process.env, GGSEL_STATE_FILE: file };
    const run = args => spawnSync(process.execPath, ['delivery-state.js', ...args], {
        cwd: path.join(__dirname, '..'), env, encoding: 'utf8' });
    assert.equal(run(['init', baseline]).status, 0);
    assert.notEqual(run(['init', baseline]).status, 0);
    const store = new Store(file);
    store.enqueue('private-key', 'telegram', { text: 'private-fixture-text', chatId: 'private-recipient' });
    store.close();
    const status = run(['status']);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout)[0].state, 'pending');
    assert.doesNotMatch(status.stdout, /private/);
});

test('safe pre-connect and expired token are retryable', async () => {
    for (const [code, expected] of [['ENOTFOUND', 'retry'], [401, 'retry']]) {
        let calls = 0;
        const api = load('GGSel.js', { request: (options, cb) => {
            calls++; assert.equal(options.followRedirect, false);
            if (typeof code === 'string') cb(Object.assign(new Error(code), { code }));
            else cb(null, { statusCode: code, headers: {} }, {});
        } });
        await assert.rejects(api.sendChatMessage('mock', 1, 'fixture reply'), e => e.deliveryOutcome === expected);
        assert.equal(calls, 1);
    }
});


test('invalid reply is rejected before touching the transport', async () => {
    const api = load('GGSel.js', { request: () => assert.fail('must not send') });
    await assert.rejects(api.sendChatMessage('mock', 1, ''), e => e.deliveryOutcome === 'dead');
});

test('health recovery requires delivered incident and sustained success; flaps/restart reset it', async t => {
    const { store, file } = fixture(t);
    const Monitor = load('GGSelChatMonitor.js', { './GGSel': {} });
    const options = { store, healthAlertThreshold: 3,
        onHealthAlert: async d => store.enqueue(d.deliveryKey, 'telegram', {}),
        onHealthRecovery: async d => store.enqueue(d.deliveryKey, 'telegram', {}) };
    let monitor = new Monitor(options);
    monitor.consecutivePollFailures = 3;
    await monitor.notifyHealthFailure(new Error('HTTP 502'));
    const incident = store.get('health');
    const alert = incident.incident.alerts[0];
    for (let i = 0; i < 3; i++) await monitor.notifyHealthRecoveryIfNeeded();
    assert.equal(store.get('health').incident.recoveryKey, undefined); // Queued is not delivered.
    store.db.prepare("UPDATE delivery SET state='sent',receipt=? WHERE key=?").run('{"messageId":1}', alert);
    await monitor.notifyHealthFailure(new Error('ESOCKETTIMEDOUT'));
    await monitor.notifyHealthRecoveryIfNeeded();
    await monitor.notifyHealthRecoveryIfNeeded();
    assert.equal(store.get('health').incident.recoveryKey, undefined);
    monitor = new Monitor(options); // Restart cannot reuse earlier successful samples.
    await monitor.notifyHealthRecoveryIfNeeded();
    assert.equal(store.get('health').incident.recoveryKey, undefined);
    await monitor.notifyHealthRecoveryIfNeeded();
    await monitor.notifyHealthRecoveryIfNeeded();
    const recovery = store.get('health').incident.recoveryKey;
    assert.equal(store.deliveryState(recovery), 'pending');
    await monitor.notifyHealthFailure(new Error('HTTP 502'));
    assert.equal(store.deliveryState(recovery), 'dead');
    assert.equal(store.get('health').incident.recoveryKey, null);
    for (let i = 0; i < 3; i++) await monitor.notifyHealthRecoveryIfNeeded();
    const nextRecovery = store.get('health').incident.recoveryKey;
    assert.notEqual(nextRecovery, recovery);
    store.db.prepare("UPDATE delivery SET state='sent' WHERE key=?").run(nextRecovery);
    await monitor.notifyHealthRecoveryIfNeeded();
    assert.equal(store.get('health').incident, null);
    for (let i = 0; i < 5; i++) await monitor.notifyHealthRecoveryIfNeeded();
    assert.equal(store.get('health').incident, null);
    // A failed/ambiguous alert cannot justify a Recovered notice.
    incident.lastAlertAt = 0;
    store.set('health', { lastAlertAt: 0, incident: null });
    monitor.consecutivePollFailures = 3;
    await monitor.notifyHealthFailure(new Error('HTTP 502'));
    const unknown = store.get('health').incident.alerts[0];
    store.db.prepare("UPDATE delivery SET state='ambiguous' WHERE key=?").run(unknown);
    for (let i = 0; i < 4; i++) await monitor.notifyHealthRecoveryIfNeeded();
    assert.equal(store.get('health').incident, null);
    // A continuing outage still gets a reminder after the existing cooldown.
    const h = store.get('health'); h.lastAlertAt = 0; store.set('health', h);
    await monitor.notifyHealthFailure(new Error('HTTP 502'));
    assert.equal(store.get('health').incident.alerts.length, 1);
});

test('long Telegram notifications split atomically without losing content or checkpoint', async t => {
    const { store } = fixture(t);
    const Notifier = load('TelegramNotifier.js', { axios: {} });
    const notifier = new Notifier('mock', 'fixture', false, store);
    const text = '<b>Header</b>\n' + 'fixture &lt;tag&gt; 😀 '.repeat(1000);
    await notifier.sendMessage(text, { deliveryKey: 'long', checkpoint: { key: 'message:7', value: 300 } });
    const rows = store.db.prepare('SELECT key,payload FROM delivery ORDER BY CAST(substr(key,6) AS INTEGER)').all();
    const payloads = rows.map(row => JSON.parse(row.payload));
    assert.ok(payloads.length > 1);
    assert.ok(payloads.every(p => p.text.length <= 4096 && p.options.parseMode === null));
    assert.equal(payloads.map(p => p.text).join(''), 'Header\n' + 'fixture <tag> 😀 '.repeat(1000));
    assert.equal(store.get('message:7'), 300);
    await notifier.sendMessage(text, { deliveryKey: 'long', checkpoint: { key: 'message:7', value: 300 } });
    assert.equal(store.summary()[0].count, rows.length);
});

test('failed sale scan and one broken chat do not block another chat', async t => {
    const { store } = fixture(t);
    store.set('message:2', 1);
    const Monitor = load('GGSelChatMonitor.js', { './GGSel': { getToken: async () => 'mock' } });
    const monitor = new Monitor({ store, onNewMessage: async (chat,n,messages) =>
        store.enqueue('messages:2', 'telegram', {}, { key: 'message:2', value: 2 }) });
    monitor.isRunning = true;
    monitor.checkNewOrders = async () => { throw new Error('sales_history_gap'); };
    monitor.fetchChats = async () => ({ cnt_pages: 1, items: [{id_i:1}, {id_i:2}] });
    monitor.fetchMessages = async (token,chat) => { if (chat === 1) throw new Error('HTTP 403'); return [{ id:2, buyer:true }]; };
    monitor.fetchProduct = async () => null;
    monitor.getChatBuyerEmail = async () => null;
    await monitor.poll();
    assert.equal(store.get('message:2'), 2);
    assert.equal(monitor.consecutivePollFailures, 1);
});

test('SQLite writer contention waits for existing transaction', async t => {
    const { store, file } = fixture(t);
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', `
        const {DatabaseSync}=require('node:sqlite');
        const db=new DatabaseSync(process.argv[1]);
        db.exec('BEGIN IMMEDIATE'); process.stdout.write('locked');
        setTimeout(()=>{db.exec('COMMIT');db.close()},300);
    `, file]);
    await new Promise((resolve,reject) => { child.stdout.once('data',resolve); child.once('error',reject); });
    store.enqueue('contention', 'telegram', {});
    assert.equal(store.deliveryState('contention'), 'pending');
    await new Promise(resolve => child.once('exit',resolve));
});

test('revived chat outside baseline only captures messages after cutover', async t => {
    const { store } = fixture(t);
    store.set('captureStartedAt', Date.parse('2026-10-11T10:00:00Z'));
    const Monitor = load('GGSelChatMonitor.js', { './GGSel': { getToken: async () => 'mock' } });
    const captured = [];
    const monitor = new Monitor({ store,
        onNewChat: () => assert.fail('old chat must not be called new'),
        onNewMessage: async (chat,n,messages) => {
            captured.push(...messages.map(m => m.id));
            store.advance(`message:${chat.id_i}`, Math.max(...messages.map(m => m.id)));
        } });
    monitor.isRunning = true;
    monitor.checkNewOrders = async () => 0;
    monitor.fetchChats = async () => ({ cnt_pages:1, items:[{id_i:7}] });
    monitor.fetchProduct = async () => 'Fixture'; monitor.getChatBuyerEmail = async () => null;
    let pages=0;
    monitor.fetchMessages = async () => { pages++; return [
        ...Array.from({length:99},(_,i)=>({id:i+1,date_written:'2026-10-10T10:00:00Z'})),
        {id:100,date_written:'2026-10-11T10:00:01Z'}]; };
    await monitor.poll(); await monitor.poll();
    assert.deepEqual(captured,[100]);
    assert.equal(pages,2); // One page per poll; old history is never walked.
    assert.equal(store.get('message:7'),100);
    monitor.fetchMessages=async()=>[{id:101}];
    await monitor.poll();
    assert.equal(monitor.consecutivePollFailures,0);
    assert.deepEqual(captured,[100,101]);
    assert.equal(store.get('message:7'),101);
});

test('reused live PID cannot retain an old delivery or poll lease', async t => {
    const { store, file } = fixture(t, { processStart: () => 'old-start' });
    store.enqueue('before','telegram',{}); store.enqueue('after','telegram',{});
    const lease=store.acquire('poll'); assert.ok(lease);
    store.claim();
    store.db.prepare("UPDATE delivery SET state='sending' WHERE key='before'").run();
    store.claim();
    const restart=new Store(file,{alive:()=>true,processStart:()=> 'new-start'});
    t.after(()=>restart.close());
    assert.ok(restart.acquire('poll'));
    assert.equal(restart.claim().key,'after');
    assert.equal(restart.deliveryState('before'),'ambiguous');
});

test('uncertain or rejected Telegram notification warns owner once without resending', async t => {
    const {store,file}=fixture(t);
    for(const outcome of ['ambiguous','dead']) {
        store.enqueue(outcome,'telegram',{chatId:'owner',text:'private fixture',options:{}});
        await store.processOne(async()=>null,async()=>{throw deliveryError('fixture',outcome);});
        assert.equal(store.deliveryState(outcome),outcome);
        const warning=store.db.prepare('SELECT payload FROM delivery WHERE key=?').get(`fail:${outcome}`);
        assert.equal(JSON.parse(warning.payload).chatId,'owner');
        assert.doesNotMatch(JSON.parse(warning.payload).text,/private fixture/);
        await store.processOne(async()=>null,async row=>{
            assert.equal(row.key,`fail:${outcome}`); throw deliveryError('fixture','ambiguous');
        });
        assert.equal(store.db.prepare("SELECT count(*) n FROM delivery WHERE key LIKE 'fail:fail:%'").get().n,0);
    }
    store.enqueue('restart','telegram',{chatId:'owner',options:{}}); store.claim();
    store.db.prepare("UPDATE delivery SET state='sending',owner=-1 WHERE key='restart'").run();
    const restart=new Store(file); t.after(()=>restart.close()); restart.claim();
    assert.equal(restart.deliveryState('restart'),'ambiguous');
    assert.equal(restart.db.prepare("SELECT count(*) n FROM delivery WHERE key='fail:restart'").get().n,1);
});

test('a single unread message in an old chat is delivered once without a new-chat alert', async t => {
    const { store } = fixture(t);
    store.set('captureStartedAt', Date.parse('2026-12-06T06:00:00Z'));
    const older = { id: 10, date_written: '2026-12-06T08:59:59+03:00' };
    const fresh = { id: 11, date_written: '2026-12-06T09:00:01+03:00' };
    const modes = [];
    const api = {
        getToken: async () => 'mock',
        makeRequestWithRetry: async ({ url }) => {
            const unread = new URL(url).searchParams.has('newer');
            modes.push(unread);
            return { body: unread ? [fresh] : [fresh, older] };
        }
    };
    const events = [];
    const Monitor = load('GGSelChatMonitor.js', { './GGSel': api });
    const monitor = new Monitor({ store,
        onNewChat: () => events.push('chat'),
        onNewMessage: (_chat, _count, rows) => events.push(...rows.map(row => row.id))
    });
    monitor.isRunning = true;
    monitor.checkNewOrders = async () => 0;
    monitor.fetchChats = async () => ({ items: [{ id_i: 7 }] });
    monitor.fetchProduct = monitor.getChatBuyerEmail = async () => null;
    await monitor.poll();
    await monitor.poll();
    assert.deepEqual(events, [11]);
    assert.deepEqual(modes, [false, true]);
});

test('GGSEL empty unread page with cnt_pages=999 finishes after one request', async () => {
    const Monitor = load('GGSelChatMonitor.js', { './GGSel': { getToken: async () => 'mock' } });
    const monitor = new Monitor();
    monitor.isRunning = true;
    monitor.checkNewOrders = async () => 0;
    let requests = 0;
    monitor.fetchChats = async () => {
        if (++requests > 1) throw new Error('unexpected request');
        return { cnt_pages: 999, items: [] };
    };
    await monitor.poll();
    assert.equal(requests, 1);
    assert.equal(monitor.consecutivePollFailures, 0);
});
