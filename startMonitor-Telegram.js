const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '.env') });
const GGSelChatMonitor = require('./GGSelChatMonitor');
const TelegramNotifier = require('./TelegramNotifier');
const { getToken, sendChatMessage } = require('./GGSel');
const DeliveryStore = require('./DeliveryStore');
const store = new DeliveryStore(process.env.GGSEL_STATE_FILE || path.join(__dirname, '.state', 'delivery.sqlite'));
if (store.get('sale') === null || store.get('captureStartedAt') === null) throw new Error('Missing durable baseline; see README.md');

// Check debug mode
const DEBUG_MODE = process.env.DEBUG_MODE === 'true';
const SEND_STARTUP_TEST_MESSAGE = process.env.SEND_STARTUP_TEST_MESSAGE === 'true';
const TELEGRAM_REPLY_POLL_INTERVAL_MS = parseInt(process.env.TELEGRAM_REPLY_POLL_INTERVAL_MS || '5000', 10);
const ENABLE_TELEGRAM_REPLIES = process.env.ENABLE_TELEGRAM_REPLIES === 'true';
const TELEGRAM_ALLOWED_USER_ID = process.env.TELEGRAM_ALLOWED_USER_ID || '';
const TELEGRAM_REPLY_ARM_WINDOW_MS = parseInt(process.env.TELEGRAM_REPLY_ARM_WINDOW_MS || String(60 * 1000), 10);

function logWithTimestamp(method, args) {
    const timestamp = new Date().toISOString();
    console[method](`[${timestamp}]`, ...args);
}

// Create a conditional logger
const logger = {
    log: (...args) => DEBUG_MODE && logWithTimestamp('log', args),
    error: (...args) => logWithTimestamp('error', args), // Always show errors
    warn: (...args) => DEBUG_MODE && logWithTimestamp('warn', args),
    info: (...args) => DEBUG_MODE && logWithTimestamp('info', args)
};


let telegramReplyOffset = store.get("telegramOffset");
if (telegramReplyOffset === null) throw new Error("Missing Telegram baseline; see README.md");
let telegramReplyLoopRunning = false;
let replyNotBefore = 0;
let replyReadFailures = 0;
let telegramReplyArmedUntil = store.get("armUntil") || 0;

function extractInvoiceIdFromText(text = '') {
    const match = String(text).match(/(?:Order Number|Invoice ID):\s*(\d+)/i);
    return match ? parseInt(match[1], 10) : null;
}

function parseTelegramReplyCommand(text = '') {
    const match = String(text).trim().match(/^\/reply\s+(\d+)\s+([\s\S]+)$/i);
    if (!match) {
        return null;
    }

    return {
        invoiceId: parseInt(match[1], 10),
        message: match[2].trim()
    };
}


function getTelegramUserId(message) {
    return String(message?.from?.id || '');
}

function isAuthorizedTelegramUser(message) {
    if (!TELEGRAM_ALLOWED_USER_ID) {
        return false;
    }
    return getTelegramUserId(message) === String(TELEGRAM_ALLOWED_USER_ID);
}

function armReplies() {
    telegramReplyArmedUntil = Date.now() + TELEGRAM_REPLY_ARM_WINDOW_MS;
    store.set("armUntil", telegramReplyArmedUntil);
}

function isReplyWindowArmed() {
    return Date.now() < (store.get("armUntil") || 0);
}

function getReplyWindowSecondsLeft() {
    return Math.max(0, Math.ceil((telegramReplyArmedUntil - Date.now()) / 1000));
}

function extractReplyContext(message) {
    if (!message) {
        return null;
    }

    const command = parseTelegramReplyCommand(message.text || '');
    if (command) {
        return command;
    }

    const repliedText = message.reply_to_message?.text || message.reply_to_message?.caption || '';
    const invoiceId = extractInvoiceIdFromText(repliedText);
    const replyMessage = String(message.text || '').trim();
    if (!invoiceId || !replyMessage) {
        return null;
    }

    return {
        invoiceId,
        message: replyMessage
    };
}

