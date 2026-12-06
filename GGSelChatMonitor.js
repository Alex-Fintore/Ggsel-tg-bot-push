const path = require('path');
const { POLL_INTERVAL_MS } = require('./RetryPolicy');
require('dotenv').config({ path: path.resolve(__dirname, '.env') });
const { getToken, makeRequestWithRetry } = require('./GGSel');

class GGSelChatMonitor {
    constructor(options = {}) {
        this.pollingInterval = options.pollingInterval || POLL_INTERVAL_MS;
        this.debugMode = options.debugMode !== undefined ? options.debugMode : (process.env.DEBUG_MODE === 'true');
        this.isRunning = false;
        this.isInitialized = false; // Track if initial load is complete
        this.lastChatCount = 0;
        this.lastMessageCounts = new Map(); // Track message count per chat (if available)
        this.lastMessageIds = new Map(); // Track highest message ID seen per chat
        this.productCache = new Map(); // Cache product names by product ID
        this.invoiceCache = new Map(); // Cache invoice details by invoice ID (order number)
        this.store = options.store;
        this.lastSaleInvoiceId = this.store?.get("sale") ?? null; // Track last sale to detect new orders
        this.pollCounter = 0;
        this.lastPollSuccessAt = null;
        this.consecutivePollFailures = 0;
        this.healthAlertThreshold = options.healthAlertThreshold || 3;
        this.healthAlertCooldownMs = options.healthAlertCooldownMs || 30 * 60 * 1000;
        this.lastHealthAlertAt = 0;
        this.onHealthAlert = options.onHealthAlert || null;
        this.onHealthRecovery = options.onHealthRecovery || null;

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

        this.onNewChat = options.onNewChat || ((chat, productName) => this.defaultNewChatHandler(chat, productName));
        this.onNewMessage = options.onNewMessage || ((chat, newMessageCount, messages, productName) => this.defaultNewMessageHandler(chat, newMessageCount, messages, productName));
        this.onNewOrder = options.onNewOrder || ((sale) => this.defaultNewOrderHandler(sale));
    }

    // Default handlers
    defaultNewOrderHandler(sale) {
        this.logger.log('\n🛒 NEW ORDER RECEIVED!');
        this.logger.log('═'.repeat(70));
        this.logger.log(`🆔 Invoice ID: ${sale.invoice_id}`);
        this.logger.log(`📦 Product: ${sale.product.name}`);
        if (sale.buyer_email) {
            this.logger.log(`📧 Buyer Email: ${sale.buyer_email}`);
        }
        this.logger.log(`💰 Price: ${sale.product.price_usd} USD / ${sale.product.price_rub} RUB / ${sale.product.price_eur} EUR`);
        this.logger.log(`📅 Date: ${sale.date}`);
        this.logger.log('═'.repeat(70));
    }

    defaultNewChatHandler(chat, productName) {
        this.logger.log('\n💬 NEW CHAT!');
        this.logger.log('═'.repeat(70));
        this.logger.log(`🆔 Order Number: ${chat.id_i}`);
        this.logger.log(`📦 Product: ${productName || `ID: ${chat.product}`}`);
        this.logger.log(`📧 Email: ${chat.email}`);
        this.logger.log(`💬 Messages: ${chat.cnt_msg || 0}`);
        this.logger.log(`🔔 Unread: ${chat.cnt_new || 0}`);
        this.logger.log(`🕐 Last Activity: ${chat.last_message}`);
        this.logger.log('═'.repeat(70));
    }

    defaultNewMessageHandler(chat, newMessageCount, messages, productName) {
        this.logger.log('\n🆕 NEW MESSAGE(S)!');
        this.logger.log('═'.repeat(70));
        this.logger.log(`🆔 Order Number: ${chat.id_i}`);
        this.logger.log(`📦 Product: ${productName || `ID: ${chat.product}`}`);
        this.logger.log(`📧 Email: ${chat.email}`);
        this.logger.log(`📊 New Messages: +${newMessageCount}`);
        this.logger.log(`💬 Total Messages: ${chat.cnt_msg || 0}`);
        this.logger.log(`🔔 Unread: ${chat.cnt_new || 0}`);
        this.logger.log(`🕐 Last Activity: ${chat.last_message}`);

        if (messages && messages.length > 0) {
            this.logger.log('─'.repeat(70));
            this.logger.log('📝 NEW MESSAGE CONTENT:');
            this.logger.log('');
            messages.forEach((msg, index) => {
                const sender = msg.buyer ? '👤 Customer' : '🏢 You';
                const seenStatus = msg.date_seen ? '✓ Read' : '⭕ Unread';

                this.logger.log(`   ${index + 1}. ${sender} (${seenStatus}):`);
                this.logger.log(`      "${msg.message}"`);
                this.logger.log(`      📅 ${msg.date_written}`);

                if (msg.is_file) {
                    this.logger.log(`      📎 Attachment: ${msg.filename}`);
                    if (msg.is_img) {
                        this.logger.log(`      🖼️  Image: ${msg.url}`);
                    }
                }
                this.logger.log('');
            });
        }
        this.logger.log('═'.repeat(70));
    }

