const express = require('express');
const router = express.Router();
const groupService = require('../../services/groupService');

/**
 * GET /api/bot/groups/:merchantId
 * Mengambil daftar seluruh grup WhatsApp yang diikuti bot beserta status whitelist
 */
router.get('/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const groups = await groupService.getAvailableGroups(merchantId);
        return res.json({
            success: true,
            data: groups
        });
    } catch (err) {
        console.error('[Route: groups/:merchantId] Error:', err);
        return res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/bot/groups/toggle
 * Mengaktifkan atau menonaktifkan bot di grup tertentu
 * Body: { merchantId, groupJid, enabled: boolean, groupName?: string }
 */
router.post('/toggle', async (req, res) => {
    try {
        const { merchantId, groupJid, enabled, groupName } = req.body;
        if (!merchantId || !groupJid) {
            return res.status(400).json({ error: 'merchantId dan groupJid wajib disertakan.' });
        }

        const result = await groupService.toggleGroupWhitelist(
            merchantId,
            groupJid,
            Boolean(enabled),
            groupName || 'Grup WhatsApp'
        );

        return res.json({
            success: true,
            message: `Grup ${result.groupName} berhasil di-${enabled ? 'whitelist (Aktif)' : 'nonaktifkan'}.`,
            data: result
        });
    } catch (err) {
        console.error('[Route: groups/toggle] Error:', err);
        return res.status(500).json({ error: err.message });
    }
});

module.exports = router;