async function handleTelegramReplyMessage(message, updateId) {
    if (!telegram || !message || !message.text) {
        return;
    }

    if (String(message.chat?.id) != String(process.env.TELEGRAM_CHAT_ID)) {
        return;
    }

    if (message.from?.is_bot) {
        return;
    }

    const text = String(message.text || '').trim();

    if (/^\/whoami$/i.test(text)) {
        await telegram.sendMessage(`🪪 Your Telegram user id: <code>${getTelegramUserId(message)}</code>`, { silent: true, parseMode: 'HTML' });
        return;
    }

    if (!TELEGRAM_ALLOWED_USER_ID) {
        await telegram.sendMessage('🔒 Replies disabled: set TELEGRAM_ALLOWED_USER_ID in .env, then restart monitor. Send /whoami to get your id.', { silent: true });
        return;
    }

    if (!isAuthorizedTelegramUser(message)) {
        logger.warn(`Blocked Telegram reply attempt from unauthorized user ${getTelegramUserId(message)}`);
        return;
    }

    if (/^\/arm-reply$/i.test(text)) {
        armReplies();
        await telegram.sendMessage(`🟢 Reply mode armed for ${Math.ceil(TELEGRAM_REPLY_ARM_WINDOW_MS / 1000)}s`, { silent: true });
        return;
    }

    if (store.db.prepare("SELECT 1 FROM delivery WHERE key=?").get(`reply:${updateId}`)) return;
    const context = extractReplyContext(message);
    if (!context) {
        return;
    }

    if (!isReplyWindowArmed()) {
        await telegram.sendMessage('🔒 Reply mode is not armed. Send /arm-reply first.', { silent: true });
        return;
    }

    store.enqueue(`reply:${updateId}`, 'ggsel', { invoiceId: context.invoiceId,
        message: context.message, ackChatId: process.env.TELEGRAM_CHAT_ID },
        { key: 'telegramOffset', value: updateId + 1 });
    telegramReplyArmedUntil = 0;
}

async function initializeTelegramReplyOffset() {
    if (!telegram || !ENABLE_TELEGRAM_REPLIES) {
        return;
    }

    telegramReplyOffset = store.get('telegramOffset');
}

async function pollTelegramReplies() {
    if (!telegram || !ENABLE_TELEGRAM_REPLIES || telegramReplyLoopRunning || Date.now() < replyNotBefore) {
        return;
    }

    const lease = store.acquire("telegramPollOwner");
    if (!lease) return;
    telegramReplyLoopRunning = true;
    try {
        const updates = await telegram.getUpdates(telegramReplyOffset, 0);
        replyReadFailures = 0;
        for (const update of updates) {
            if (update.message) {
                try {
                    await telegram.withEvent(`update:${update.update_id}`, () => handleTelegramReplyMessage(update.message, update.update_id));
                } catch (error) {
                    logger.error('❌ Failed to process Telegram reply:', error.message);
                    throw error;
                }
            }
            store.advance('telegramOffset', update.update_id + 1);
            telegramReplyOffset = store.get('telegramOffset');
        }
    } catch (error) {
        replyReadFailures += 1;
        const policy = require("./RetryPolicy");
        replyNotBefore = Date.now() + policy.retryDelay(Math.min(replyReadFailures, 4), policy.retryAfter(error.response?.data?.parameters?.retry_after || error.response?.headers?.["retry-after"]));
        logger.error("Telegram reply polling failed");
    } finally {
        store.release("telegramPollOwner", lease);
        telegramReplyLoopRunning = false;
    }
}

function startTelegramReplyLoop() {
    if (!telegram || !ENABLE_TELEGRAM_REPLIES) {
        return;
    }

    setInterval(() => {
        pollTelegramReplies().catch((error) => {
            logger.error('❌ Telegram reply loop error:', error.message);
        });
    }, TELEGRAM_REPLY_POLL_INTERVAL_MS);
}

// Utility function to format dates in GMT+3
function formatDateGMT3(dateString) {
    if (!dateString) return 'N/A';

    try {
        const date = new Date(dateString);
        return date.toLocaleString('en-US', {
            timeZone: 'Europe/Istanbul',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        });
    } catch (error) {
        return dateString;
    }
}

logger.log('╔'.repeat(80));
logger.log('🚀 GGSEL MONITOR WITH TELEGRAM NOTIFICATIONS');
logger.log('╔'.repeat(80));
logger.log('');

// Initialize Telegram notifier
let telegram = null;
try {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;

    if (!botToken || !chatId) {
        logger.log('⚠️  Telegram not configured - notifications disabled');
        logger.log('💡 To enable Telegram notifications:');
        logger.log('   1. Add TELEGRAM_BOT_TOKEN to your .env file');
        logger.log('   2. Add TELEGRAM_CHAT_ID to your .env file');
        logger.log('');
    } else {
        telegram = new TelegramNotifier(botToken, chatId, DEBUG_MODE, store);
        logger.log('📱 Telegram notifier initialized');
        logger.log('');
    }
} catch (error) {
    logger.error('❌ Telegram initialization failed:', error.message);
    logger.log('📋 Monitor will continue without Telegram notifications');
    logger.log('');
}