    isNetworkError(error) {
        const message = String(error?.message || error || '').toUpperCase();
        return ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ESOCKETTIMEDOUT', 'ERR_REQUEST_TIMEOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED'].some(code => message.includes(code));
    }

    shouldLogPollSummary(summary = {}) {
        return this.debugMode && (
            summary.currentChatCount > 0 ||
            summary.newOrders > 0 ||
            summary.newChats > 0 ||
            summary.newMessages > 0 ||
            this.pollCounter % 20 === 0
        );
    }

    healthState() {
        return this.store?.get('health') || { lastAlertAt: 0, incident: null };
    }

    async notifyHealthFailure(error, context = 'poll') {
        this.consecutivePollSuccesses = 0;
        const health = this.healthState();
        let incident = health.incident;
        if (incident?.recoveryKey) {
            const state = this.store.deliveryState(incident.recoveryKey);
            if (state === 'sent') incident = health.incident = null;
            else {
                // A queued recovery is no longer current after a failed poll.
                this.store.cancelPending(incident.recoveryKey, 'health_recurred');
                incident.recoveryKey = null;
            }
        }
        if (incident) incident.failures = Math.max(incident.failures, this.consecutivePollFailures);
        const now = Date.now();
        if (this.store && this.onHealthAlert &&
            this.consecutivePollFailures >= this.healthAlertThreshold &&
            now - health.lastAlertAt >= this.healthAlertCooldownMs) {
            const deliveryKey = `health:alert:${require('crypto').randomUUID()}`;
            try {
                await this.onHealthAlert({ deliveryKey,
                    consecutiveFailures: this.consecutivePollFailures,
                    error: error.message, context, lastSuccessAt: this.lastPollSuccessAt });
                // Entry callbacks propagate enqueue failures; only sent is delivery proof.
                if (this.store.deliveryState(deliveryKey)) {
                    if (!incident) incident = health.incident = { alerts: [], failures: 0 };
                    incident.alerts.push(deliveryKey);
                    incident.failures = Math.max(incident.failures, this.consecutivePollFailures);
                    health.lastAlertAt = now;
                }
            } catch (notifyError) {
                this.logger.error('Failed to queue health alert');
            }
        }
        this.store?.set('health', health);
    }

    async notifyHealthRecoveryIfNeeded(context = 'poll') {
        this.consecutivePollSuccesses = (this.consecutivePollSuccesses || 0) + 1;
        const health = this.healthState();
        const incident = health.incident;
        if (!incident || !this.onHealthRecovery) return;
        if (incident.recoveryKey) {
            if (this.store.deliveryState(incident.recoveryKey) === 'sent') {
                health.incident = null;
                this.store.set('health', health);
            }
            return; // Includes ambiguous recovery: never replay automatically.
        }
        // Reuse the existing failure threshold for symmetric consecutive successes.
        // Success streak is intentionally reset by process restart.
        if (this.consecutivePollSuccesses < this.healthAlertThreshold) return;
        const states = incident.alerts.map(key => this.store.deliveryState(key));
        if (!states.includes('sent')) {
            if (!states.some(state => ['pending', 'preparing', 'sending'].includes(state))) {
                health.incident = null;
                this.store.set('health', health);
            }
            return; // Ambiguous alerts are not evidence that the incident was reported.
        }
        const deliveryKey = `health:recovery:${require('crypto').randomUUID()}`;
        try {
            await this.onHealthRecovery({ deliveryKey,
                consecutiveFailures: incident.failures, context,
                recoveredAt: new Date().toISOString() });
            if (this.store.deliveryState(deliveryKey)) {
                incident.recoveryKey = deliveryKey;
                this.store.set('health', health);
            }
        } catch (notifyError) {
            this.logger.error('Failed to queue recovery alert');
        }
    }

