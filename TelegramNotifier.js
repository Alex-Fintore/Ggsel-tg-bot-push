require('dotenv').config();
const axios = require('axios');

class TelegramNotifier {
    constructor(botToken, chatId, debugMode, store) {
        if (!botToken) {
            throw new Error('Telegram bot token is required! Set TELEGRAM_BOT_TOKEN in .env');
        }
        if (!chatId) {
            throw new Error('Telegram chat ID is required! Set TELEGRAM_CHAT_ID in .env');
        }

        this.store = store;
        this.eventContext = new (require("node:async_hooks").AsyncLocalStorage)();
        this.botToken = botToken;
        this.chatId = chatId;
        this.apiUrl = `https://api.telegram.org/bot${botToken}`;

        // Set debug mode (can be passed in constructor or from env)
        this.debugMode = debugMode !== undefined ? debugMode : (process.env.DEBUG_MODE === 'true');

        this.logWithTimestamp = (method, args) => {
            const timestamp = new Date().toISOString();
            console[method](`[${timestamp}]`, ...args);
        };

        // Create logger for this instance
        this.logger = {
            log: (...args) => this.debugMode && this.logWithTimestamp('log', args),
            error: (...args) => this.logWithTimestamp('error', args), // Always show errors
            warn: (...args) => this.debugMode && this.logWithTimestamp('warn', args),
            info: (...args) => this.debugMode && this.logWithTimestamp('info', args)
        };
    }

