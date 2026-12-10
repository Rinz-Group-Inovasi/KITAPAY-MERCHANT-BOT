const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const adminRepo = require('../database/repositories/adminRepo');
const sessionRepo = require('../database/repositories/sessionRepo');
const { logActivity } = require('./logger');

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

module.exports = {
    unwrapMessage,
    extractImageMessage,
    downloadImageBuffer,
    getStandbyAdminPhones,
    forwardImageToStandbyAdmins
};