    // Fetch last sales
    async fetchLastSales(token, top = 10) {
        const sellerId = process.env.GGSEL_SELLER_ID;
        if (!sellerId) {
            throw new Error('GGSEL_SELLER_ID is required in .env');
        }

        const url = `https://seller.ggsel.com/api_sellers/api/seller-last-sales?token=${token}&seller_id=${sellerId}&top=${top}`;
        const { response, body } = await makeRequestWithRetry({
            url,
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                'locale': 'en',
                'User-Agent': "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            },
            json: true,
            timeout: 10000
        });

        this.salesStatus = response?.statusCode;
        return body;
    }

    // Fetch invoice details to get buyer email
    async fetchInvoiceDetails(token, invoiceId) {
        const url = `https://seller.ggsel.com/api_sellers/api/purchase/info/${invoiceId}?token=${token}`;

        this.logger.log(`📡 API Call: GET /purchase/info/${invoiceId}`);

        try {
            const { body } = await makeRequestWithRetry({
                url,
                method: 'GET',
                headers: {
                    'Accept': 'application/json',
                    'locale': 'en',
                    'User-Agent': "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
                },
                json: true,
                timeout: 10000
            });

            if (body.retval !== 0) {
                this.logger.error(`❌ API Error: ${body.retdesc}`);
                throw new Error(`API Error: ${body.retdesc}`);
            }

            this.logger.log(`✅ Purchase info received for invoice ${invoiceId}`);
            return body.content;
        } catch (error) {
            this.logger.error(`❌ Request error: ${error.message}`);
            throw error;
        }
    }

    // Helper: Get buyer email for a chat (using invoice cache)
    async getChatBuyerEmail(token, chatId) {
        // Check cache first
        let invoiceData = this.invoiceCache.get(chatId);

        if (invoiceData && invoiceData.buyer_email) {
            return invoiceData.buyer_email;
        }

        // Not in cache - fetch from purchase API
        try {
            const purchaseInfo = await this.fetchInvoiceDetails(token, chatId);
            const buyerEmail = purchaseInfo?.buyer_info?.email || null;

            // Cache it
            this.invoiceCache.set(chatId, {
                invoice_id: chatId,
                buyer_email: buyerEmail
            });

            return buyerEmail;
        } catch (error) {
            this.logger.error(`Could not fetch buyer email for chat ${chatId}: ${error.message}`);
            return null;
        }
    }

    // Fetch product details
    async fetchProduct(token, productId) {
        if (this.productCache.has(productId)) {
            return this.productCache.get(productId);
        }

        const url = `https://seller.ggsel.com/api_sellers/api/products/${productId}/data?token=${token}`;

        try {
            const { body } = await makeRequestWithRetry({
                url,
                method: 'GET',
                headers: {
                    'Accept': 'application/json',
                    'User-Agent': "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
                },
                json: true,
                timeout: 10000
            });

            if (body.retval !== 0) {
                this.logger.error(`❌ API Error: ${body.retdesc}`);
                throw new Error(`API Error: ${body.retdesc}`);
            }

            const productName = body?.product?.name || `Product ${productId}`;
            this.productCache.set(productId, productName);
            return productName;
        } catch (error) {
            this.logger.error(`❌ Request error: ${error.message}`);
            throw error;
        }
    }

    // Fetch list of chats (only with unread messages for efficiency)
    async fetchChats(token, page = 1) {
        const url = `https://seller.ggsel.com/api_sellers/api/debates/v2/chats?token=${token}&filter_new=1&pagesize=200&page=${page}`;

        try {
            const { response, body } = await makeRequestWithRetry({
                url,
                method: 'GET',
                headers: {
                    'Accept': 'application/json',
                    'Authorization': `Bearer ${token}`,
                    'User-Agent': "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
                },
                json: true,
                timeout: 10000
            });

            this.chatsStatus = response?.statusCode;
            return body;
        } catch (error) {
            this.logger.error(`❌ Request error: ${error.message}`);
            throw error;
        }
    }

    // Fetch messages for a specific chat
    async fetchMessages(token, chatId, count = 100, before = null, unreadOnly = true) {
        const url = `https://seller.ggsel.com/api_sellers/api/debates/v2?token=${token}&id_i=${chatId}&count=${Math.min(count, 100)}${unreadOnly ? "&newer=1" : ""}${before == null ? "" : `&id_to=${before}`}`;

        try {
            const { body } = await makeRequestWithRetry({
                url,
                method: 'GET',
                headers: {
                    'Accept': 'application/json',
                    'User-Agent': "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
                },
                json: true,
                timeout: 10000
            });

            return body;
        } catch (error) {
            this.logger.error(`❌ Request error: ${error.message}`);
            throw error;
        }
    }