logger.log('📋 Features:');
logger.log('   ✅ Detects NEW ORDERS');
logger.log('   ✅ Detects new chats');
logger.log('   ✅ Detects new messages');
logger.log('   ✅ Show message content');
logger.log('   ✅ Detects PUSH notifications (from .com)');
if (telegram) {
    logger.log('   ✅ Sends Telegram notifications');
}
logger.log('');
logger.log('╔'.repeat(80));
logger.log('');

const monitor = new GGSelChatMonitor({
    store,
    debugMode: DEBUG_MODE, // Pass debug mode to monitor
    healthAlertThreshold: parseInt(process.env.HEALTH_ALERT_THRESHOLD || '3', 10),
    healthAlertCooldownMs: parseInt(process.env.HEALTH_ALERT_COOLDOWN_MS || String(30 * 60 * 1000), 10),


    // =============================================
    // 🛒 NEW ORDER HANDLER
    // =============================================
    onNewOrder: async (sale) => {
        const formattedDate = formatDateGMT3(sale.date);

        // Console output (only in debug mode)
        logger.log('\n🎉🛒 NEW ORDER RECEIVED! 🛒🎉');
        logger.log('═'.repeat(80));
        logger.log(`🆔 Invoice ID: ${sale.invoice_id}`);
        logger.log(`📦 Product: ${sale.product.name}`);
        if (sale.buyer_email) {
            logger.log(`📧 Buyer Email: ${sale.buyer_email}`);
        }
        logger.log(`💰 USD: $${sale.product.price_usd} | EUR: €${sale.product.price_eur} | RUB: ₽${sale.product.price_rub}`);
        logger.log(`📅 Date: ${formattedDate} (GMT+3)`);
        logger.log('═'.repeat(80));

        // Send to Telegram (always, regardless of debug mode)
        if (telegram) {
            try {
                await telegram.notifyNewOrder(sale);
            } catch (error) {
                logger.error('Failed to persist Telegram notification');
                throw error;
            }
        }
    },

    // =============================================
    // 💬 NEW CHAT HANDLER
    // =============================================
    onNewChat: async (chat, productName) => {
        // Console output (only in debug mode)
        logger.log('\n💬 NEW CHAT CREATED!');
        logger.log('═'.repeat(80));
        logger.log(`🆔 Order Number: ${chat.id_i}`);
        logger.log(`📦 Product: ${productName || `ID: ${chat.product}`}`);
        logger.log(`📧 Customer: ${chat.email}`);
        logger.log('═'.repeat(80));

        // Send to Telegram (always, regardless of debug mode)
        if (telegram) {
            try {
                await telegram.notifyNewChat(chat, productName);
            } catch (error) {
                logger.error('Failed to persist Telegram notification');
                throw error;
            }
        }
    },

    // =============================================
    // 📨 NEW MESSAGE HANDLER
    // =============================================
    onNewMessage: async (chat, newMessageCount, messages, productName) => {
        // Console output (only in debug mode)
        logger.log('\n📨 NEW MESSAGE(S) RECEIVED!');
        logger.log('═'.repeat(80));
        logger.log(`🆔 Order Number: ${chat.id_i}`);
        logger.log(`📦 Product: ${productName || `ID: ${chat.product}`}`);
        logger.log(`📧 Customer: ${chat.email}`);
        logger.log(`📊 New Messages: +${newMessageCount}`);

        if (messages && messages.length > 0) {
            logger.log('\n📝 Messages:');
            messages.forEach((msg, index) => {
                const sender = msg.buyer ? '👤 Customer' : '🏢 You';
                logger.log(`   ${index + 1}. ${sender}: "${msg.message}"`);
            });
        }
        logger.log('═'.repeat(80));

        // Send to Telegram (always, regardless of debug mode)
        if (telegram) {
            try {
                await telegram.notifyNewMessage(chat, newMessageCount, messages, productName);
            } catch (error) {
                logger.error('Failed to persist Telegram notification');
                throw error;
            }
        }
    },

    // =============================================
    // 🔔 NEW NOTIFICATION HANDLER
    // =============================================
    onNewNotification: async (notification) => {
        // Console output
        logger.log('\n🔔 NEW PUSH NOTIFICATION!');
        logger.log('═'.repeat(80));
        logger.log(`Title: ${notification.title}`);
        logger.log(`Message: ${notification.message}`);
        logger.log('═'.repeat(80));

        // Send to Telegram
        if (telegram) {
            try {
                await telegram.notifyPush(notification);
            } catch (error) {
                logger.error('Failed to persist Telegram notification');
                throw error;
            }
        }
    }
});

