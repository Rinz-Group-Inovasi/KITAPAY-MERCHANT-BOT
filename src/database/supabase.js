const dns = require('dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch (e) {}

const { createClient } = require('@supabase/supabase-js');
const config = require('../../config');

// Polyfill WebSocket untuk Supabase Realtime di Node.js < 22
if (!globalThis.WebSocket) {
    try {
        globalThis.WebSocket = require('ws');
    } catch (e) {}
}

let supabase = null;
let isConfigured = false;

// Custom fetch dengan timeout 2000ms agar jika Supabase offline tidak membuat bot lag
const customFetch = (url, options = {}) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2000);
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    return fetch(url, { ...options, signal }).finally(() => clearTimeout(timeoutId));
};

if (config.supabase.url && config.supabase.serviceKey) {
    try {
        const urlObj = new URL(config.supabase.url);
        dns.lookup(urlObj.hostname, (err) => {
            if (err) {
                console.warn(`⚠️ [SUPABASE] Host ${urlObj.hostname} tidak terjangkau (${err.code}). Beroperasi dalam mode storage lokal persisten.`);
                isConfigured = false;
            } else {
                isConfigured = true;
                console.log('✅ [SUPABASE] Dedicated Bot Supabase Client terhubung ke:', config.supabase.url);
            }
        });

        supabase = createClient(config.supabase.url, config.supabase.serviceKey, {
            auth: {
                persistSession: false,
                autoRefreshToken: false
            },
            global: {
                fetch: customFetch
            }
        });
    } catch (err) {
        console.error('❌ [SUPABASE] Gagal inisialisasi Supabase client:', err.message);
    }
} else {
    console.warn('⚠️ [SUPABASE] BOT_SUPABASE_URL belum disetel di .env. Menggunakan storage lokal persisten.');
}

module.exports = {
    supabase,
    isConfigured: () => isConfigured
};
