// Local state maintenance only. This script imports no network/client modules.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const filename = process.env.GGSEL_STATE_FILE || path.join(__dirname, '.state', 'delivery.sqlite');
const command = process.argv[2] || 'status';
if (command === 'status') {
    const db = new DatabaseSync(filename, { readOnly: true });
    db.exec('PRAGMA busy_timeout=5000');
    console.log(JSON.stringify(db.prepare(`SELECT state,count(*) AS count,
        min(created_at) AS oldest_at,max(attempts) AS attempts FROM delivery GROUP BY state`).all()));
    db.close();
} else if (command === 'init' && process.argv[3]) {
    const baseline = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
    const valid = x => Number.isSafeInteger(x) && x >= 0;
    if (!valid(baseline.sale) || !valid(baseline.telegramOffset) || !baseline.messages ||
        Object.entries(baseline.messages).some(([k,v]) => !/^\d+$/.test(k) || !valid(v))) {
        throw new Error('Expected approved sale, telegramOffset and messages cursors');
    }
    const Store = require('./DeliveryStore');
    const store = new Store(filename);
    try {
        store.transaction(() => {
            if (store.db.prepare('SELECT count(*) AS n FROM checkpoint').get().n ||
                store.db.prepare('SELECT count(*) AS n FROM delivery').get().n) throw new Error('State already exists; refusing reset');
            store.set('captureStartedAt', Date.now());
            store.set('sale', baseline.sale);
            store.set('telegramOffset', baseline.telegramOffset);
            for (const [chat,id] of Object.entries(baseline.messages)) store.set(`message:${chat}`, id);
        });
        console.log('Baseline initialized; no network calls or messages');
    } finally { store.close(); }
} else {
    throw new Error('Usage: node delivery-state.js status | init <approved-local-baseline.json>');
}
