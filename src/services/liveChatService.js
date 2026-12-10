const { loadJson, saveJson } = require('../database/localStore');
const { logActivity } = require('../utils/logger');

const SESSIONS_FILE = 'bot_live_sessions.json';

class LiveChatService {
    constructor() {
        this.activeSessions = new Map(); // sessionId -> session
        this.byCustomer = new Map();     // customerPhone -> sessionId
        this.byAdmin = new Map();        // adminPhone -> sessionId
        this.loadPersistedSessions();
    }

    loadPersistedSessions() {
        try {
            const data = loadJson(SESSIONS_FILE, { sessions: [] });
            if (Array.isArray(data.sessions)) {
                const now = Date.now();
                const THREE_HOURS = 3 * 60 * 60 * 1000;
                for (const sess of data.sessions) {
                    if (sess.status === 'ACTIVE') {
                        const lastTime = new Date(sess.lastActivityAt || sess.startedAt).getTime();
                        if (now - lastTime < THREE_HOURS) {
                            this.activeSessions.set(sess.id, sess);
                            this.byCustomer.set(sess.customerPhone, sess.id);
                            this.byAdmin.set(sess.adminPhone, sess.id);
                        } else {
                            sess.status = 'CLOSED';
                            sess.closedReason = 'EXPIRED_TIMEOUT';
                        }
                    }
                }
            }
        } catch (e) {
            console.warn('[LiveChatService] Gagal memuat sesi chat persisten:', e.message);
        }
    }

    persistSessions() {
        try {
            const list = Array.from(this.activeSessions.values());
            saveJson(SESSIONS_FILE, { sessions: list, updatedAt: new Date().toISOString() });
        } catch (e) {
            console.warn('[LiveChatService] Gagal menyimpan sesi chat:', e.message);
        }
    }

    cleanPhone(phone) {
        if (!phone) return '';
        let clean = String(phone).replace(/\D/g, '');
        if (clean.startsWith('08')) clean = '628' + clean.slice(2);
        return clean;
    }

    getSessionByCustomer(phone) {
        const clean = this.cleanPhone(phone);
        const sessId = this.byCustomer.get(clean);
        if (!sessId) return null;
        const sess = this.activeSessions.get(sessId);
        if (!sess || sess.status !== 'ACTIVE') {
            this.byCustomer.delete(clean);
            return null;
        }
        return sess;
    }

    getSessionByAdmin(phone) {
        const clean = this.cleanPhone(phone);
        const sessId = this.byAdmin.get(clean);
        if (!sessId) return null;
        const sess = this.activeSessions.get(sessId);
        if (!sess || sess.status !== 'ACTIVE') {
            this.byAdmin.delete(clean);
            return null;
        }
        return sess;
    }

