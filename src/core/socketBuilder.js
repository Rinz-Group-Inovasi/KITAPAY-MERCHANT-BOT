const dns = require('dns');
const https = require('https');
// Prioritaskan IPv4 untuk menghindari ETIMEDOUT pada koneksi WebSocket WhatsApp di Windows / ISP lokal
try {
    dns.setDefaultResultOrder('ipv4first');
} catch (e) { }

// WebSocket upgrade menggunakan non-keepAlive agar reconnect tidak memakai TLS socket setengah tertutup
const wsIpv4Agent = new https.Agent({ family: 4, keepAlive: false });
const fetchIpv4Agent = new https.Agent({ family: 4, keepAlive: true });

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    Browsers
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const qrcode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');
const config = require('../../config');
const sessionRepo = require('../database/repositories/sessionRepo');
const { logActivity } = require('../utils/logger');

const logger = pino({
    level: 'warn',
    hooks: {
        logMethod(inputArgs, method) {
            try {
                const msg = inputArgs.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
                if (msg && !msg.includes('Closing open session') && !msg.includes('Closing session')) {
                    logActivity('BAILEYS_INTERNAL', { msg: msg.slice(0, 500) });
                }
            } catch (e) {}
            return method.apply(this, inputArgs);
        }
    }
});

/**
 * Membangun koneksi Baileys socket untuk merchant tertentu.
 * @param {string} merchantId - ID unik merchant di Kitapay
 * @param {object} options - { mode: 'qr' | 'pairing', phoneNumber: string, printQRInTerminal: boolean }
 * @param {object} callbacks - { onQr, onPairingCode, onOpen, onLogout, onReconnect, onMessage }
 */