    // Check for new orders
    async checkNewOrders(token) {
        let newOrdersCount = 0;

        try {
            let top = 20, previousSize = -1;
            let salesResponse;
            while (true) {
                salesResponse = await this.fetchLastSales(token, top);
                if (salesResponse.retval !== 0 || !Array.isArray(salesResponse.sales)) throw new Error("sales_api_failed");
                // A late-paid old invoice above newer ones is not the history boundary.
                if (salesResponse.sales.length === 0 || this.lastSaleInvoiceId === null ||
                    Number(salesResponse.sales.at(-1).invoice_id) <= this.lastSaleInvoiceId) break;
                if (salesResponse.sales.length <= previousSize) throw new Error("sales_history_gap");
                previousSize = salesResponse.sales.length;
                top += 20;
            }

            if (salesResponse.retval !== 0) {
                this.logger.error('Sales API error:', salesResponse.retdesc);
                throw new Error("sales_api_failed");
            }

            const sales = salesResponse.sales || [];

            if (sales.length === 0) {
                return 0;
            }

            if (this.isInitialized && this.debugMode && this.pollCounter % 20 === 0) {
                const invoiceIds = sales.map(s => s.invoice_id).join(', ');
                this.logger.log(`🔍 Checking orders: [${invoiceIds}] vs last known: ${this.lastSaleInvoiceId}`);
            }

            const highestInvoiceInList = Math.max(...sales.map(s => s.invoice_id));

            if (this.lastSaleInvoiceId === null) {
                this.lastSaleInvoiceId = highestInvoiceInList;
                this.logger.log(`📊 Initialized tracking to invoice: ${this.lastSaleInvoiceId}`);
                return 0;
            }

            if (this.isInitialized && highestInvoiceInList > this.lastSaleInvoiceId) {
                const newSales = [];
                for (const sale of sales) {
                    if (sale.invoice_id > this.lastSaleInvoiceId) {
                        newSales.push(sale);
                    }
                }

                newOrdersCount = newSales.length;
                this.logger.log(`✅ Found ${newSales.length} new order(s)!`);

                if (newSales.length > 0 && this.debugMode) {
                    this.logger.log('🔍 Sale object keys:', Object.keys(newSales[0]));
                }

                newSales.sort((a, b) => a.invoice_id - b.invoice_id);

                for (const sale of newSales) {
                    let invoiceData = this.invoiceCache.get(sale.invoice_id);

                    if (!invoiceData) {
                        let buyerEmail = null;
                        let orderAmount = null;

                        try {
                            const purchaseInfo = await this.fetchInvoiceDetails(token, sale.invoice_id);
                            buyerEmail = purchaseInfo?.buyer_info?.email || null;
                            orderAmount = purchaseInfo?.amount || null;
                            const currencyType = purchaseInfo?.currency_type || null;

                            if (orderAmount && currencyType) {
                                sale.order_amount = orderAmount;
                                sale.currency_type = currencyType;
                                sale.formatted_amount = `${orderAmount} ${currencyType}`;
                            }
                        } catch (error) {
                            this.logger.error(`❌ Failed to fetch order details for invoice ${sale.invoice_id}: ${error.message}`);
                        }

                        invoiceData = {
                            invoice_id: sale.invoice_id,
                            buyer_email: buyerEmail,
                            order_amount: sale.order_amount,
                            currency_type: sale.currency_type,
                            formatted_amount: sale.formatted_amount,
                            product: sale.product,
                            date: sale.date
                        };
                        this.invoiceCache.set(sale.invoice_id, invoiceData);
                    }

                    sale.buyer_email = invoiceData.buyer_email;
                    sale.order_amount = invoiceData.order_amount;
                    sale.currency_type = invoiceData.currency_type;
                    sale.formatted_amount = invoiceData.formatted_amount;

                    await this.onNewOrder(sale);
                }

                const highestInvoiceId = Math.max(...newSales.map(s => s.invoice_id));
                this.lastSaleInvoiceId = highestInvoiceId;
                this.logger.log(`📊 Updated tracking to invoice: ${this.lastSaleInvoiceId}`);
            }

            return newOrdersCount;
        } catch (error) {
            this.logger.error('Error checking new orders:', error.message);
            throw error;
        }
    }

