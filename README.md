# GGSel Monitor with Telegram Notifications

Real-time monitoring system for GGSel that tracks new orders, chats, and messages with Telegram notifications.

## Features

- 🛒 **New Order Detection** - Instantly notified when you receive a new order
- 💬 **New Chat Monitoring** - Alerts when customers start new conversations
- 📨 **Message Tracking** - Real-time notifications for new customer messages
- 📱 **Telegram Integration** - All alerts sent directly to your Telegram
- 🔇 **Silent Mode** - Run without console output for production use

## Prerequisites

- Node.js 22.13 or higher (built-in SQLite)
- npm or yarn
- GGSel seller account
- Telegram bot token and owner chat ID

## Installation

1. Clone the repository:
```bash
git clone <repository-url>
cd ggsel-monitor
```

2. Install dependencies:
```bash
npm install
```

3. Create `.env` file from example:
```bash
cp .env.example .env
```

4. Configure your `.env` file:
```env
# Debug Mode (true = console output, false = silent)
DEBUG_MODE=false

# GGSel Credentials (required)
GGSEL_SELLER_ID=your_seller_id
GGSEL_SECRET_KEY=your_api_key

# Telegram owner notifications
TELEGRAM_BOT_TOKEN=your_bot_token
TELEGRAM_CHAT_ID=your_chat_id
```

## Setting up Telegram Bot

1. **Create a Bot:**
   - Open Telegram and search for `@BotFather`
   - Send `/newbot` and follow instructions
   - Save the bot token

2. **Get Your Chat ID:**
   - Open Telegram and search for `@userinfobot`
   - Send `/start`
   - Save the ID

## Usage

### First start

With the monitor stopped, prepare a private JSON file containing the current highest sale invoice ID in the recent sales window (`sale`), the next Telegram update ID (`telegramOffset`, zero when replies are disabled), and a `messages` object mapping each current unread invoice ID to its latest full-history message ID. Use zero for an empty chat. Read all unread chat pages and omit `newer` when reading their messages. Store the file under `.state/` with owner-only access.

Run `node delivery-state.js init .state/baseline.json` once. This records the cutover time and refuses to replace existing state. Keep the SQLite file on restart. Owner notifications poll every 90 seconds by default. Buyer replies are opt-in via `ENABLE_TELEGRAM_REPLIES=true` and an allowed user ID. Use `node delivery-state.js status` to view aggregate delivery states.

For a manual first installation, use `[skip deploy]` in the merge commit subject to hold automatic deployment until the environment and baseline are prepared.

### Start the monitor:
```bash
node startMonitor-Telegram.js
```

### Run offline regression tests:
```bash
npm test
```

### Run in background (Linux/Mac):
```bash
nohup node startMonitor-Telegram.js > monitor.log 2>&1 &
```

### Run with PM2 (recommended):
```bash
# Install PM2 globally
npm install -g pm2

# Start the monitor
pm2 start startMonitor-Telegram.js --name "ggsel-monitor"

# View logs
pm2 logs ggsel-monitor

# Stop the monitor
pm2 stop ggsel-monitor
```

## Debug Mode

Control console output with the `DEBUG_MODE` environment variable:

- `DEBUG_MODE=true` - Shows all console logs (debugging)
- `DEBUG_MODE=false` - Silent mode (only errors and critical messages)

Telegram notifications work regardless of debug mode.

## File Structure

```
ggsel-monitor/
├── startMonitor-Telegram.js   # Main entry point
├── GGSelChatMonitor.js # Core monitoring logic
├── TelegramNotifier.js        # Telegram integration
├── GGSel.js                   # GGSel API authentication
├── .env                       # Your configuration
└── .env.example               # Example configuration
```

## Notifications

When running, you'll receive Telegram notifications for:

- **New Orders** - Invoice ID, product name, buyer email, amount
- **New Chats** - Order number, product, customer email
- **New Messages** - Message content, sender, attachments

## Troubleshooting

### Monitor runs but no notifications
- Check your Telegram bot token and chat ID
- Ensure the bot is started (send `/start` to your bot)
- Check `DEBUG_MODE=true` to see detailed logs

### Authentication errors
- Verify your GGSel email and password
- Check if your seller ID is correct

### No console output
- Set `DEBUG_MODE=true` in `.env` file
- Check if the process is running

## Stop the Monitor

Press `Ctrl+C` to gracefully shutdown. The monitor will display final statistics before exiting.

## License

MIT

## Support

For issues or questions, please open an issue on GitHub.
