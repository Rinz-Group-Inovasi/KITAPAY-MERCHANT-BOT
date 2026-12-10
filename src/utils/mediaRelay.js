const fs = require('fs');
const path = require('path');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const adminRepo = require('../database/repositories/adminRepo');
const sessionRepo = require('../database/repositories/sessionRepo');
const { loadJson, saveJson } = require('../database/localStore');
const { logActivity } = require('./logger');

const PENDING_MEDIA_INDEX_FILE = 'pending_media_index.json';
const PENDING_MEDIA_DIR = path.join(__dirname, '..', '..', 'data', 'pending_media');
const PENDING_MEDIA_TTL_MS = 2 * 60 * 60 * 1000; // 2 jam

function ensurePendingMediaDir() {
    if (!fs.existsSync(PENDING_MEDIA_DIR)) {
        fs.mkdirSync(PENDING_MEDIA_DIR, { recursive: true });
    }
}

// > Buka Wrapper Pesan WhatsApp (Ephemeral, ViewOnce, DocumentWithCaption)
function unwrapMessage(message) {
    if (!message) return null;
    let m = message;
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    return m;
}

// > Deteksi Apakah Pesan Mengandung Gambar (imageMessage)
function extractImageMessage(message) {
    const m = unwrapMessage(message);
    if (!m) return null;
    return m.imageMessage || null;
}

// > Unduh Media Gambar dari Baileys Menjadi Buffer
async function downloadImageBuffer(socket, rawMessage) {
    if (!rawMessage || !extractImageMessage(rawMessage.message)) return null;
    try {
        const buffer = await downloadMediaMessage(
            rawMessage,
            'buffer',
            {},
            {
                reuploadRequest: socket?.updateMediaMessage
            }
        );
        return Buffer.isBuffer(buffer) ? buffer : null;
    } catch (err) {
        console.warn('[MediaRelay] Gagal mengunduh gambar dari WhatsApp:', err.message);
        return null;
    }
}

// > Ambil Daftar Nomor Admin yang Siaga (Aktif & auto_notify !== false)
async function getStandbyAdminPhones(merchantId) {
    const phones = new Set();
    try {
        const activeAdmins = await adminRepo.getActiveAdmins(merchantId);
        for (const adm of activeAdmins) {
            if (adm.auto_notify === false) continue;
            const clean = String(adm.phone || '').replace(/\D/g, '');
            if (clean) phones.add(clean);
        }
    } catch (err) {
        console.warn('[MediaRelay] Gagal ambil daftar admin siaga:', err.message);
    }

    if (phones.size === 0) {
        try {
            const sess = await sessionRepo.getSession(merchantId);
            const fallback = String(sess?.owner_phone || process.env.OWNER_PHONE_NUMBER || '').replace(/\D/g, '');
            if (fallback) phones.add(fallback);
        } catch (err) {}
    }

    return Array.from(phones);
}

// > Teruskan Gambar dari Pelanggan ke Admin yang Siaga Beserta Konteks Pesan
async function forwardImageToStandbyAdmins({
    merchantId,
    socket,
    rawMessage,
    customerPhone,
    customerName = 'Pelanggan',
    caption = '',
    contextLabel = 'Chat Pelanggan',
    targetAdminPhones = null,
    trackBotMessage = null
}) {
    if (!socket || !rawMessage) return { sentCount: 0 };

    const targets = Array.isArray(targetAdminPhones) && targetAdminPhones.length > 0
        ? targetAdminPhones.map(p => String(p || '').replace(/\D/g, '')).filter(Boolean)
        : await getStandbyAdminPhones(merchantId);

    if (targets.length === 0) return { sentCount: 0 };

    const cleanCustPhone = String(customerPhone || '').replace(/\D/g, '');
    const adminCaption =
        `🖼️ *GAMBAR DARI PELANGGAN*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `• *Pelanggan* : ${customerName || 'Pelanggan'} (+${cleanCustPhone})\n` +
        `• *Konteks*   : ${contextLabel}\n` +
        `• *Caption*   : ${caption ? caption : '_Tanpa teks_'}\n` +
        `• *Chat*      : https://wa.me/${cleanCustPhone}`;

    const imageBuffer = await downloadImageBuffer(socket, rawMessage);
    let sentCount = 0;

    for (const adminPhone of targets) {
        const adminJid = `${adminPhone}@s.whatsapp.net`;
        try {
            const payload = imageBuffer
                ? { image: imageBuffer, caption: adminCaption }
                : { text: `${adminCaption}\n\n⚠️ _Catatan: File gambar gagal diunduh otomatis oleh bot, silakan cek chat pelanggan._` };

            const res = await socket.sendMessage(adminJid, payload);
            if (res?.key?.id && typeof trackBotMessage === 'function') {
                trackBotMessage(res.key.id);
            }
            sentCount++;
        } catch (err) {
            console.warn(`[MediaRelay] Gagal meneruskan gambar ke admin +${adminPhone}:`, err.message);
        }
    }

    logActivity('IMAGE_FORWARDED_TO_STANDBY_ADMIN', {
        merchantId,
        customerPhone: cleanCustPhone,
        contextLabel,
        targetCount: targets.length,
        sentCount,
        hasBuffer: Boolean(imageBuffer)
    });

    return { sentCount, hasBuffer: Boolean(imageBuffer) };
}