async function buildSocket(merchantId, options = {}, callbacks = {}) {
    const sessionDir = path.join(config.sessionsDir, merchantId);
    if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

    // Ambil versi WA Web terbaru, fallback ke versi stabil terbaru jika fetch gagal
    let version = [2, 3000, 1057510314];
    try {
        const vInfo = await Promise.race([
            fetchLatestWaWebVersion(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 4000))
        ]);
        if (vInfo && Array.isArray(vInfo.version)) {
            version = vInfo.version;
        }
    } catch (err) {
        // Gunakan fallback versi stabil Baileys
    }

    const socket = makeWASocket({
        version,
        logger,
        agent: wsIpv4Agent,
        fetchAgent: fetchIpv4Agent,
        printQRInTerminal: false, // Ditangani via event qrcodeTerminal
        // > Gunakan profil Web Browser Chrome agar tidak ditolak server WA (428 WIN32 Desktop)
        browser: Browsers.macOS('Chrome'),
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        generateHighQualityLinkPreview: true,
        syncFullHistory: true,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 30000
    });

    // Simpan credentials jika ada update token
    socket.ev.on('creds.update', saveCreds);

    let isDestroyed = false;
    let pairingRequested = false;
    socket.destroySocket = () => {
        isDestroyed = true;
        try {
            socket.ev.removeAllListeners();
            socket.ws?.close();
            socket.end();
        } catch (e) {}
    };

    // Event perubahan status koneksi
    socket.ev.on('connection.update', async (update) => {
        if (isDestroyed) return;
        const { connection, lastDisconnect, qr } = update;
        if (connection || lastDisconnect) {
            logActivity('BAILEYS_CONN', {
                connection: connection || null,
                error: lastDisconnect?.error?.message || null,
                statusCode: lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.code || null
            });
        }

        if (qr && options.mode === 'qr') {
            try {
                const qrDataUrl = await qrcode.toDataURL(qr);
                await sessionRepo.updateStatus(merchantId, 'PAIRING', { qr_code: qrDataUrl, pairing_code: null });

                if (options.printQRInTerminal !== false) {
                    console.log(`\n📱 [Baileys][${merchantId}] Scan QR Code di bawah ini menggunakan WhatsApp:`);
                    qrcodeTerminal.generate(qr, { small: true });
                }

                if (callbacks.onQr) {
                    callbacks.onQr(qrDataUrl, qr);
                }
            } catch (err) {
                console.error(`[Baileys][${merchantId}] Gagal generate QR:`, err.message);
            }
        } else if (qr && options.mode === 'pairing' && !pairingRequested && !socket.authState.creds.registered && options.phoneNumber) {
            // > Minta Pairing Code setelah koneksi Noise & pair-device handshake siap
            pairingRequested = true;
            let cleanPhone = String(options.phoneNumber).replace(/\D/g, '');
            if (cleanPhone.startsWith('0')) cleanPhone = '62' + cleanPhone.substring(1);

            try {
                console.log(`[Baileys][${merchantId}] Meminta Pairing Code untuk nomor: ${cleanPhone}`);
                const code = await socket.requestPairingCode(cleanPhone);
                if (isDestroyed) return;
                const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;
                console.log(`\n🔑 [Baileys][${merchantId}] KODE PAIRING WHATSAPP: \x1b[1m\x1b[36m${formattedCode}\x1b[0m`);
                console.log(`   (Buka WhatsApp di HP > Perangkat Tertaut > Tautkan dengan nomor telepon saja)\n`);

                await sessionRepo.updateStatus(merchantId, 'PAIRING', {
                    pairing_code: formattedCode,
                    qr_code: null,
                    phone_number: cleanPhone
                });

                if (callbacks.onPairingCode) {
                    callbacks.onPairingCode(formattedCode);
                }
            } catch (err) {
                console.error(`[Baileys][${merchantId}] Gagal meminta pairing code:`, err.message);
                if (callbacks.onPairingError) {
                    callbacks.onPairingError(err);
                }
            }
        }

        if (connection === 'close') {
            const statusCode = (lastDisconnect?.error instanceof Boom) 
                ? lastDisconnect.error.output.statusCode 
                : lastDisconnect?.error?.code;

            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`[Baileys][${merchantId}] Koneksi ditutup (code: ${statusCode}, ${lastDisconnect?.error?.message || 'unknown'}). Reconnect: ${shouldReconnect}`);
            if (lastDisconnect?.error) {
                console.log(`[Baileys][${merchantId}] Error detail:`, lastDisconnect.error);
            }

            if (statusCode === DisconnectReason.loggedOut) {
                await sessionRepo.updateStatus(merchantId, 'DISCONNECTED', { qr_code: null, pairing_code: null });
                if (callbacks.onLogout) callbacks.onLogout();
            } else {
                await sessionRepo.updateStatus(merchantId, 'CONNECTING');
                if (callbacks.onReconnect) callbacks.onReconnect(statusCode);
            }
        } else if (connection === 'open') {
            const botPhoneNumber = socket.user?.id?.split(':')[0]?.replace(/\D/g, '') || '';
            console.log(`\n✅ [Baileys][${merchantId}] WhatsApp Terhubung!`);
            console.log(`📞 Nomor Bot WhatsApp : +${botPhoneNumber}`);
            
            await sessionRepo.updateStatus(merchantId, 'CONNECTED', {
                phone_number: botPhoneNumber,
                qr_code: null,
                pairing_code: null
            });

            if (callbacks.onOpen) callbacks.onOpen(socket.user);
        }
    });

    // Event pesan masuk
    socket.ev.on('messages.upsert', async (m) => {
        logActivity('BAILEYS_UPSERT', {
            type: m?.type,
            count: m?.messages?.length || 0,
            remoteJid: m?.messages?.[0]?.key?.remoteJid,
            fromMe: m?.messages?.[0]?.key?.fromMe,
            hasMessage: Boolean(m?.messages?.[0]?.message)
        });

        if (callbacks.onMessage) {
            try {
                await callbacks.onMessage(m);
            } catch (err) {
                logActivity('ON_MESSAGE_ERROR', { error: err.message, stack: err.stack });
            }
        }
    });

    // Event sinkronisasi kontak dan percakapan dari HP WhatsApp
    socket.ev.on('messaging-history.set', (payload) => {
        if (callbacks.onMessagingHistorySet) {
            try {
                callbacks.onMessagingHistorySet(payload);
            } catch (err) {
                console.error(`[Baileys][${merchantId}] Error in onMessagingHistorySet:`, err.message);
            }
        }
    });

    socket.ev.on('contacts.upsert', (contacts) => {
        if (callbacks.onContactsUpsert) {
            try {
                callbacks.onContactsUpsert(contacts);
            } catch (err) {
                console.error(`[Baileys][${merchantId}] Error in onContactsUpsert:`, err.message);
            }
        }
    });

    socket.ev.on('contacts.update', (updates) => {
        if (callbacks.onContactsUpdate) {
            try {
                callbacks.onContactsUpdate(updates);
            } catch (err) {
                console.error(`[Baileys][${merchantId}] Error in onContactsUpdate:`, err.message);
            }
        }
    });

    socket.ev.on('chats.upsert', (chats) => {
        if (callbacks.onChatsUpsert) {
            try {
                callbacks.onChatsUpsert(chats);
            } catch (err) {
                console.error(`[Baileys][${merchantId}] Error in onChatsUpsert:`, err.message);
            }
        }
    });

    socket.ev.on('lid-mapping.update', (mapping) => {
        if (callbacks.onLidMappingUpdate) {
            try {
                callbacks.onLidMappingUpdate(mapping);
            } catch (err) {
                console.error(`[Baileys][${merchantId}] Error in onLidMappingUpdate:`, err.message);
            }
        }
    });

    socket.ev.on('chats.update', (updates) => {
        if (callbacks.onChatsUpdate) {
            try {
                callbacks.onChatsUpdate(updates);
            } catch (err) {
                console.error(`[Baileys][${merchantId}] Error in onChatsUpdate:`, err.message);
            }
        }
    });

    return socket;
}

module.exports = { buildSocket };