    // Main polling function
    async poll() {
        if (!this.isRunning) return;
        const lease = this.store?.acquire('ggselPollOwner');
        if (this.store && !lease) {
            setTimeout(() => this.poll(), this.pollingInterval);
            return;
        }
        try { await this.pollOnce(); }
        finally { if (lease) this.store.release('ggselPollOwner', lease); }
    }

    async pollOnce() {
        if (!this.isRunning) return;

        this.pollCounter += 1;

        let currentChatCount = 0;
        let newChatsCount = 0;
        let newMessagesFound = 0;
        let newOrdersCount = 0;
        let chatsChecked = 0;

        try {
            const token = await getToken();
            const failures = [];
            try { newOrdersCount = await this.checkNewOrders(token); }
            catch (error) { failures.push(error); }

            const chats = [];
            for (let page = 1, pages = 1; page <= pages; page++) {
                const response = await this.fetchChats(token, page);
                if (!Array.isArray(response.items)) throw new Error("chats_api_failed");
                if (response.items.length === 0) break;
                pages = response.cnt_pages ?? (response.items.length < 200 ? 1 : NaN);
                if (!Number.isInteger(pages) || pages < 0) throw new Error("chats_pagination_unknown");
                chats.push(...response.items.filter(c => c && c.id_i));
            }
            currentChatCount = chats.length;

            for (const chat of chats) {
                const chatId = chat.id_i;
                if (!chatId) continue;
                chatsChecked++;

                try {
                    const saved = this.store?.get(`message:${chatId}`) ?? this.lastMessageIds.get(chatId);
                    const cutover = saved == null ? this.store?.get('captureStartedAt') : null;
                    if (saved == null && cutover == null) throw new Error('missing_chat_cutover');
                    const messageTime = message => {
                        if (cutover == null) return Infinity;
                        if (typeof message.date_written !== 'string' || !/(?:Z|[+-]\d{2}:?\d{2})$/.test(message.date_written) ||
                            !Number.isFinite(Date.parse(message.date_written))) throw new Error('message_timezone_unknown');
                        return Date.parse(message.date_written);
                    };
                    const messagesById = new Map();
                    let before = null;
                    let historyComplete = false;
                    while (true) {
                        // The unread-only endpoint can return one row from a long-standing chat.
                        const page = await this.fetchMessages(token, chatId, 100, before, saved != null);
                        if (!Array.isArray(page) || page.some(m => !Number.isSafeInteger(m.id) || m.id <= 0)) throw new Error("messages_api_failed");
                        const size = messagesById.size;
                        for (const message of page) messagesById.set(message.id, message);
                        historyComplete = page.length < 100;
                        if (historyComplete || page.some(m => m.id <= (saved ?? 0)) ||
                            (cutover != null && page.some(m => messageTime(m) < cutover))) break;
                        if (messagesById.size === size) throw new Error("message_history_gap");
                        before = Math.min(...page.map(m => m.id));
                    }
                    const allMessages = [...messagesById.values()];
                    if (!allMessages || allMessages.length === 0) {
                        continue;
                    }

                    allMessages.sort((a, b) => a.id - b.id);
                    const latestMessageId = allMessages[allMessages.length - 1].id;
                    const lastKnownMessageId = saved ?? 0;

                    if (latestMessageId > lastKnownMessageId) {
                        const newMessages = allMessages.filter(msg => msg.id > lastKnownMessageId && messageTime(msg) >= (cutover ?? 0));
                        if (newMessages.length > 0) {
                            newMessagesFound++;

                            let productName = null;
                            try {
                                productName = await this.fetchProduct(token, chat.product);
                            } catch (error) {
                                this.logger.error(`Could not fetch product name for ${chat.product}`);
                            }

                            const buyerEmail = await this.getChatBuyerEmail(token, chatId);
                            chat.email = buyerEmail;

                            if (chat.cnt_msg) {
                                chat.cnt_msg = allMessages.length;
                            }

                            if (saved == null && historyComplete && newMessages.length === allMessages.length) {
                                await this.onNewChat(chat, productName);
                                newChatsCount++;
                            }
                            await this.onNewMessage(chat, newMessages.length, newMessages, productName);
                            this.lastMessageIds.set(chatId, latestMessageId);
                        } else {
                            this.store?.advance(`message:${chatId}`, latestMessageId);
                            this.lastMessageIds.set(chatId, latestMessageId);
                        }
                    }
                } catch (error) {
                    this.logger.error("Error checking messages:", error.message);
                    failures.push(error);
                }
            }
            if (failures.length) throw failures[0];

            if (this.shouldLogPollSummary({
                currentChatCount,
                newOrders: newOrdersCount,
                newChats: newChatsCount,
                newMessages: newMessagesFound
            })) {
                this.logger.log(`📊 Poll #${this.pollCounter}: chats=${currentChatCount}, newOrders=${newOrdersCount}, newChats=${newChatsCount}, newMessages=${newMessagesFound}, checkedChats=${chatsChecked}`);
            }

            await this.notifyHealthRecoveryIfNeeded('poll');
            this.consecutivePollFailures = 0;
            this.lastPollSuccessAt = new Date().toISOString();
            this.lastChatCount = currentChatCount;
            console.info(`[${this.lastPollSuccessAt}] poll complete sales_http=${this.salesStatus} chats_http=${this.chatsStatus} new_orders=${newOrdersCount} new_chats=${newChatsCount} chats_with_new_messages=${newMessagesFound}`);

        } catch (error) {
            this.consecutivePollFailures += 1;
            this.logger.error(`Polling error [${this.consecutivePollFailures} consecutive]:`, error.message);
            this.nextPollDelay = error.retryAfterMs || 0;
            await this.notifyHealthFailure(error, 'poll');
        }

        if (!this.isInitialized) {
            this.isInitialized = true;
            this.logger.log('✅ First poll complete - now detecting new orders\n');
        }

        if (this.isRunning) {
            setTimeout(() => this.poll(), Math.max(this.pollingInterval, this.nextPollDelay || 0));
            this.nextPollDelay = 0;
        }
    }