// > Simpan Gambar Pelanggan Sementara Sampai Pembayaran Berstatus Lunas (PAID)
async function savePendingCustomerImage({ merchantId, customerPhone, socket, rawMessage, caption = '' }) {
    if (!socket || !rawMessage) return { saved: false };
    const cleanPhone = String(customerPhone || '').replace(/\D/g, '');
    if (!cleanPhone) return { saved: false };

    const imageBuffer = await downloadImageBuffer(socket, rawMessage);
    if (!imageBuffer) return { saved: false };

    ensurePendingMediaDir();
    const key = `${merchantId}:${cleanPhone}`;
    const index = loadJson(PENDING_MEDIA_INDEX_FILE, {});
    const now = Date.now();
    const existing = Array.isArray(index[key])
        ? index[key].filter(item => item && (now - Number(item.createdAt || 0)) < PENDING_MEDIA_TTL_MS)
        : [];

    const fileName = `${merchantId.slice(0, 8)}_${cleanPhone}_${now}_${Math.random().toString(36).slice(2, 6)}.jpg`;
    const filePath = path.join(PENDING_MEDIA_DIR, fileName);
    fs.writeFileSync(filePath, imageBuffer);

    existing.push({
        filePath,
        caption: String(caption || '').trim(),
        createdAt: now
    });

    // Simpan maksimal 5 gambar terbaru per pelanggan
    const trimmed = existing.slice(-5);
    index[key] = trimmed;
    saveJson(PENDING_MEDIA_INDEX_FILE, index);

    logActivity('IMAGE_QUEUED_UNTIL_PAID', {
        merchantId,
        customerPhone: cleanPhone,
        queuedCount: trimmed.length,
        hasCaption: Boolean(caption)
    });

    return { saved: true, queuedCount: trimmed.length };
}

// > Kirim Gambar Pelanggan yang Tersimpan ke Admin Siaga Setelah Pembayaran Lunas (PAID)
async function consumeAndSendPendingImages({
    merchantId,
    customerPhone,
    invoiceCode,
    productSummary = '',
    customerName = 'Pelanggan',
    notes = '',
    sendFn = null
}) {
    const cleanPhone = String(customerPhone || '').replace(/\D/g, '');
    if (!cleanPhone) return { sentCount: 0 };

    const key = `${merchantId}:${cleanPhone}`;
    const index = loadJson(PENDING_MEDIA_INDEX_FILE, {});
    const now = Date.now();
    const items = Array.isArray(index[key])
        ? index[key].filter(item => item && (now - Number(item.createdAt || 0)) < PENDING_MEDIA_TTL_MS)
        : [];

    if (items.length === 0) return { sentCount: 0 };

    const targets = await getStandbyAdminPhones(merchantId);
    if (targets.length === 0 || typeof sendFn !== 'function') return { sentCount: 0 };

    let sentCount = 0;
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item.filePath || !fs.existsSync(item.filePath)) continue;

        let buffer = null;
        try {
            buffer = fs.readFileSync(item.filePath);
        } catch {
            continue;
        }

        const captionText =
            `🖼️ *LAMPIRAN GAMBAR PESANAN LUNAS (${i + 1}/${items.length})*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `• *No. Invoice* : *${invoiceCode}*\n` +
            `• *Produk*      : ${productSummary || '-'}\n` +
            `• *Pelanggan*   : ${customerName || 'Pelanggan'} (+${cleanPhone})\n` +
            `• *Caption*     : ${item.caption || notes || '_Tanpa teks_'}\n` +
            `• *Chat*        : https://wa.me/${cleanPhone}`;

        for (const adminPhone of targets) {
            try {
                await sendFn(merchantId, adminPhone, { image: buffer, caption: captionText });
                sentCount++;
            } catch (err) {
                console.warn(`[MediaRelay] Gagal kirim gambar lunas ke admin +${adminPhone}:`, err.message);
            }
        }

        try {
            fs.unlinkSync(item.filePath);
        } catch {}
    }

    delete index[key];
    saveJson(PENDING_MEDIA_INDEX_FILE, index);

    logActivity('PAID_IMAGES_SENT_TO_STANDBY_ADMIN', {
        merchantId,
        invoiceCode,
        customerPhone: cleanPhone,
        imageCount: items.length,
        sentCount
    });

    return { sentCount };
}

module.exports = {
    unwrapMessage,
    extractImageMessage,
    downloadImageBuffer,
    getStandbyAdminPhones,
    forwardImageToStandbyAdmins,
    savePendingCustomerImage,
    consumeAndSendPendingImages
};

