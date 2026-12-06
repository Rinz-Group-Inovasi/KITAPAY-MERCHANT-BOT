const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '../../data');
if (!fs.existsSync(DATA_DIR)) {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    } catch (e) {
        console.warn('[LocalStore] Gagal membuat direktori data:', e.message);
    }
}

function loadJson(filename, defaultValue = {}) {
    const filePath = path.join(DATA_DIR, filename);
    try {
        if (fs.existsSync(filePath)) {
            const raw = fs.readFileSync(filePath, 'utf-8');
            return JSON.parse(raw);
        }
    } catch (e) {
        console.warn(`[LocalStore] Gagal membaca ${filename}:`, e.message);
    }
    return defaultValue;
}

function saveJson(filename, data) {
    const filePath = path.join(DATA_DIR, filename);
    try {
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    } catch (e) {
        console.warn(`[LocalStore] Gagal menyimpan ${filename}:`, e.message);
    }
}

module.exports = {
    loadJson,
    saveJson
};

