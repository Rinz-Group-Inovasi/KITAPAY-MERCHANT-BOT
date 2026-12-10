const customerFlow = require('./customerFlow');
const merchantFlow = require('./merchantFlow');
const groupService = require('../services/groupService');
const sessionRepo = require('../database/repositories/sessionRepo');
const config = require('../../config');
const { logActivity } = require('../utils/logger');
const { resolveLidToPhone } = require('../utils/jidHelper');
const { extractImageMessage } = require('../utils/mediaRelay');

// Set untuk melacak ID pesan yang dikirim oleh bot sendiri agar tidak terjadi looping
const botSentMessageIds = new Set();

function trackBotMessage(id) {
    if (!id) return;
    botSentMessageIds.add(id);
    setTimeout(() => botSentMessageIds.delete(id), 30000);
}

/**
 * Ekstraksi isi teks pesan secara menyeluruh dari berbagai format WhatsApp
 */
function extractMessageText(message) {
    if (!message) return '';
    let m = message;
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;

    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.documentMessage?.caption ||
        m.buttonsResponseMessage?.selectedButtonId ||
        m.templateButtonReplyMessage?.selectedId ||
        m.listResponseMessage?.singleSelectReply?.selectedRowId ||
        m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson ||
        ''
    ).trim();
}

class MessageRouter {
    constructor() {
        this.trackBotMessage = trackBotMessage;
        this.debounceBuffers = new Map(); // key (merchantId:customerPhone) -> { texts, msgInfo, timer }
        this.debounceMs = 2000; // 2 detik jeda untuk menampung pesan beruntun (debouncing)
    }

    /**
     * Menampung pesan chat beruntun (debouncing) agar tidak memicu pemanggilan ganda ke AI
     * Meniru pola arsitektur BuilderBot untuk kenyamanan interaksi pengguna di WhatsApp
     */
    routeCustomerMessageWithDebounce(merchantId, socket, msgInfo) {
        const debounceKey = `${merchantId}:${msgInfo.customerPhone}`;
        const cleanLower = msgInfo.text.trim().toLowerCase();

        // Perintah cepat seperti batal/cancel/reset langsung diproses tanpa jeda
        if (['0', 'batal', 'cancel', 'reset', 'kembali'].includes(cleanLower)) {
            if (this.debounceBuffers.has(debounceKey)) {
                clearTimeout(this.debounceBuffers.get(debounceKey).timer);
                this.debounceBuffers.delete(debounceKey);
            }
            return customerFlow.handleMessage(merchantId, socket, msgInfo);
        }

        // Tampilkan indikator mengetik (composing) di WhatsApp seketika
        try {
            socket?.sendPresenceUpdate?.('composing', msgInfo.senderJid);
        } catch (e) {}

        if (this.debounceBuffers.has(debounceKey)) {
            const entry = this.debounceBuffers.get(debounceKey);
            clearTimeout(entry.timer);
            if (msgInfo.text) entry.texts.push(msgInfo.text);
            const preservedImageRaw = entry.imageRawMessage || (msgInfo.hasImage ? msgInfo.imageRawMessage || msgInfo.rawMessage : null);
            entry.imageRawMessage = preservedImageRaw;
            entry.msgInfo = {
                ...msgInfo,
                text: entry.texts.join('\n'),
                hasImage: Boolean(preservedImageRaw),
                imageRawMessage: preservedImageRaw
            };

            entry.timer = setTimeout(async () => {
                this.debounceBuffers.delete(debounceKey);
                try {
                    logActivity('ROUTING_TO_CUSTOMER_AI_FLOW_DEBOUNCED', {
                        customerPhone: entry.msgInfo.customerPhone,
                        combinedText: entry.msgInfo.text,
                        hasImage: entry.msgInfo.hasImage,
                        messageCount: entry.texts.length
                    });
                    await customerFlow.handleMessage(merchantId, socket, entry.msgInfo);
                } catch (err) {
                    logActivity('ERROR_DEBOUNCE_HANDLE', { error: err.message, stack: err.stack });
                }
            }, this.debounceMs);
        } else {
            const initialImageRaw = msgInfo.hasImage ? (msgInfo.imageRawMessage || msgInfo.rawMessage) : null;
            const entry = {
                texts: msgInfo.text ? [msgInfo.text] : [],
                imageRawMessage: initialImageRaw,
                msgInfo: {
                    ...msgInfo,
                    hasImage: Boolean(initialImageRaw),
                    imageRawMessage: initialImageRaw
                },
                timer: setTimeout(async () => {
                    this.debounceBuffers.delete(debounceKey);
                    try {
                        logActivity('ROUTING_TO_CUSTOMER_AI_FLOW', { text: entry.msgInfo.text, hasImage: entry.msgInfo.hasImage });
                        await customerFlow.handleMessage(merchantId, socket, entry.msgInfo);
                    } catch (err) {
                        logActivity('ERROR_HANDLE_MESSAGE', { error: err.message, stack: err.stack });
                    }
                }, this.debounceMs)
            };
            this.debounceBuffers.set(debounceKey, entry);
        }
    }

