const path = require('path');
const fs = require('fs');
const config = require('../../config');
const { logActivity } = require('./logger');

// Cache in-memory untuk pemetaan LID ke nomor telepon
const lidCache = new Map();

/**
 * Menyelesaikan (resolve) WhatsApp LID (misal: 91895153832041@lid)
 * menjadi nomor telepon riil (misal: 6285282695970) dan target JID yang valid.
 *
 * @param {string} merchantId
 * @param {string} rawJid - JID pengirim (bisa berupa @s.whatsapp.net, @lid, atau @g.us)
 * @param {object} [msg] - Objek raw message dari Baileys
 * @returns {{ phone: string, realJid: string, replyJid: string, isLid: boolean }}
 */
function resolveLidToPhone(merchantId, rawJid, msg = null) {
    if (!rawJid) {
        return { phone: '', realJid: '', replyJid: '', isLid: false };
    }

    // 1. Jika sudah berupa nomor WhatsApp standar (@s.whatsapp.net)
    if (rawJid.endsWith('@s.whatsapp.net')) {
        const phone = rawJid.split('@')[0].split(':')[0].replace(/\D/g, '');
        return {
            phone,
            realJid: `${phone}@s.whatsapp.net`,
            replyJid: `${phone}@s.whatsapp.net`,
            isLid: false
        };
    }

    // 2. Jika grup, kita cek participant-nya
    if (rawJid.endsWith('@g.us')) {
        const participant = msg?.key?.participant || '';
        if (participant) {
            const resolvedParticipant = resolveLidToPhone(merchantId, participant, msg);
            return {
                phone: resolvedParticipant.phone,
                realJid: resolvedParticipant.realJid,
                replyJid: rawJid, // Kirim balasan tetap ke grup
                isLid: resolvedParticipant.isLid
            };
        }
        return {
            phone: '',
            realJid: rawJid,
            replyJid: rawJid,
            isLid: false
        };
    }

    // 3. Jika berupa @lid
    const isLid = rawJid.endsWith('@lid');
    const lidUser = rawJid.split('@')[0].split(':')[0].replace(/\D/g, '');

    // Cek cache
    const cacheKey = `${merchantId}:${lidUser}`;
    if (lidCache.has(cacheKey)) {
        const cachedPhone = lidCache.get(cacheKey);
        return {
            phone: cachedPhone,
            realJid: `${cachedPhone}@s.whatsapp.net`,
            replyJid: `${cachedPhone}@s.whatsapp.net`,
            isLid: true
        };
    }

    // Cek di metadata pesan Baileys
    if (msg) {
        if (msg.key?.participantPn) {
            const p = msg.key.participantPn.replace(/\D/g, '');
            if (p) {
                lidCache.set(cacheKey, p);
                return { phone: p, realJid: `${p}@s.whatsapp.net`, replyJid: `${p}@s.whatsapp.net`, isLid: true };
            }
        }
        if (msg.participantPn) {
            const p = msg.participantPn.replace(/\D/g, '');
            if (p) {
                lidCache.set(cacheKey, p);
                return { phone: p, realJid: `${p}@s.whatsapp.net`, replyJid: `${p}@s.whatsapp.net`, isLid: true };
            }
        }
        if (msg.key?.remoteJidAlt && msg.key.remoteJidAlt.endsWith('@s.whatsapp.net')) {
            const p = msg.key.remoteJidAlt.split('@')[0].split(':')[0].replace(/\D/g, '');
            if (p) {
                lidCache.set(cacheKey, p);
                return { phone: p, realJid: `${p}@s.whatsapp.net`, replyJid: `${p}@s.whatsapp.net`, isLid: true };
            }
        }
    }

    // Cek disk session folder: lid-mapping-<lidUser>_reverse.json
    try {
        const sessionDir = path.join(config.sessionsDir, merchantId);
        const reverseFile = path.join(sessionDir, `lid-mapping-${lidUser}_reverse.json`);
        if (fs.existsSync(reverseFile)) {
            const content = JSON.parse(fs.readFileSync(reverseFile, 'utf8'));
            const p = String(content).replace(/\D/g, '');
            if (p) {
                lidCache.set(cacheKey, p);
                logActivity('LID_RESOLVED_FROM_DISK', { lidUser, phone: p });
                return {
                    phone: p,
                    realJid: `${p}@s.whatsapp.net`,
                    replyJid: `${p}@s.whatsapp.net`,
                    isLid: true
                };
            }
        }
    } catch (e) {}

    // Cek contacts.json di session folder
    try {
        const sessionDir = path.join(config.sessionsDir, merchantId);
        const contactsFile = path.join(sessionDir, 'contacts.json');
        if (fs.existsSync(contactsFile)) {
            const contacts = JSON.parse(fs.readFileSync(contactsFile, 'utf8'));
            for (const c of Object.values(contacts)) {
                if (c.lid && (c.lid.includes(lidUser) || c.lid === rawJid)) {
                    const p = (c.id || c.phoneNumber || '').split('@')[0].split(':')[0].replace(/\D/g, '');
                    if (p) {
                        lidCache.set(cacheKey, p);
                        logActivity('LID_RESOLVED_FROM_CONTACTS', { lidUser, phone: p });
                        return {
                            phone: p,
                            realJid: `${p}@s.whatsapp.net`,
                            replyJid: `${p}@s.whatsapp.net`,
                            isLid: true
                        };
                    }
                }
            }
        }
    } catch (e) {}

    // Fallback: Jika sama sekali belum ada mapping, kembalikan JID asli
    return {
        phone: lidUser,
        realJid: rawJid,
        replyJid: rawJid,
        isLid
    };
}

module.exports = {
    resolveLidToPhone,
    lidCache
};

