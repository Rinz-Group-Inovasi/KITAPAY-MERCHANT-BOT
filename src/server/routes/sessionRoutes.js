const express = require('express');
const router = express.Router();
const sessionManager = require('../../core/sessionManager');

/**
 * POST /api/bot/session/start
 * Request body: { merchantId, mode: 'qr' | 'pairing', phoneNumber: '0812xxx' }
 */
router.post('/start', async (req, res) => {
    try {
        const { merchantId, mode = 'qr', phoneNumber = '' } = req.body;
        if (!merchantId) {
            return res.status(400).json({ error: 'merchantId wajib diisi.' });
        }

        if (mode === 'pairing' && !phoneNumber) {
            return res.status(400).json({ error: 'phoneNumber wajib diisi untuk mode pairing.' });
        }

        const result = await sessionManager.startSession(merchantId, { mode, phoneNumber });
        return res.json({
            success: true,
            data: result
        });
    } catch (err) {
        console.error('[Route: session/start] Error:', err);
        return res.status(500).json({ error: err.message || 'Gagal memulai sesi.' });
    }
});

/**
 * GET /api/bot/session/status/:merchantId
 */
router.get('/status/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const status = await sessionManager.getSessionStatus(merchantId);
        return res.json({
            success: true,
            data: status
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/bot/session/settings/:merchantId
 * Body: { owner_phone, bot_name, greeting_message }
 */
router.post('/settings/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const { owner_phone, bot_name, greeting_message } = req.body;
        const sessionRepo = require('../../database/repositories/sessionRepo');

        let cleanOwnerPhone = owner_phone;
        if (cleanOwnerPhone) {
            cleanOwnerPhone = cleanOwnerPhone.replace(/\D/g, '');
            if (cleanOwnerPhone.startsWith('0')) cleanOwnerPhone = '62' + cleanOwnerPhone.substring(1);
        }

        const updated = await sessionRepo.updateStatus(merchantId, undefined, {
            owner_phone: cleanOwnerPhone,
            bot_name,
            greeting_message
        });

        return res.json({
            success: true,
            message: 'Pengaturan bot berhasil disimpan.',
            data: updated
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/bot/session/notify
 * Internal endpoint for KitaPay backend to send WhatsApp notifications
 */
router.post('/notify', async (req, res) => {
    try {
        const config = require('../../../config');
        const secret = req.headers['x-internal-secret'];
        if (!secret || secret !== config.kitapay.internalSecret) {
            return res.status(401).json({ error: 'Unauthorized internal secret.' });
        }

        const { phone, message, merchantId, senderPhone } = req.body || {};
        if (!phone || !message) {
            return res.status(400).json({ error: 'phone dan message wajib diisi.' });
        }

        let targetSession = null;

        // > Jika Diminta Pengirim Spesifik (Misal Bot Official 6281219363321), Wajib Pakai Sesi Nomor Tersebut
        if (senderPhone) {
            const cleanSender = String(senderPhone).replace(/\D/g, '');
            for (const sess of sessionManager.sessions.values()) {
                const connectedId = String(sess?.socket?.user?.id || '');
                const connectedDigits = connectedId.split(':')[0].split('@')[0].replace(/\D/g, '');
                if (sess && sess.status === 'CONNECTED' && sess.socket && connectedDigits === cleanSender) {
                    targetSession = sess;
                    break;
                }
            }
            if (!targetSession) {
                return res.status(503).json({
                    error: `Bot official KitaPay (${cleanSender}) sedang tidak terhubung.`
                });
            }
        }

        if (!targetSession) {
            targetSession = merchantId ? sessionManager.sessions.get(merchantId) : null;
        }
        if (!targetSession || targetSession.status !== 'CONNECTED' || !targetSession.socket) {
            const defaultId = process.env.DEFAULT_MERCHANT_UUID || '1a191778-415b-41e8-a532-b71ba0ce909b';
            targetSession = sessionManager.sessions.get(defaultId);
        }
        if (!targetSession || targetSession.status !== 'CONNECTED' || !targetSession.socket) {
            for (const sess of sessionManager.sessions.values()) {
                if (sess && sess.status === 'CONNECTED' && sess.socket) {
                    targetSession = sess;
                    break;
                }
            }
        }

        if (!targetSession || targetSession.status !== 'CONNECTED' || !targetSession.socket) {
            return res.status(503).json({ error: 'Tidak ada sesi WhatsApp bot yang terhubung.' });
        }

        let cleanPhone = String(phone).replace(/\D/g, '');
        if (cleanPhone.startsWith('0')) cleanPhone = '62' + cleanPhone.substring(1);
        if (!cleanPhone) {
            return res.status(400).json({ error: 'Nomor WhatsApp tidak valid.' });
        }

        const jid = `${cleanPhone}@s.whatsapp.net`;
        const sent = await targetSession.socket.sendMessage(jid, { text: String(message) });
        return res.json({ success: true, messageId: sent?.key?.id || null, to: cleanPhone });
    } catch (err) {
        console.error('[Route: session/notify] Error:', err);
        return res.status(500).json({ error: err.message || 'Gagal mengirim notifikasi WA.' });
    }
});

/**
 * POST /api/bot/session/logout/:merchantId
 */
router.post('/logout/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        await sessionManager.cleanupSession(merchantId);
        return res.json({
            success: true,
            message: `Sesi merchant ${merchantId} berhasil diputuskan.`
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

module.exports = router;