    async handleIncoming(merchantId, socket, messageUpsert) {
        if (!messageUpsert.messages || messageUpsert.messages.length === 0) return;

        const nowSec = Math.floor(Date.now() / 1000);
        for (const msg of messageUpsert.messages) {
            if (!msg || !msg.message) continue;
            // Skip stale offline-sync messages older than 2 minutes on reconnect
            const ts = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0);
            if (messageUpsert.type === 'append' && ts > 0 && (nowSec - ts) > 120) continue;
            await this._handleSingleMessage(merchantId, socket, msg);
        }
    }

    async _handleSingleMessage(merchantId, socket, msg) {

        logActivity('ROUTER_RECEIVED', {
            remoteJid: msg.key?.remoteJid,
            fromMe: msg.key?.fromMe,
            id: msg.key?.id,
            msgKeys: Object.keys(msg.message)
        });

        // Abaikan jika pesan ini adalah pesan balasan yang baru saja dikirim oleh bot itu sendiri
        if (msg.key.id && botSentMessageIds.has(msg.key.id)) {
            logActivity('IGNORE_BOT_SENT', { id: msg.key.id });
            return;
        }

        const senderJid = msg.key.remoteJid;
        if (!senderJid || 
            senderJid === 'status@broadcast' || 
            senderJid.endsWith('@newsletter')
        ) {
            return;
        }

        const isGroup = senderJid.endsWith('@g.us');

        // Ambil isi teks pesan dengan ekstraktor lengkap dan deteksi lampiran gambar
        const text = extractMessageText(msg.message);
        const hasImage = Boolean(extractImageMessage(msg.message));

        // Jika tidak ada teks dan bukan gambar (misal stiker tanpa caption atau reaction), abaikan
        if (!text && !hasImage) {
            logActivity('IGNORE_NO_TEXT', { keys: Object.keys(msg.message) });
            return;
        }

        // Ambil nomor bot yang sedang login
        const botPhone = (socket?.user?.id?.split(':')[0] || '').replace(/\D/g, '');
        const isFromMe = Boolean(msg.key.fromMe);

        // Resolve pengirim riil (menangani LID WhatsApp multi-device agar selalu memetakan ke nomor HP asli)
        const resolvedSender = resolveLidToPhone(merchantId, isGroup ? (msg.key.participant || senderJid) : senderJid, msg);
        const senderPhone = resolvedSender.phone;
        const targetReplyJid = isGroup ? senderJid : resolvedSender.replyJid;

        // Deteksi self-chat (user mencoba chat ke nomor dirinya sendiri untuk testing)
        // Self chat terjadi jika fromMe = true DAN (chat 1-on-1 dengan nomor bot, atau chat 'You' di WA)
        const isSelfChat = isFromMe && (!isGroup && (senderPhone === botPhone || senderJid.includes(botPhone)));

        // Jika pesan berasal dari pengirim 'fromMe' tapi bukan self-chat (misal bot mengirim chat ke orang lain), abaikan
        if (isFromMe && !isSelfChat) {
            logActivity('IGNORE_OUTGOING_TO_OTHER', { senderJid });
            return;
        }

        // Deteksi apakah pengirim adalah admin / owner toko
        const session = await sessionRepo.getSession(merchantId);
        const ownerPhone = (session?.owner_phone || process.env.OWNER_PHONE_NUMBER || '').replace(/\D/g, '');
        const isSuperAdmin = senderPhone === config.superAdminNumber.replace(/\D/g, '');
        const isOwner = (ownerPhone && senderPhone === ownerPhone) || isSuperAdmin;
        const isMerchantAdmin = isOwner;

        const lowerText = text.toLowerCase();

        logActivity('PROCESSING_MESSAGE', {
            merchantId,
            senderPhone,
            targetReplyJid,
            isGroup,
            isSelfChat,
            isOwner,
            text
        });

        // 1. PENANGANAN PERINTAH BOT DI GRUP
        if (isGroup) {
            const isBotOnCmd = ['!bot on', '!bot aktif', '!bot enable', '!bot izinkan', '!bot start'].includes(lowerText);
            const isBotOffCmd = ['!bot off', '!bot mati', '!bot disable', '!bot nonaktif', '!bot stop', '!bot mute'].includes(lowerText);
            const isBotStatusCmd = lowerText === '!bot status';

            if (isBotOnCmd || isBotOffCmd || isBotStatusCmd) {
                if (!isMerchantAdmin) {
                    await socket.sendMessage(senderJid, {
                        text: `⚠️ Perintah *!bot* hanya dapat dijalankan oleh pemilik toko (Admin/Owner).`
                    }, { quoted: msg });
                    return;
                }

                let groupName = 'Grup Ini';
                try {
                    const groupMeta = await socket.groupMetadata(senderJid);
                    if (groupMeta && groupMeta.subject) groupName = groupMeta.subject;
                } catch (e) {}

                if (isBotOnCmd) {
                    await groupService.toggleGroupWhitelist(merchantId, senderJid, true, groupName);
                    const reply = `✅ *Bot Toko Berhasil Diaktifkan di Grup Ini!*\n` +
                                  `━━━━━━━━━━━━━━━━━━━━\n` +
                                  `• *Grup*   : *${groupName}*\n` +
                                  `• *Status* : 🟢 *Aktif (Whitelisted)*\n\n` +
                                  `Anggota grup sekarang bisa:\n` +
                                  `👉 Ketik *katalog* untuk melihat produk toko\n` +
                                  `👉 Ketik *beli <produk> <jumlah>* untuk order produk\n\n` +
                                  `_Untuk menonaktifkan, ketik *!bot off*._`;
                    const res = await socket.sendMessage(senderJid, { text: reply }, { quoted: msg });
                    if (res?.key?.id) trackBotMessage(res.key.id);
                    return;
                }

                if (isBotOffCmd) {
                    await groupService.toggleGroupWhitelist(merchantId, senderJid, false, groupName);
                    const reply = `🛑 *Bot Toko Dinonaktifkan di Grup Ini.*\n` +
                                  `Bot tidak akan lagi merespon pesan di grup ini.\n` +
                                  `_Ketik *!bot on* kapan saja untuk mengaktifkan kembali._`;
                    const res = await socket.sendMessage(senderJid, { text: reply }, { quoted: msg });
                    if (res?.key?.id) trackBotMessage(res.key.id);
                    return;
                }

                if (isBotStatusCmd) {
                    const isAllowed = await groupService.isGroupWhitelisted(merchantId, senderJid);
                    const reply = `ℹ️ *Status Bot di Grup Ini:* ${isAllowed ? '🟢 *Aktif (Whitelisted)*' : '🔴 *Nonaktif (Mute)*'}\n` +
                                  `${isAllowed ? 'Ketik *!bot off* untuk mematikan.' : 'Ketik *!bot on* untuk mengaktifkan.'}`;
                    const res = await socket.sendMessage(senderJid, { text: reply }, { quoted: msg });
                    if (res?.key?.id) trackBotMessage(res.key.id);
                    return;
                }
            }

            // Cek Whitelist Grup
            const isAllowed = await groupService.isGroupWhitelisted(merchantId, senderJid);
            if (!isAllowed) {
                logActivity('IGNORE_GROUP_NOT_WHITELISTED', { senderJid });
                return;
            }

            const isGroupBotTrigger = text.startsWith('!') || 
                                     ['katalog', 'menu', 'daftar produk', 'pricelist', 'daftar harga'].includes(lowerText) ||
                                     lowerText.startsWith('beli ') ||
                                     lowerText.startsWith('pesan ');

            if (!isGroupBotTrigger) {
                return;
            }
        }

        const msgInfo = {
            senderJid: targetReplyJid,
            rawSenderJid: senderJid,
            customerPhone: senderPhone,
            text,
            hasImage,
            imageRawMessage: hasImage ? msg : null,
            isFromMe,
            isMerchantAdmin,
            isGroup,
            rawMessage: msg
        };

        try {
            // 0. SESI LIVE CHAT DUA ARAH (MULTI-ADMIN PROXY RELAY)
            // Menghubungkan pembeli dengan admin via nomor bot tanpa membocorkan nomor asli admin
            if (!isGroup) {
                const liveChatService = require('../services/liveChatService');

                // A. Sisi Admin: Jika pengirim adalah Admin yang sedang punya sesi live chat dengan pelanggan
                const activeSessionAdmin = liveChatService.getSessionByAdmin(senderPhone);
                if (activeSessionAdmin) {
                    const handled = await liveChatService.handleAdminMessage(merchantId, socket, msgInfo, activeSessionAdmin);
                    if (handled) return;
                }

                // B. Sisi Pelanggan: Jika pengirim adalah Pelanggan yang sedang punya sesi aktif dengan Admin
                const activeSessionCustomer = liveChatService.getSessionByCustomer(senderPhone);
                if (activeSessionCustomer) {
                    const handled = await liveChatService.handleCustomerMessage(merchantId, socket, msgInfo, activeSessionCustomer);
                    if (handled) return;
                }
            }

            // Perintah Admin Owner
            const isExplicitAdminCmd = text.startsWith('!admin') ||
                                       text.startsWith('!stok') ||
                                       text.startsWith('!listproduk') ||
                                       text.startsWith('!pesanan') ||
                                       text.startsWith('!setowner') ||
                                       text.startsWith('!owner') ||
                                       text.startsWith('!tambahproduk') ||
                                       text.startsWith('!iklan') ||
                                       text.startsWith('!broadcast') ||
                                       text.startsWith('!poststatus') ||
                                       text.startsWith('!statuswa') ||
                                       text.startsWith('!promosi');

            if (isMerchantAdmin && !isSelfChat && (isExplicitAdminCmd || (text.startsWith('!') && !text.startsWith('!beli') && !text.startsWith('!status') && !text.startsWith('!bot') && !text.startsWith('!katalog') && !text.startsWith('!menu')))) {
                logActivity('ROUTING_TO_MERCHANT_FLOW', { text });
                await merchantFlow.handleMessage(merchantId, socket, msgInfo);
                return;
            }

            // Alur Pelanggan (Customer Flow & AI Agent) dengan Message Debouncing (Buffer 2 Detik)
            this.routeCustomerMessageWithDebounce(merchantId, socket, msgInfo);
        } catch (err) {
            logActivity('ERROR_HANDLE_MESSAGE', { error: err.message, stack: err.stack });
        }
    }
}

module.exports = new MessageRouter();
