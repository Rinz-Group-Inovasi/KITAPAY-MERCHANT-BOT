const fs = require('fs');
const path = require('path');

const LOGS_DIR = path.join(__dirname, '../../logs');
if (!fs.existsSync(LOGS_DIR)) {
    try {
        fs.mkdirSync(LOGS_DIR, { recursive: true });
    } catch (e) {}
}

const LOG_FILE = path.join(LOGS_DIR, 'bot-activity.log');

function logActivity(tag, data) {
    const timestamp = new Date().toLocaleTimeString('id-ID', { hour12: false });
    let text = typeof data === 'object' ? JSON.stringify(data) : String(data);
    const line = `[${timestamp}] [${tag}] ${text}\n`;
    try {
        fs.appendFileSync(LOG_FILE, line, 'utf8');
    } catch (e) {}
    console.log(`[${tag}] ${text}`);
}

module.exports = { logActivity, LOG_FILE };