    async startSession(merchantId, socket, params) {
        const {
            customerPhone: rawCustPhone,
            customerName = 'Pelanggan',
            customerJid,
            adminPhone: rawAdminPhone,
            adminName = 'Admin Toko',
            adminRole = 'general',
            adminRoleLabel = 'Admin',
            reason = 'Bantuan / Konsultasi'
        } = params;

        const customerPhone = this.cleanPhone(rawCustPhone);
        const adminPhone = this.cleanPhone(rawAdminPhone);

        if (!customerPhone || !adminPhone) {
            throw new Error('Nomor WhatsApp pelanggan dan admin wajib ada untuk membuka sesi.');
        }

        // Tutup sesi lama jika ada
        const existingCustSess = this.getSessionByCustomer(customerPhone);
        if (existingCustSess) {
            await this.endSession(existingCustSess, 'system', socket);
        }

        const existingAdminSess = this.getSessionByAdmin(adminPhone);
        if (existingAdminSess) {
            await this.endSession(existingAdminSess, 'system', socket);
        }

        const sessionId = `live_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const session = {
            id: sessionId,
            merchantId,
            customerPhone,
            customerName: customerName.trim() || 'Pelanggan',
            customerJid: customerJid || `${customerPhone}@s.whatsapp.net`,
            adminPhone,
            adminName,
            adminRole,
            adminRoleLabel,
            reason: reason || 'Bantuan Langsung',
            status: 'ACTIVE',
            startedAt: new Date().toISOString(),
            lastActivityAt: new Date().toISOString(),
            messageCount: 0
        };

        this.activeSessions.set(sessionId, session);
        this.byCustomer.set(customerPhone, sessionId);
        this.byAdmin.set(adminPhone, sessionId);
        this.persistSessions();

        logActivity('LIVE_CHAT_SESSION_STARTED', {
            sessionId,
            customerPhone,
            adminPhone,
            adminName,
            reason
        });

        const targetCustJid = session.customerJid || `${customerPhone}@s.whatsapp.net`;
        const targetAdminJid = `${adminPhone}@s.whatsapp.net`;

        // 1. Kirim pesan pengantar ke Pelanggan
        const customerNotice = `Halo Kak ${session.customerName}! Obrolan Kakak sekarang sudah tersambung langsung dengan *${session.adminName}* (${session.adminRoleLabel}) melalui chat bot ini ya.\n\n` +
            `Silakan ketik pertanyaan atau konsultasi Kakak di sini. Kak ${session.adminName} akan langsung membalasnya via chat ini.\n\n` +
            `_(Ketik *!selesai* kapan saja jika sesi tanya jawab sudah selesai ya kak)_`;

        // 2. Kirim pesan notifikasi pembukaan sesi ke WhatsApp Admin
        const adminNotice = `🔔 *SESI LIVE CHAT TERHUBUNG*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `• *Pelanggan* : *${session.customerName}* (+${customerPhone})\n` +
            `• *Divisi*    : *${session.adminRoleLabel}*\n` +
            `• *Topik*     : ${session.reason}\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `💬 *Cara Membalas:*\n` +
            `Cukup balas pesan ini secara langsung! Pesan balasan Anda akan otomatis disampaikan oleh bot ke chat pembeli tanpa memperlihatkan nomor HP pribadi Anda.\n\n` +
            `👉 Ketik *!selesai* jika sesi konsultasi dengan pelanggan ini sudah berakhir.`;

        try {
            const messageRouter = require('../handlers/messageRouter');
            if (socket) {
                const resCust = await socket.sendMessage(targetCustJid, { text: customerNotice });
                if (resCust?.key?.id && messageRouter.trackBotMessage) {
                    messageRouter.trackBotMessage(resCust.key.id);
                }

                const resAdmin = await socket.sendMessage(targetAdminJid, { text: adminNotice });
                if (resAdmin?.key?.id && messageRouter.trackBotMessage) {
                    messageRouter.trackBotMessage(resAdmin.key.id);
                }
            }
        } catch (err) {
            console.warn('[LiveChatService] Gagal mengirim pesan pembuka sesi:', err.message);
        }

        return session;
    }

    async endSession(session, endedBy = 'admin', socket = null) {
        if (!session || session.status !== 'ACTIVE') return;

        session.status = 'CLOSED';
        session.closedAt = new Date().toISOString();
        session.closedBy = endedBy;

        this.byCustomer.delete(session.customerPhone);
        this.byAdmin.delete(session.adminPhone);
        this.persistSessions();

        logActivity('LIVE_CHAT_SESSION_ENDED', {
            sessionId: session.id,
            customerPhone: session.customerPhone,
            adminPhone: session.adminPhone,
            endedBy
        });

        if (socket) {
            const messageRouter = require('../handlers/messageRouter');
            const targetCustJid = session.customerJid || `${session.customerPhone}@s.whatsapp.net`;
            const targetAdminJid = `${session.adminPhone}@s.whatsapp.net`;

            const customerEndMsg = `Sesi obrolan langsung dengan *${session.adminName}* telah diakhiri. Terima kasih banyak ya Kak! 🙏✨\n\n` +
                `Bot otomatis kembali siaga. Ketik *katalog* kapan saja jika ingin melihat daftar produk toko kami. 😊`;

            const adminEndMsg = `✅ Sesi live chat dengan pelanggan *${session.customerName}* (+${session.customerPhone}) telah selesai dan ditutup.\n` +
                `Bot WhatsApp kini kembali melayani secara otomatis.`;

            try {
                const r1 = await socket.sendMessage(targetCustJid, { text: customerEndMsg });
                if (r1?.key?.id && messageRouter.trackBotMessage) messageRouter.trackBotMessage(r1.key.id);

                const r2 = await socket.sendMessage(targetAdminJid, { text: adminEndMsg });
                if (r2?.key?.id && messageRouter.trackBotMessage) messageRouter.trackBotMessage(r2.key.id);
            } catch (e) {
                console.warn('[LiveChatService] Gagal kirim pesan penutupan sesi:', e.message);
            }
        }
    }

    async handleCustomerMessage(merchantId, socket, msgInfo, session) {
        const text = (msgInfo.text || '').trim();
        const lower = text.toLowerCase();

        // 1. Cek perintah akhiri sesi
        if (['!selesai', '!close', '!tutup', '!batal', '!exit', '!end'].includes(lower)) {
            await this.endSession(session, 'customer', socket);
            return true;
        }

        // 2. Teruskan pesan pelanggan ke nomor WhatsApp Admin
        session.lastActivityAt = new Date().toISOString();
        session.messageCount = (session.messageCount || 0) + 1;
        this.persistSessions();

        const relayToAdminText = `💬 *[Pesan dari ${session.customerName} (+${session.customerPhone})]:*\n${text}`;
        const targetAdminJid = `${session.adminPhone}@s.whatsapp.net`;

        try {
            const messageRouter = require('../handlers/messageRouter');
            if (msgInfo.hasImage && (msgInfo.imageRawMessage || msgInfo.rawMessage)) {
                const { forwardImageToStandbyAdmins } = require('../utils/mediaRelay');
                await forwardImageToStandbyAdmins({
                    merchantId,
                    socket,
                    rawMessage: msgInfo.imageRawMessage || msgInfo.rawMessage,
                    customerPhone: session.customerPhone,
                    customerName: session.customerName,
                    caption: text,
                    contextLabel: 'Sesi Live Chat',
                    targetAdminPhones: [session.adminPhone],
                    trackBotMessage: messageRouter.trackBotMessage
                });
            } else {
                const res = await socket.sendMessage(targetAdminJid, { text: relayToAdminText });
                if (res?.key?.id && messageRouter.trackBotMessage) {
                    messageRouter.trackBotMessage(res.key.id);
                }
            }
            logActivity('LIVE_CHAT_RELAY_CUSTOMER_TO_ADMIN', {
                sessionId: session.id,
                fromCustomer: session.customerPhone,
                toAdmin: session.adminPhone,
                hasImage: Boolean(msgInfo.hasImage),
                text
            });
        } catch (err) {
            console.error('[LiveChatService] Gagal meneruskan pesan pelanggan ke admin:', err.message);
        }

        return true;
    }

    async handleAdminMessage(merchantId, socket, msgInfo, session) {
        const text = (msgInfo.text || '').trim();
        const lower = text.toLowerCase();

        // 1. Cek perintah penutupan sesi oleh Admin
        if (['!selesai', '!close', '!tutup', '!exit', '!end'].includes(lower)) {
            await this.endSession(session, 'admin', socket);
            return true;
        }

        // 2. Cek status sesi aktif
        if (lower === '!sesi' || lower === '!status sesi') {
            const targetAdminJid = `${session.adminPhone}@s.whatsapp.net`;
            const infoText = `ℹ️ *Status Sesi Live Chat Aktif:*\n` +
                `• Pelanggan : ${session.customerName} (+${session.customerPhone})\n` +
                `• Divisi    : ${session.adminRoleLabel}\n` +
                `• Dimulai   : ${new Date(session.startedAt).toLocaleTimeString('id-ID')}\n` +
                `• Total Pesan : ${session.messageCount || 0}\n\n` +
                `Ketik *!selesai* untuk mengakhiri sesi chat ini.`;
            await socket.sendMessage(targetAdminJid, { text: infoText });
            return true;
        }

        // 3. Jika pesan adalah perintah admin toko (misal !stok, !tambahproduk), biarkan merchantFlow yang proses
        if (text.startsWith('!') && !['!balas'].includes(lower)) {
            return false;
        }

        // 4. Teruskan pesan balasan Admin ke chat Pelanggan
        session.lastActivityAt = new Date().toISOString();
        session.messageCount = (session.messageCount || 0) + 1;
        this.persistSessions();

        const relayToCustomerText = `*[${session.adminName} - ${session.adminRoleLabel}]:*\n${text}`;
        const targetCustJid = session.customerJid || `${session.customerPhone}@s.whatsapp.net`;

        try {
            const messageRouter = require('../handlers/messageRouter');
            const res = await socket.sendMessage(targetCustJid, { text: relayToCustomerText });
            if (res?.key?.id && messageRouter.trackBotMessage) {
                messageRouter.trackBotMessage(res.key.id);
            }
            logActivity('LIVE_CHAT_RELAY_ADMIN_TO_CUSTOMER', {
                sessionId: session.id,
                fromAdmin: session.adminPhone,
                toCustomer: session.customerPhone,
                text
            });
        } catch (err) {
            console.error('[LiveChatService] Gagal meneruskan balasan admin ke pelanggan:', err.message);
        }

        return true;
    }

    getActiveSessions(merchantId) {
        const list = [];
        for (const sess of this.activeSessions.values()) {
            if (sess.status === 'ACTIVE' && (!merchantId || sess.merchantId === merchantId)) {
                list.push(sess);
            }
        }
        return list;
    }
}

module.exports = new LiveChatService();

