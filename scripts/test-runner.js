const dns = require('dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch (e) {}
try {
    const { Agent, setGlobalDispatcher } = require('undici');
    setGlobalDispatcher(new Agent({ connect: { family: 4 } }));
} catch (e) {}

const path = require('path');
const fs = require('fs');
const readline = require('readline');
const app = require('../src/server/app');
const config = require('../config');
const sessionManager = require('../src/core/sessionManager');
const messageRouter = require('../src/handlers/messageRouter');
const productRepo = require('../src/database/repositories/productRepo');
const { KITAPAY_WHITE_LOGO } = require('../src/utils/banner');
const { logActivity, LOG_FILE } = require('../src/utils/logger');

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
});

const ask = (query) => new Promise(resolve => rl.question(query, resolve));
const askWithTimeout = (query, timeoutMs = 4000, defaultVal = '1') => {
    return new Promise(resolve => {
        let timer = setTimeout(() => {
            console.log(`\n  \x1b[90m(Menggunakan opsi default [${defaultVal}] otomatis...)\x1b[0m`);
            resolve(defaultVal);
        }, timeoutMs);

        rl.question(query, answer => {
            clearTimeout(timer);
            resolve(answer.trim() || defaultVal);
        });
    });
};

async function runTest() {
    console.log();
    console.log(KITAPAY_WHITE_LOGO);
    console.log();
    console.log('\x1b[96m\x1b[1m  🧪 KITAORDER - LIVE TESTING RUNNER\x1b[0m');
    console.log('\x1b[90m  WhatsApp Commerce Engine with Gemini AI Customer Service\x1b[0m\n');

    // 1. Setup message router
    sessionManager.setMessageHandler((merchantId, socket, messageUpsert) => {
        messageRouter.handleIncoming(merchantId, socket, messageUpsert);
    });

    // 2. Start HTTP Server
    await new Promise(resolve => {
        const srv = app.listen(config.port, () => {
            console.log(`  \x1b[32m●\x1b[0m \x1b[1mServer HTTP Aktif\x1b[0m : \x1b[36mhttp://localhost:${config.port}\x1b[0m`);
            resolve();
        });
        srv.on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                console.log(`  \x1b[33mℹ\x1b[0m Port ${config.port} sudah aktif dari proses sebelumnya.`);
                resolve();
            }
        });
    });

    const merchantId = process.env.DEFAULT_MERCHANT_UUID || '1a191778-415b-41e8-a532-b71ba0ce909b';
    console.log(`  \x1b[90m📦 Menggunakan merchant ID: \x1b[1m${merchantId}\x1b[0m`);
    console.log(`  \x1b[90m📝 Log aktivitas ditulis ke: \x1b[1m${LOG_FILE}\x1b[0m\n`);

    // 3. Periksa apakah sudah ada sesi WhatsApp tersimpan
    const sessionDir = path.join(config.sessionsDir, merchantId);
    const credsFile = path.join(sessionDir, 'creds.json');

    if (fs.existsSync(credsFile)) {
        let savedNumber = '';
        try {
            const raw = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
            savedNumber = raw?.me?.id?.split(':')[0]?.replace(/\D/g, '') || '';
        } catch (e) {}

        console.log(`  \x1b[33mℹ\x1b[0m \x1b[1mSesi login tersimpan ditemukan:\x1b[0m \x1b[36m+${savedNumber || 'WhatsApp'}\x1b[0m`);
        console.log('  [1] Lanjutkan dengan sesi tersimpan ini');
        console.log('  [2] Hapus sesi & Scan QR Code baru (hubungkan nomor lain)');
        console.log('  [3] Hapus sesi & Gunakan Pairing Code baru (8-digit)\n');

        const opt = (await askWithTimeout('  Pilih opsi (1/2/3, auto 1 dalam 4s): ', 4000, '1')).trim() || '1';

        if (opt === '2' || opt === '3') {
            fs.rmSync(sessionDir, { recursive: true, force: true });
            console.log('\n  \x1b[32m✔\x1b[0m Sesi lama telah dibersihkan.\n');

            if (opt === '3') {
                const phone = await ask('  Masukkan nomor WhatsApp bot (contoh: 081234567890): ');
                console.log(`\n  \x1b[90mMeminta Pairing Code untuk nomor ${phone}...\x1b[0m`);
                await sessionManager.startSession(merchantId, {
                    mode: 'pairing',
                    phoneNumber: phone,
                    printQRInTerminal: false
                });
                console.log('\n  \x1b[32m✔\x1b[0m \x1b[1mMasukkan kode pairing yang muncul di WhatsApp HP Anda.\x1b[0m\n');
                return;
            } else {
                console.log('\n  \x1b[90mMemulai sesi WhatsApp (QR Mode)...\x1b[0m');
                await sessionManager.startSession(merchantId, {
                    mode: 'qr',
                    printQRInTerminal: true
                });
                console.log('\n  \x1b[32m✔\x1b[0m \x1b[1mSilakan scan QR di WhatsApp HP Anda.\x1b[0m\n');
                return;
            }
        }

        // Pilihan 1: Pulihkan sesi tersimpan
        console.log('\n  \x1b[90mMemulihkan koneksi otomatis...\x1b[0m');
        await sessionManager.startSession(merchantId, {
            mode: 'qr',
            autoRestore: true
        });
        console.log(`\n  \x1b[32m✔\x1b[0m \x1b[1mBot WhatsApp Aktif & Siap Melayani!\x1b[0m`);
        console.log(`  \x1b[90mNomor Bot: \x1b[1m+${savedNumber}\x1b[0m`);
        console.log(`  \x1b[90m(Kirim pesan chat seperti "halo", "katalog", atau "ready canva pro?" ke nomor di atas)\x1b[0m\n`);
        return;
    }

    // 4. Jika belum ada sesi sama sekali
    console.log('  \x1b[1mPilih metode menghubungkan WhatsApp:\x1b[0m');
    console.log('  [1] \x1b[36mScan QR Code\x1b[0m di terminal');
    console.log('  [2] \x1b[36mPairing Code 8-Digit\x1b[0m (masukkan nomor HP bot)\n');

    const choice = (await ask('  Ketik 1 atau 2 (default 1): ')).trim() || '1';

    if (choice === '2') {
        const phone = await ask('  Masukkan nomor WhatsApp bot (contoh: 081234567890): ');
        console.log(`\n  \x1b[90mMeminta Pairing Code untuk nomor ${phone}...\x1b[0m`);
        
        await sessionManager.startSession(merchantId, {
            mode: 'pairing',
            phoneNumber: phone,
            printQRInTerminal: false
        });
        console.log('\n  \x1b[32m✔\x1b[0m \x1b[1mMasukkan kode pairing yang muncul di WhatsApp HP Anda.\x1b[0m\n');
    } else {
        console.log('\n  \x1b[90mMemulai sesi WhatsApp (QR Mode)...\x1b[0m');
        await sessionManager.startSession(merchantId, {
            mode: 'qr',
            printQRInTerminal: true
        });
        console.log('\n  \x1b[32m✔\x1b[0m \x1b[1mSilakan scan QR di WhatsApp HP Anda.\x1b[0m\n');
    }
}

runTest().catch(err => {
    console.error('Fatal Error:', err);
    process.exit(1);
});
