const fs = require('fs');
const path = require('path');
const config = require('../../config');
const { buildSocket } = require('./socketBuilder');
const sessionRepo = require('../database/repositories/sessionRepo');
const { resolveLidToPhone } = require('../utils/jidHelper');

// > Normalisasi Nomor WhatsApp Menjadi Digit E.164 (8–15 Digit)
function normalizePhoneDigits(raw) {
    if (!raw) return '';
    const cleaned = String(raw).split('@')[0].split(':')[0].replace(/\D/g, '');
    let phone = cleaned;
    if (phone.startsWith('0')) phone = '62' + phone.substring(1);
    if (phone.length < 8 || phone.length > 15) return '';
    return phone;
}

// > Baca Semua Pemetaan LID -> Nomor Telepon dari Folder Sesi
function readReverseLidMap(merchantId) {
    const map = new Map();
    const sessionDir = path.join(config.sessionsDir, merchantId);
    if (!fs.existsSync(sessionDir)) return map;
    try {
        const files = fs.readdirSync(sessionDir);
        for (const f of files) {
            if (!f.startsWith('lid-mapping-') || !f.endsWith('_reverse.json')) continue;
            const lidUser = f.slice('lid-mapping-'.length, -'_reverse.json'.length);
            if (!lidUser) continue;
            try {
                const rawPn = JSON.parse(fs.readFileSync(path.join(sessionDir, f), 'utf8'));
                const phone = normalizePhoneDigits(rawPn);
                if (phone) map.set(lidUser, phone);
            } catch (e) {}
        }
    } catch (e) {}
    return map;
}

class SessionManager {
    constructor() {
        this.sessions = new Map(); // merchantId -> { socket, status, qr, pairingCode, phoneNumber }
        this.messageHandler = null;
    }

    setMessageHandler(handler) {
        this.messageHandler = handler;
    }