    // Format date to GMT+3 (Istanbul time)
    formatDateGMT3(dateString) {
        if (!dateString) return 'N/A';

        try {
            const date = new Date(dateString);
            // Format in Istanbul timezone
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

    // Send a message to Telegram
    withEvent(key, fn) {
        return this.eventContext.run({ key, index: 0 }, fn);
    }

    async sendMessage(text, options = {}) {
        if (!this.store) throw new Error('Durable delivery store is required');
        const context = this.eventContext.getStore();
        const key = options.deliveryKey || (context ? `${context.key}:${context.index++}` : require('crypto').randomUUID());
        let parts = [text];
        let sendOptions = options;
        if (text.length > 4096) {
            // Telegram limit is 4096 after entity parsing. Long notifications use
            // plain text to avoid splitting HTML tags/entities; content is retained.
            const plain = text.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|#039);/g,
                (_, entity) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#039': "'" })[entity]);
            parts = []; let chunk = '';
            for (const char of plain) {
                if (chunk.length + char.length > 4096) { parts.push(chunk); chunk = ''; }
                chunk += char;
            }
            if (chunk) parts.push(chunk);
            sendOptions = { ...options, parseMode: null };
        }
        this.store.enqueueNotifications(key, parts.map(part => ({
            chatId: this.chatId, text: part, options: sendOptions
        })), options.checkpoint);
        return { queued: true };
    }

    async sendNow(payload) {
        const { retryAfter, deliveryError } = require('./RetryPolicy');
        let response;
        try {
            response = await axios.post(`${this.apiUrl}/sendMessage`, {
                chat_id: payload.chatId, text: payload.text,
                parse_mode: payload.options.parseMode === null ? undefined : (payload.options.parseMode || 'HTML'),
                disable_web_page_preview: payload.options.disablePreview || false,
                disable_notification: payload.options.silent || false
            }, { timeout: 10000, maxRedirects: 0, validateStatus: () => true });
        } catch (error) {
            const beforeSend = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(error.code);
            throw deliveryError(error.code || 'telegram_transport_error', beforeSend ? 'retry' : 'ambiguous');
        }
        const body = response.data;
        if (body?.ok === true && body.result?.message_id) return { messageId: body.result.message_id };
        if (body?.ok === false && response.status === 429) {
            throw deliveryError('telegram_429', 'retry', Math.max(
                retryAfter(body.parameters?.retry_after), retryAfter(response.headers?.['retry-after'])));
        }
        if (body?.ok === false && response.status >= 400 && response.status < 500) {
            throw deliveryError('telegram_rejected', 'dead');
        }
        throw deliveryError('telegram_delivery_unknown', 'ambiguous');
    }

    // Format and send new order notification
    async notifyNewOrder(sale) {
        const formattedDate = this.formatDateGMT3(sale.date);

        let text = `
🎉 <b>NEW ORDER RECEIVED!</b> 🛒

🆔 <b>Invoice ID:</b> ${sale.invoice_id}
🔗 <b>Order Link:</b> <a href="https://seller.ggsel.com/orders/${sale.invoice_id}">Open Order</a>
📦 <b>Product:</b> ${sale.product.name}`;

        if (sale.buyer_email) {
            text += `\n📧 <b>Buyer Email:</b> ${sale.buyer_email}`;
        }

        // Show actual order amount if available, otherwise fallback to product prices
        if (sale.formatted_amount) {
            text += `\n\n💰 <b>Order Amount:</b> ${sale.formatted_amount}`;
        } else if (sale.order_amount && sale.currency_type) {
            text += `\n\n💰 <b>Order Amount:</b> ${sale.order_amount} ${sale.currency_type}`;
        } else {
            text += `

💰 <b>Prices:</b>
   💵 USD: $${sale.product.price_usd}
   💶 EUR: €${sale.product.price_eur}
   💴 RUB: ₽${sale.product.price_rub}${sale.product.price_uah ? `\n   💷 UAH: ₴${sale.product.price_uah}` : ''}`;
        }

        text += `

📅 <b>Date:</b> ${formattedDate} (GMT+3)
        `;

        return await this.sendMessage(text.trim(), { deliveryKey: `order:${sale.invoice_id}`, checkpoint: { key: "sale", value: sale.invoice_id } });
    }

    // Format and send new chat notification
    async notifyNewChat(chat, productName) {
        const formattedDate = this.formatDateGMT3(chat.last_message);

        // Use chat.id for the actual chat ID, not chat.id_i (which is invoice ID)
        const chatId = chat.id || chat.id_i; // Fallback to id_i if id not available

        const text = `
💬 <b>NEW CHAT CREATED</b>

🆔 <b>Order Number:</b> ${chat.id_i}
📦 <b>Product:</b> ${productName || `ID: ${chat.product}`}
📧 <b>Customer:</b> ${chat.email || 'N/A'}

🕐 <b>Last Activity:</b> ${formattedDate} (GMT+3)
        `.trim();

        return await this.sendMessage(text, { deliveryKey: `chat:${chat.id_i}` });
    }

    // Format and send new message notification
    async notifyNewMessage(chat, newMessageCount, messages, productName) {
        // Use chat.id for the actual chat ID, not chat.id_i (which is invoice ID)
        const chatId = chat.id || chat.id_i; // Fallback to id_i if id not available

        let text = `
📨 <b>NEW MESSAGE(S) RECEIVED!</b>

🆔 <b>Order Number:</b> ${chat.id_i}
📦 <b>Product:</b> ${productName || `ID: ${chat.product}`}
📧 <b>Customer:</b> ${chat.email || 'N/A'}
        `.trim();

        // Add message content
        if (messages && messages.length > 0) {
            text += '\n\n━━━━━━━━━━━━━━━━━━━━━\n📝 <b>MESSAGE CONTENT:</b>\n';

            messages.forEach((msg, index) => {
                text += `<i>"${this.escapeHtml(msg.message)}"</i>\n`;

                if (msg.is_file) {
                    text += `📎 Attachment: ${msg.filename}\n`;
                    if (msg.url) {
                        text += `🔗 ${msg.url}\n`;
                    }
                }
            });
        }

        return await this.sendMessage(text, { deliveryKey: `messages:${chat.id_i}:${messages.map(m => m.id).sort((a,b) => a-b).join(",")}`, checkpoint: { key: `message:${chat.id_i}`, value: Math.max(...messages.map(m => m.id)) } });
    }

    // Format and send push notification
    async notifyPush(notification) {
        const title = this.escapeHtml(notification.title || 'Notification');
        const message = this.escapeHtml(notification.message || '');
        const date = this.formatDateGMT3(notification.date_added);

        let text = `
🔔 <b>${title}</b>

${message}

🕐 ${date} (GMT+3)
        `.trim();

        return await this.sendMessage(text);
    }

    async notifyHealthAlert(details = {}) {
        const text = `
⚠️ <b>GGSel Monitor Network Alert</b>

🧮 <b>Consecutive failures:</b> ${details.consecutiveFailures || 'N/A'}
🧩 <b>Context:</b> ${this.escapeHtml(details.context || 'poll')}
❌ <b>Error:</b> ${this.escapeHtml(details.error || 'unknown')}
🕐 <b>Last success:</b> ${this.escapeHtml(details.lastSuccessAt || 'unknown')}
        `.trim();

        return await this.sendMessage(text, { silent: false, deliveryKey: details.deliveryKey });
    }

    async notifyHealthRecovery(details = {}) {
        const text = `
✅ <b>GGSel Monitor Recovered</b>

🧮 <b>Recovered after failures:</b> ${details.consecutiveFailures || 'N/A'}
🧩 <b>Context:</b> ${this.escapeHtml(details.context || 'poll')}
🕐 <b>Recovered at:</b> ${this.escapeHtml(details.recoveredAt || new Date().toISOString())}
        `.trim();

        return await this.sendMessage(text, { silent: true, deliveryKey: details.deliveryKey });
    }

    // Escape HTML special characters
    escapeHtml(text) {
        if (!text) return '';
        return text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }


    async getUpdates(offset = 0, timeout = 0) {
        try {
            const response = await axios.get(`${this.apiUrl}/getUpdates`, {
                params: {
                    offset,
                    timeout
                },
                timeout: Math.max(10000, (timeout + 5) * 1000)
            });

            return response.data?.result || [];
        } catch (error) {
            this.logger.error('Failed to fetch Telegram updates:', error.response?.data || error.message);
            throw error;
        }
    }

    // Test the connection
    async testConnection() {
        try {
            const response = await axios.get(`${this.apiUrl}/getMe`, { timeout: 10000 });
            this.logger.log('✅ Telegram bot connected successfully!');
            this.logger.log(`   Bot name: ${response.data.result.first_name}`);
            this.logger.log(`   Bot username: @${response.data.result.username}`);
            return true;
        } catch (error) {
            this.logger.error('❌ Failed to connect to Telegram bot:', error.response?.data || error.message);
            return false;
        }
    }

    // Send a test message
    async sendTestMessage() {
        const text = `
🤖 <b>GGSel Monitor Connected!</b>

✅ Your Telegram notifications are working!
📱 You will receive alerts for:
   • New orders 🛒
   • New chats 💬
   • New messages 📨
   • Push notifications 🔔

🕐 Started: ${new Date().toLocaleString()}
🔇 Debug Mode: ${this.debugMode ? 'ON' : 'OFF'}
        `.trim();

        return await this.sendMessage(text);
    }
}

module.exports = TelegramNotifier;

// Test the module if run directly
if (require.main === module) {
    (async () => {
        try {
            const botToken = process.env.TELEGRAM_BOT_TOKEN;
            const chatId = process.env.TELEGRAM_CHAT_ID;
            const debugMode = process.env.DEBUG_MODE === 'true';

            // Create logger for standalone execution
            const logger = {
                log: (...args) => debugMode && console.log(...args),
                error: (...args) => console.error(...args)
            };

            if (!botToken || !chatId) {
                console.error('❌ Error: TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set in .env file');
                console.error('');
                console.error('📝 Add these to your .env file:');
                console.error('   TELEGRAM_BOT_TOKEN=your_bot_token_here');
                console.error('   TELEGRAM_CHAT_ID=your_chat_id_here');
                console.error('');
                console.error('💡 How to get these:');
                console.error('   1. Create bot: Talk to @BotFather on Telegram');
                console.error('   2. Get chat ID: Send a message to your bot, then visit:');
                console.error('      https://api.telegram.org/bot<YOUR_BOT_TOKEN>/getUpdates');
                process.exit(1);
            }

            const notifier = new TelegramNotifier(botToken, chatId, debugMode);

            logger.log('Testing Telegram connection...\n');

            // Test connection
            const connected = await notifier.testConnection();

            if (connected) {
                logger.log('\nSending test message...');
                await notifier.sendTestMessage();
                console.log('✅ Test message sent successfully!');
                console.log('\n👀 Check your Telegram to see the message!');
                if (!debugMode) {
                    console.log('🔇 Running in SILENT MODE. Set DEBUG_MODE=true in .env to see debug output.');
                }
            }

        } catch (error) {
            console.error('❌ Test failed:', error.message);
            process.exit(1);
        }
    })();
}