async function drainDeliveries() {
    const lease = store.acquire("deliveryWorkerOwner");
    if (!lease) return;
    try {
    while (await store.processOne(async row => {
        if (row.kind !== 'ggsel') return null;
        try { return await getToken(); }
        catch (e) { e.deliveryOutcome = e.deliveryOutcome === 'dead' ? 'dead' : 'retry'; throw e; }
    }, async (row, token) => row.kind === 'ggsel'
        ? sendChatMessage(token, row.payload.invoiceId, row.payload.message)
        : telegram.sendNow(row.payload))) {}
    } finally { store.release("deliveryWorkerOwner", lease); }
    const summary = JSON.stringify(store.summary());
    if (summary !== drainDeliveries.lastSummary) {
        logger.error("Delivery queue:", summary);
        drainDeliveries.lastSummary = summary;
    }
}

if (require.main === module) {
// Start the monitor
(async () => {
    // Test Telegram connection if configured
    if (telegram) {
        logger.log('Testing Telegram connection\n');
        const connected = await telegram.testConnection();

        if (!connected) {
            logger.error('❌ Telegram connection test failed; monitor will still start.');
        } else if (SEND_STARTUP_TEST_MESSAGE) {
            logger.log('\nSending startup test message because SEND_STARTUP_TEST_MESSAGE=true...');
            try {
                await telegram.sendTestMessage();
                logger.log('✅ Startup test message sent! Check your Telegram!\n');
            } catch (error) {
                logger.error('❌ Failed to send startup test message:', error.message);
            }
        }
        logger.log('');
    }

    if (!telegram) throw new Error('Telegram configuration is required');
    setInterval(() => drainDeliveries().catch(() => logger.error('delivery_worker_failed')), TELEGRAM_REPLY_POLL_INTERVAL_MS);
    await initializeTelegramReplyOffset();
    startTelegramReplyLoop();

    // Start monitoring
    await monitor.start();

    // Show initial message even in non-debug mode
    if (!DEBUG_MODE) {
        console.log('🚀 GGSel Monitor started in SILENT MODE');
        console.log('📱 Telegram notifications:', telegram ? 'ENABLED' : 'DISABLED');
        console.log('🔇 Console output disabled. Set DEBUG_MODE=true in .env to enable console logs.');
        console.log('💡 Press Ctrl+C to stop\n');
    }
})().catch(() => { logger.error("monitor_start_failed"); process.exit(1); });

// Show statistics every minute (only in debug mode)
if (DEBUG_MODE) {
    setInterval(() => {
        const stats = monitor.getStats();
        const time = new Date().toLocaleTimeString();
        const telegramStatus = telegram ? '📱 ON' : '📱 OFF';
        logger.log(`\n📊 [${time}] ${telegramStatus} | Chats: ${stats.totalChats} | Invoices cached: ${stats.cachedInvoices} | Last invoice: ${stats.lastSaleInvoiceId}`);
    }, 60000);
}

// Graceful shutdown
process.on('SIGINT', () => {
    // Always show shutdown message, regardless of debug mode
    console.log('\n\n╔'.repeat(80));
    console.log('🛑 SHUTTING DOWN');
    console.log('╔'.repeat(80));

    const stats = monitor.getStats();
    console.log(`\n📊 Final Statistics:`);
    console.log(`   Last Sale Invoice: ${stats.lastSaleInvoiceId}`);
    console.log(`   Total Chats: ${stats.totalChats}`);
    console.log(`   Invoices Cached: ${stats.cachedInvoices}`);
    console.log(`   Products Cached: ${stats.cachedProducts}`);
    console.log(`   Telegram: ${telegram ? 'Enabled' : 'Disabled'}`);
    console.log(`   Debug Mode: ${DEBUG_MODE ? 'ON' : 'OFF'}`);
    console.log('');

    monitor.stop();
    console.log('✅ Monitor stopped successfully');
    console.log('👋 Goodbye!\n');
    process.exit(0);
});

logger.log('💡 TIP: Press Ctrl+C to stop the monitor\n');
logger.log('⏳ Initializing...\n');

process.stdin.resume();

}
module.exports = { handleTelegramReplyMessage, pollTelegramReplies, drainDeliveries, store, monitor };