    /**
     * Inisialisasi ulang semua sesi yang sudah pernah login sebelumnya
     */
    async init() {
        if (!fs.existsSync(config.sessionsDir)) {
            fs.mkdirSync(config.sessionsDir, { recursive: true });
            return;
        }

        const entries = fs.readdirSync(config.sessionsDir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isDirectory()) {
                const merchantId = entry.name;
                const credsFile = path.join(config.sessionsDir, merchantId, 'creds.json');
                if (fs.existsSync(credsFile)) {
                    // > Hanya pulihkan otomatis sesi yang sudah selesai tertaut (registered: true)
                    let isRegistered = false;
                    try {
                        const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
                        isRegistered = Boolean(creds?.registered);
                    } catch (e) {}

                    if (isRegistered) {
                        console.log(`[SessionManager] Memulihkan sesi tersimpan untuk merchant: ${merchantId}`);
                        try {
                            await this.startSession(merchantId, { mode: 'qr', autoRestore: true });
                        } catch (e) {
                            console.error(`[SessionManager] Gagal restore sesi ${merchantId}:`, e.message);
                        }
                    }
                }
            }
        }
    }

    // > Hentikan & Bersihkan Socket/Timer Sesi Lama agar Tidak Ada Loop Reconnect Ganda
    _disposeSessionState(merchantId) {
        const existing = this.sessions.get(merchantId);
        if (!existing) return;
        existing.cancelled = true;
        if (existing.reconnectTimer) {
            clearTimeout(existing.reconnectTimer);
            existing.reconnectTimer = null;
        }
        if (existing.socket) {
            try {
                if (typeof existing.socket.destroySocket === 'function') {
                    existing.socket.destroySocket();
                } else {
                    existing.socket.ev.removeAllListeners();
                    existing.socket.ws?.close();
                    existing.socket.end();
                }
            } catch (e) {}
            existing.socket = null;
        }
        this.sessions.delete(merchantId);
    }

    /**
     * Memulai sesi baru untuk merchant (QR atau Pairing Code) dengan auto-reconnect
     */
    async startSession(merchantId, options = {}) {
        const { mode = 'qr', phoneNumber = '' } = options;

        // Jika sesi sudah terhubung, langsung kembalikan status aktif
        if (this.sessions.has(merchantId)) {
            const existing = this.sessions.get(merchantId);
            if (existing.status === 'CONNECTED' && existing.socket) {
                return {
                    status: 'CONNECTED',
                    phoneNumber: existing.phoneNumber,
                    merchantId
                };
            }
            // > Hentikan sesi lama yang masih CONNECTING/PAIRING sebelum memulai sesi baru
            this._disposeSessionState(merchantId);
        }

        // Jika user meminta QR atau Pairing baru (bukan autoRestore),
        // bersihkan sisa kredensial lama (pertahankan contacts.json agar daftar kontak tidak hilang)
        if (!options.autoRestore) {
            const sessionDir = path.join(config.sessionsDir, merchantId);
            if (fs.existsSync(sessionDir)) {
                try {
                    for (const entry of fs.readdirSync(sessionDir)) {
                        if (entry === 'contacts.json') continue;
                        fs.rmSync(path.join(sessionDir, entry), { recursive: true, force: true });
                    }
                } catch (e) {
                    fs.rmSync(sessionDir, { recursive: true, force: true });
                }
            }
            await sessionRepo.updateStatus(merchantId, 'DISCONNECTED', {
                qr_code: null,
                pairing_code: null
            }).catch(() => {});
        }

        return new Promise(async (resolve, reject) => {
            let isResolved = false;

            const reverseLidMap = readReverseLidMap(merchantId);

            const contactsPath = path.join(config.sessionsDir, merchantId, 'contacts.json');
            const initialContacts = new Map();
            if (fs.existsSync(contactsPath)) {
                try {
                    const raw = JSON.parse(fs.readFileSync(contactsPath, 'utf8'));
                    if (Array.isArray(raw)) {
                        for (const c of raw) {
                            if (c && c.id) initialContacts.set(c.id, c);
                        }
                    }
                } catch (e) {
                    console.warn(`[SessionManager] Gagal membaca contacts.json untuk ${merchantId}:`, e.message);
                }
            }

            const sessionData = {
                socket: null,
                status: 'CONNECTING',
                qr: null,
                pairingCode: null,
                phoneNumber: phoneNumber,
                reconnectTimer: null,
                reconnectAttempts: 0,
                cancelled: false,
                contacts: initialContacts,
                saveContactsTimer: null,
                lastAppStateSyncAt: 0
            };

            this.sessions.set(merchantId, sessionData);

            const scheduleSaveContacts = () => {
                if (sessionData.saveContactsTimer) return;
                sessionData.saveContactsTimer = setTimeout(() => {
                    sessionData.saveContactsTimer = null;
                    try {
                        const dir = path.dirname(contactsPath);
                        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                        const arr = Array.from(sessionData.contacts.values());
                        fs.writeFileSync(contactsPath, JSON.stringify(arr, null, 2), 'utf8');
                        console.log(`[SessionManager][${merchantId}] Menyimpan ${arr.length} kontak WhatsApp ke contacts.json`);
                    } catch (e) {
                        console.error(`[SessionManager][${merchantId}] Gagal menyimpan contacts.json:`, e.message);
                    }
                }, 1500);
            };

            const upsertPhoneContact = (phone, info = {}) => {
                const clean = normalizePhoneDigits(phone);
                if (!clean) return false;
                const jid = `${clean}@s.whatsapp.net`;
                const existing = sessionData.contacts.get(jid) || {};
                const next = {
                    id: jid,
                    name: info.name || existing.name || info.notify || existing.notify || '',
                    notify: info.notify || existing.notify || '',
                    phoneNumber: clean,
                    ...(info.lid || existing.lid ? { lid: info.lid || existing.lid } : {})
                };
                const changed =
                    !sessionData.contacts.has(jid) ||
                    existing.name !== next.name ||
                    existing.notify !== next.notify ||
                    existing.phoneNumber !== next.phoneNumber ||
                    existing.lid !== next.lid;
                sessionData.contacts.set(jid, next);
                return changed;
            };

            // > Bersihkan Entri LID Palsu & Gabungkan Kontak dari Disk Mapping, Order, Admin, dan Owner
            const mergeKnownContacts = async () => {
                let dirty = false;
                const latestLidMap = readReverseLidMap(merchantId);
                for (const [k, v] of latestLidMap.entries()) reverseLidMap.set(k, v);

                // Bersihkan entri @s.whatsapp.net palsu yang sebenarnya adalah LID & normalkan field phoneNumber
                for (const [jid, entry] of Array.from(sessionData.contacts.entries())) {
                    const userPart = jid.split('@')[0].split(':')[0];
                    if (jid.endsWith('@lid') || reverseLidMap.has(userPart)) {
                        const realPhone = reverseLidMap.get(userPart) || normalizePhoneDigits(entry?.phoneNumber);
                        sessionData.contacts.delete(jid);
                        dirty = true;
                        if (realPhone) {
                            upsertPhoneContact(realPhone, {
                                name: entry?.name,
                                notify: entry?.notify,
                                lid: `${userPart}@lid`
                            });
                        }
                        continue;
                    }
                    if (entry?.phoneNumber && entry.phoneNumber.includes('@')) {
                        if (upsertPhoneContact(userPart, entry)) dirty = true;
                    }
                }

                // Gabungkan semua kontak dari lid-mapping-*_reverse.json
                for (const [lidUser, realPhone] of latestLidMap.entries()) {
                    if (upsertPhoneContact(realPhone, { lid: `${lidUser}@lid` })) dirty = true;
                }

                // Gabungkan pembeli dari riwayat order, admin toko, dan owner
                try {
                    const orderRepo = require('../database/repositories/orderRepo');
                    const orders = await orderRepo.getOrdersByMerchant(merchantId, 500);
                    if (Array.isArray(orders)) {
                        for (const ord of orders) {
                            if (ord?.customer_phone) {
                                if (upsertPhoneContact(ord.customer_phone, {
                                    name: ord.customer_name || 'Pelanggan Toko',
                                    notify: ord.customer_name || ''
                                })) dirty = true;
                            }
                        }
                    }
                } catch (e) {}

                try {
                    const adminRepo = require('../database/repositories/adminRepo');
                    const admins = await adminRepo.getAdmins(merchantId);
                    if (Array.isArray(admins)) {
                        for (const adm of admins) {
                            if (adm?.phone) {
                                if (upsertPhoneContact(adm.phone, { name: adm.name || 'Admin Toko' })) dirty = true;
                            }
                        }
                    }
                } catch (e) {}

                try {
                    const sess = await sessionRepo.getSession(merchantId);
                    if (sess?.owner_phone) {
                        if (upsertPhoneContact(sess.owner_phone, { name: 'Owner Toko', notify: 'Owner' })) dirty = true;
                    }
                } catch (e) {}

                if (dirty) scheduleSaveContacts();
            };

            sessionData.mergeKnownContacts = mergeKnownContacts;
            mergeKnownContacts().catch(() => {});

            const resolveAndStoreLid = async (lidJid, info = {}) => {
                if (!lidJid || !lidJid.endsWith('@lid')) return;
                const lidUser = lidJid.split('@')[0].split(':')[0];
                let phone = reverseLidMap.get(lidUser) || '';
                if (!phone) {
                    const resolved = resolveLidToPhone(merchantId, lidJid);
                    if (resolved?.realJid?.endsWith('@s.whatsapp.net')) {
                        phone = normalizePhoneDigits(resolved.phone);
                    }
                }
                if (!phone && sessionData.socket?.signalRepository?.lidMapping?.getPNForLID) {
                    try {
                        const pnJid = await sessionData.socket.signalRepository.lidMapping.getPNForLID(lidJid);
                        phone = normalizePhoneDigits(pnJid);
                    } catch (e) {}
                }
                if (phone) {
                    reverseLidMap.set(lidUser, phone);
                    if (upsertPhoneContact(phone, { ...info, lid: lidJid })) {
                        scheduleSaveContacts();
                    }
                }
            };

            const processContactList = (contactList) => {
                if (!Array.isArray(contactList)) return;
                let countNew = 0;
                for (const c of contactList) {
                    if (!c || !c.id) continue;
                    if (c.id.endsWith('@g.us') || c.id.endsWith('@newsletter') || c.id === 'status@broadcast') continue;

                    const info = {
                        name: c.name || c.verifiedName || c.notify || '',
                        notify: c.notify || '',
                        lid: c.lid || (c.id.endsWith('@lid') ? c.id : undefined)
                    };

                    const explicitPhone = normalizePhoneDigits(c.phoneNumber);
                    if (explicitPhone) {
                        if (upsertPhoneContact(explicitPhone, info)) countNew++;
                        continue;
                    }

                    if (c.id.endsWith('@s.whatsapp.net')) {
                        const userPart = c.id.split('@')[0].split(':')[0];
                        if (reverseLidMap.has(userPart)) {
                            if (upsertPhoneContact(reverseLidMap.get(userPart), { ...info, lid: `${userPart}@lid` })) countNew++;
                        } else if (upsertPhoneContact(userPart, info)) {
                            countNew++;
                        }
                        continue;
                    }

                    if (c.id.endsWith('@lid')) {
                        resolveAndStoreLid(c.id, info).catch(() => {});
                    }
                }
                if (countNew > 0) {
                    scheduleSaveContacts();
                }
            };

            const connectSocket = async () => {
                if (sessionData.cancelled || this.sessions.get(merchantId) !== sessionData) return;
                try {
                    // Tutup dan bersihkan socket sebelumnya secara aman sebelum membangun koneksi baru
                    if (sessionData.socket) {
                        try {
                            if (typeof sessionData.socket.destroySocket === 'function') {
                                sessionData.socket.destroySocket();
                            } else {
                                sessionData.socket.ev.removeAllListeners();
                                sessionData.socket.ws?.close();
                                sessionData.socket.end();
                            }
                        } catch (e) {}
                        sessionData.socket = null;
                    }

                    const socket = await buildSocket(merchantId, { mode, phoneNumber, ...options }, {
                        onQr: (qrDataUrl) => {
                            if (sessionData.cancelled || this.sessions.get(merchantId) !== sessionData) return;
                            sessionData.qr = qrDataUrl;
                            sessionData.status = 'PAIRING';
                            if (!isResolved && mode === 'qr') {
                                isResolved = true;
                                resolve({ status: 'PAIRING', mode: 'qr', qr: qrDataUrl, merchantId });
                            }
                        },
                        onPairingCode: (code) => {
                            if (sessionData.cancelled || this.sessions.get(merchantId) !== sessionData) return;
                            sessionData.pairingCode = code;
                            sessionData.status = 'PAIRING';
                            if (!isResolved && mode === 'pairing') {
                                isResolved = true;
                                resolve({ status: 'PAIRING', mode: 'pairing', pairingCode: code, merchantId });
                            }
                        },
                        onPairingError: (err) => {
                            if (sessionData.cancelled || this.sessions.get(merchantId) !== sessionData) return;
                            sessionData.cancelled = true;
                            if (sessionData.reconnectTimer) {
                                clearTimeout(sessionData.reconnectTimer);
                                sessionData.reconnectTimer = null;
                            }
                            sessionData.status = 'DISCONNECTED';
                            sessionData.pairingCode = null;
                            sessionRepo.updateStatus(merchantId, 'DISCONNECTED', { qr_code: null, pairing_code: null }).catch(() => {});
                            if (!isResolved) {
                                isResolved = true;
                                reject(err);
                            }
                        },
                        onOpen: (user) => {
                            if (sessionData.cancelled || this.sessions.get(merchantId) !== sessionData) return;
                            if (sessionData.reconnectTimer) {
                                clearTimeout(sessionData.reconnectTimer);
                                sessionData.reconnectTimer = null;
                            }
                            sessionData.reconnectAttempts = 0;
                            sessionData.status = 'CONNECTED';
                            sessionData.qr = null;
                            sessionData.pairingCode = null;
                            sessionData.phoneNumber = user?.id?.split(':')[0]?.replace(/\D/g, '') || phoneNumber;
                            mergeKnownContacts().catch(() => {});

                            // Tarik sinkronisasi App State kontak WhatsApp terbaru (cooldown 60 detik agar reconnect tidak spam)
                            const now = Date.now();
                            if (sessionData.socket?.resyncAppState && (now - sessionData.lastAppStateSyncAt > 60000)) {
                                sessionData.lastAppStateSyncAt = now;
                                setTimeout(() => {
                                    sessionData.socket?.resyncAppState?.(['critical_unblock_low', 'regular_high'], false).catch(() => {});
                                }, 2500);
                            }

                            if (!isResolved) {
                                isResolved = true;
                                resolve({ status: 'CONNECTED', phoneNumber: sessionData.phoneNumber, merchantId });
                            }
                        },
                        onLogout: async () => {
                            if (sessionData.cancelled || this.sessions.get(merchantId) !== sessionData) return;
                            if (sessionData.reconnectTimer) {
                                clearTimeout(sessionData.reconnectTimer);
                                sessionData.reconnectTimer = null;
                            }
                            await this.cleanupSession(merchantId);
                        },
                        onReconnect: (statusCode) => {
                            if (sessionData.cancelled || this.sessions.get(merchantId) !== sessionData) return;
                            if (sessionData.reconnectTimer) {
                                clearTimeout(sessionData.reconnectTimer);
                                sessionData.reconnectTimer = null;
                            }

                            const isRegistered = Boolean(sessionData.socket?.authState?.creds?.registered);
                            // > Hentikan reconnect jika sesi belum tertaut dan pairing kedaluwarsa atau gagal berulang
                            if (!isRegistered && ((statusCode === 408 && (sessionData.pairingCode || sessionData.qr)) || sessionData.reconnectAttempts >= 3)) {
                                sessionData.status = 'DISCONNECTED';
                                sessionData.qr = null;
                                sessionData.pairingCode = null;
                                sessionRepo.updateStatus(merchantId, 'DISCONNECTED', { qr_code: null, pairing_code: null }).catch(() => {});
                                if (!isResolved) {
                                    isResolved = true;
                                    reject(new Error(`Koneksi WhatsApp gagal (${statusCode || 'unknown'}). Silakan coba lagi.`));
                                }
                                return;
                            }

                            sessionData.reconnectAttempts += 1;
                            const delay = (statusCode === 515)
                                ? 1000
                                : Math.min(2000 * Math.pow(2, sessionData.reconnectAttempts - 1), 30000);
                            console.log(`[SessionManager][${merchantId}] Menyambungkan kembali (reconnecting) dalam ${delay / 1000} detik (code: ${statusCode})...`);
                            sessionData.status = 'CONNECTING';
                            sessionData.reconnectTimer = setTimeout(() => {
                                sessionData.reconnectTimer = null;
                                connectSocket();
                            }, delay);
                        },
                        onMessage: (messageUpsert) => {
                            // Catat pengirim chat pribadi sebagai kontak yang valid agar tersimpan di statusJidList
                            if (Array.isArray(messageUpsert?.messages)) {
                                let addedFromMsg = false;
                                for (const msg of messageUpsert.messages) {
                                    const rJid = msg?.key?.remoteJid;
                                    if (!rJid || rJid.endsWith('@g.us') || rJid.endsWith('@newsletter') || rJid === 'status@broadcast') continue;
                                    const resolved = resolveLidToPhone(merchantId, rJid, msg);
                                    if (resolved?.realJid?.endsWith('@s.whatsapp.net')) {
                                        if (upsertPhoneContact(resolved.phone, {
                                            notify: !msg?.key?.fromMe ? (msg.pushName || '') : '',
                                            lid: resolved.isLid ? rJid : undefined
                                        })) addedFromMsg = true;
                                    }
                                }
                                if (addedFromMsg) scheduleSaveContacts();
                            }
                            if (this.messageHandler && sessionData.socket) {
                                this.messageHandler(merchantId, sessionData.socket, messageUpsert);
                            }
                        },
                        onMessagingHistorySet: (payload) => {
                            if (payload?.contacts && Array.isArray(payload.contacts)) {
                                console.log(`[SessionManager][${merchantId}] Menerima sinkronisasi ${payload.contacts.length} kontak WhatsApp`);
                                processContactList(payload.contacts);
                            }
                            if (payload?.chats && Array.isArray(payload.chats)) {
                                let countChat = 0;
                                for (const ch of payload.chats) {
                                    if (!ch?.id) continue;
                                    if (ch.id.endsWith('@s.whatsapp.net')) {
                                        const userPart = ch.id.split('@')[0].split(':')[0];
                                        const phone = reverseLidMap.get(userPart) || userPart;
                                        if (upsertPhoneContact(phone, { name: ch.name || '' })) countChat++;
                                    } else if (ch.id.endsWith('@lid')) {
                                        resolveAndStoreLid(ch.id, { name: ch.name || '' }).catch(() => {});
                                    }
                                }
                                if (countChat > 0) scheduleSaveContacts();
                            }
                        },
                        onContactsUpsert: (contacts) => {
                            processContactList(contacts);
                        },
                        onContactsUpdate: (updates) => {
                            if (!Array.isArray(updates)) return;
                            let changed = false;
                            for (const u of updates) {
                                if (!u || !u.id) continue;
                                if (u.id.endsWith('@lid')) {
                                    resolveAndStoreLid(u.id, { name: u.name || '', notify: u.notify || '' }).catch(() => {});
                                    continue;
                                }
                                if (u.id.endsWith('@s.whatsapp.net') && sessionData.contacts.has(u.id)) {
                                    const curr = sessionData.contacts.get(u.id);
                                    if (u.name && u.name !== curr.name) { curr.name = u.name; changed = true; }
                                    if (u.notify && u.notify !== curr.notify) { curr.notify = u.notify; changed = true; }
                                    sessionData.contacts.set(u.id, curr);
                                }
                            }
                            if (changed) scheduleSaveContacts();
                        },
                        onChatsUpsert: (chats) => {
                            if (!Array.isArray(chats)) return;
                            let countChat = 0;
                            for (const ch of chats) {
                                if (!ch?.id) continue;
                                if (ch.id.endsWith('@s.whatsapp.net')) {
                                    const userPart = ch.id.split('@')[0].split(':')[0];
                                    const phone = reverseLidMap.get(userPart) || userPart;
                                    if (upsertPhoneContact(phone, { name: ch.name || '' })) countChat++;
                                } else if (ch.id.endsWith('@lid')) {
                                    resolveAndStoreLid(ch.id, { name: ch.name || '' }).catch(() => {});
                                }
                            }
                            if (countChat > 0) scheduleSaveContacts();
                        },
                        onChatsUpdate: (updates) => {
                            if (!Array.isArray(updates)) return;
                            for (const ch of updates) {
                                if (ch?.id && ch.id.endsWith('@lid')) {
                                    resolveAndStoreLid(ch.id, { name: ch.name || '' }).catch(() => {});
                                }
                            }
                        },
                        onLidMappingUpdate: (mapping) => {
                            const items = Array.isArray(mapping) ? mapping : [mapping];
                            let changed = false;
                            for (const m of items) {
                                if (!m?.lid || !m?.pn) continue;
                                const lidUser = String(m.lid).split('@')[0].split(':')[0];
                                const phone = normalizePhoneDigits(m.pn);
                                if (lidUser && phone) {
                                    reverseLidMap.set(lidUser, phone);
                                    const fakeJid = `${lidUser}@s.whatsapp.net`;
                                    if (sessionData.contacts.has(fakeJid)) {
                                        sessionData.contacts.delete(fakeJid);
                                        changed = true;
                                    }
                                    if (upsertPhoneContact(phone, { lid: m.lid })) changed = true;
                                }
                            }
                            if (changed) scheduleSaveContacts();
                        }
                    });

                    sessionData.socket = socket;
                } catch (err) {
                    console.error(`[SessionManager] Error saat connectSocket ${merchantId}:`, err);
                    if (!isResolved) {
                        isResolved = true;
                        reject(err);
                    }
                }
            };

            await connectSocket();

            // Timeout fallback jika tidak ada respon QR/Pairing dalam 25 detik
            setTimeout(() => {
                if (!isResolved) {
                    isResolved = true;
                    resolve({
                        status: sessionData.status,
                        qr: sessionData.qr,
                        pairingCode: sessionData.pairingCode,
                        merchantId
                    });
                }
            }, 25000);
        });
    }

    /**
     * Mengambil status sesi merchant saat ini
     */
    async getSessionStatus(merchantId) {
        const inMem = this.sessions.get(merchantId);
        const inDb = await sessionRepo.getSession(merchantId);

        return {
            merchantId,
            status: inMem?.status || inDb?.status || 'DISCONNECTED',
            phoneNumber: inMem?.phoneNumber || inDb?.phone_number || null,
            ownerPhone: inDb?.owner_phone || null,
            qr: inMem ? inMem.qr : (inDb?.qr_code || null),
            pairingCode: inMem ? inMem.pairingCode : (inDb?.pairing_code || null),
            botName: inDb?.bot_name || 'KitaOrder',
            greetingMessage: inDb?.greeting_message || null,
            contactsCount: this.getContactsCount(merchantId)
        };
    }

    /**
     * Mengambil daftar kontak buku telepon WhatsApp untuk merchant tertentu
     */
    getContacts(merchantId) {
        const session = this.sessions.get(merchantId);
        if (session && session.contacts && session.contacts.size > 0) {
            return Array.from(session.contacts.values());
        }

        // Fallback: baca dari contacts.json di disk jika tersedia
        const contactsPath = path.join(config.sessionsDir, merchantId, 'contacts.json');
        if (fs.existsSync(contactsPath)) {
            try {
                const list = JSON.parse(fs.readFileSync(contactsPath, 'utf8'));
                if (Array.isArray(list)) return list;
            } catch (e) {
                console.warn(`[SessionManager] Gagal baca contacts.json fallback:`, e.message);
            }
        }
        return [];
    }

    /**
     * Mengambil jumlah kontak tersimpan
     */
    getContactsCount(merchantId) {
        const session = this.sessions.get(merchantId);
        if (session && session.contacts) {
            return session.contacts.size;
        }
        const contactsPath = path.join(config.sessionsDir, merchantId, 'contacts.json');
        if (fs.existsSync(contactsPath)) {
            try {
                const list = JSON.parse(fs.readFileSync(contactsPath, 'utf8'));
                if (Array.isArray(list)) return list.length;
            } catch (e) {}
        }
        return 0;
    }

    /**
     * Menambahkan atau memperbarui banyak kontak sekaligus (manual / impor .vcf / daftar nomor)
     */
    addContactsBulk(merchantId, contactInputs = []) {
        if (!Array.isArray(contactInputs)) return { added: 0, total: this.getContactsCount(merchantId), items: [] };

        const sessionDir = path.join(config.sessionsDir, merchantId);
        const contactsPath = path.join(sessionDir, 'contacts.json');
        const session = this.sessions.get(merchantId);

        // Muat daftar dari memori atau disk agar sinkron
        const map = new Map();
        if (session?.contacts) {
            for (const [k, v] of session.contacts.entries()) map.set(k, v);
        } else if (fs.existsSync(contactsPath)) {
            try {
                const list = JSON.parse(fs.readFileSync(contactsPath, 'utf8'));
                if (Array.isArray(list)) {
                    for (const c of list) {
                        if (c && c.id) map.set(c.id, c);
                    }
                }
            } catch (e) {}
        }

        let added = 0;
        const savedItems = [];
        for (const raw of contactInputs) {
            const phone = normalizePhoneDigits(raw?.phoneNumber || raw?.phone || raw?.id || raw);
            if (!phone) continue;
            const jid = `${phone}@s.whatsapp.net`;
            const existing = map.get(jid);
            const name = (typeof raw === 'object' ? (raw?.name || '') : '').trim();
            const notify = (typeof raw === 'object' ? (raw?.notify || '') : '').trim();
            const item = {
                id: jid,
                name: name || existing?.name || '',
                notify: notify || existing?.notify || '',
                phoneNumber: phone,
                ...(existing?.lid ? { lid: existing.lid } : {})
            };
            if (!existing) added++;
            map.set(jid, item);
            if (session) {
                if (!session.contacts) session.contacts = new Map();
                session.contacts.set(jid, item);
            }
            savedItems.push(item);
        }

        try {
            if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });
            fs.writeFileSync(contactsPath, JSON.stringify(Array.from(map.values()), null, 2), 'utf8');
        } catch (e) {
            console.error(`[SessionManager][${merchantId}] Gagal menulis contacts.json:`, e.message);
        }

        return { added, total: map.size, items: savedItems };
    }

    /**
     * Menambahkan atau memperbarui kontak manual
     */
    addContact(merchantId, contact) {
        const res = this.addContactsBulk(merchantId, [contact]);
        return res.items[0] || null;
    }

    /**
     * Sinkronkan ulang kontak dari buku telepon WA (App State), mapping LID, order, admin & owner
     */
    async syncContacts(merchantId) {
        const beforeCount = this.getContactsCount(merchantId);
        const session = this.sessions.get(merchantId);

        if (session?.mergeKnownContacts) {
            await session.mergeKnownContacts();
        } else {
            // Jika sesi belum aktif di memori, tetap gabungkan reverse LID map ke contacts.json di disk
            const lidMap = readReverseLidMap(merchantId);
            if (lidMap.size > 0) {
                const items = Array.from(lidMap.entries()).map(([lidUser, phone]) => ({
                    phoneNumber: phone,
                    lid: `${lidUser}@lid`
                }));
                this.addContactsBulk(merchantId, items);
            }
        }

        if (session?.socket && session.status === 'CONNECTED' && typeof session.socket.resyncAppState === 'function') {
            try {
                await session.socket.resyncAppState(['critical_unblock_low', 'regular_high'], false);
                // Beri jeda singkat agar event contacts.upsert/lid-mapping dari App State terproses
                await new Promise((r) => setTimeout(r, 1500));
                if (session.mergeKnownContacts) await session.mergeKnownContacts();
            } catch (e) {
                console.warn(`[SessionManager][${merchantId}] resyncAppState kontak dilewati:`, e.message);
            }
        }

        const afterCount = this.getContactsCount(merchantId);
        return {
            count: afterCount,
            added: Math.max(0, afterCount - beforeCount),
            botConnected: Boolean(session?.socket && session.status === 'CONNECTED')
        };
    }

    /**
     * Mengirim pesan via WhatsApp merchant tertentu
     */
    async sendMessage(merchantId, jid, content) {
        let session = this.sessions.get(merchantId);
        if (!session || !session.socket || session.status !== 'CONNECTED') {
            for (const [, s] of this.sessions.entries()) {
                if (s.status === 'CONNECTED' && s.socket) {
                    session = s;
                    break;
                }
            }
        }

        if (!session || !session.socket || session.status !== 'CONNECTED') {
            throw new Error(`Sesi WhatsApp merchant ${merchantId} belum aktif.`);
        }

        let targetJid = jid;
        if (!targetJid.includes('@')) {
            let clean = targetJid.replace(/\D/g, '');
            if (clean.startsWith('0')) clean = '62' + clean.substring(1);
            targetJid = `${clean}@s.whatsapp.net`;
        } else if (targetJid.endsWith('@lid')) {
            try {
                const { resolveLidToPhone } = require('../utils/jidHelper');
                const resolved = resolveLidToPhone(merchantId, targetJid);
                if (resolved.phone && resolved.realJid.endsWith('@s.whatsapp.net')) {
                    targetJid = resolved.realJid;
                }
            } catch (e) {}
        }

        const res = await session.socket.sendMessage(targetJid, content);
        try {
            const { logActivity } = require('../utils/logger');
            logActivity('OUTGOING_MESSAGE_SENT', {
                merchantId,
                targetJid,
                messageId: res?.key?.id,
                hasText: Boolean(content?.text || content?.caption)
            });
        } catch (e) {}
        try {
            const messageRouter = require('../handlers/messageRouter');
            if (res?.key?.id && messageRouter.trackBotMessage) {
                messageRouter.trackBotMessage(res.key.id);
            }
        } catch (e) {}
        return res;
    }

    /**
     * Logout dan hapus sesi auth dari disk
     */
    async cleanupSession(merchantId) {
        const session = this.sessions.get(merchantId);
        if (session) {
            session.cancelled = true;
            if (session.reconnectTimer) {
                clearTimeout(session.reconnectTimer);
                session.reconnectTimer = null;
            }
            if (session.socket) {
                try {
                    await session.socket.logout();
                } catch (e) { }
            }
        }
        this._disposeSessionState(merchantId);

        const sessionDir = path.join(config.sessionsDir, merchantId);
        if (fs.existsSync(sessionDir)) {
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }

        await sessionRepo.updateStatus(merchantId, 'DISCONNECTED', {
            qr_code: null,
            pairing_code: null
        });
        console.log(`[SessionManager] Sesi merchant ${merchantId} berhasil dibersihkan.`);
    }
}

module.exports = new SessionManager();