    // Start monitoring
    async start() {
        if (this.isRunning) {
            this.logger.log('⚠️  Monitor is already running');
            return;
        }

        this.logger.log('🚀 Starting GGSel Chat Monitor (Complete Edition)...');
        this.logger.log(`📊 Polling interval: ${this.pollingInterval}ms (${this.pollingInterval / 1000}s)`);
        this.logger.log('');

        if (this.lastSaleInvoiceId === null) throw new Error("Missing durable baseline; see README.md");
        this.isInitialized = true;
        this.isRunning = true;

        await this.poll();
    }

    // Stop monitoring
    stop() {
        if (!this.isRunning) {
            this.logger.log('⚠️  Monitor is not running');
            return;
        }

        this.logger.log('\n🛑 Stopping GGSel Chat Monitor...');
        this.isRunning = false;
    }

    // Get statistics
    getStats() {
        return {
            isRunning: this.isRunning,
            totalChats: this.lastChatCount,
            trackedChats: this.lastMessageCounts.size,
            cachedProducts: this.productCache.size,
            cachedInvoices: this.invoiceCache.size,
            lastSaleInvoiceId: this.lastSaleInvoiceId,
            pollingInterval: this.pollingInterval
        };
    }
}

// Export the class
module.exports = GGSelChatMonitor;

// Example usage if run directly
if (require.main === module) {
    const monitor = new GGSelChatMonitor({
        pollingInterval: 15000,

        onNewOrder: (sale) => {
            monitor.logger.log('\n💰 KA-CHING! NEW ORDER!');
            monitor.logger.log('═'.repeat(70));
            monitor.logger.log(`🆔 Invoice: ${sale.invoice_id}`);
            monitor.logger.log(`📦 Product: ${sale.product.name}`);
            monitor.logger.log(`💵 ${sale.product.price_usd} USD`);
            monitor.logger.log('═'.repeat(70));
        },

        onNewChat: (chat, productName) => {
            monitor.logger.log('\n💬 New chat for order', chat.id_i);
        },

        onNewMessage: (chat, newCount, messages, productName) => {
            monitor.logger.log('\n📨 New message in order', chat.id_i);
            if (messages && messages.length > 0) {
                monitor.logger.log(`"${messages[0].message}"`);
            }
        }
    });

    monitor.start();

    setInterval(() => {
        const stats = monitor.getStats();
        monitor.logger.log(`\n📊 Monitoring... ${stats.totalChats} chats`);
    }, 60000);

    process.on('SIGINT', () => {
        monitor.logger.log('\n📊 Stats:', monitor.getStats());
        monitor.stop();
        process.exit(0);
    });

    monitor.logger.log('💡 Press Ctrl+C to stop\n');
    process.stdin.resume();
}
