const express = require('express');
const router = express.Router();
const adminRepo = require('../../database/repositories/adminRepo');

/**
 * GET /api/bot/admins/:merchantId
 * Mengambil daftar semua admin untuk merchant
 */
router.get('/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const admins = await adminRepo.getAdmins(merchantId);
        return res.json({
            success: true,
            data: admins
        });
    } catch (err) {
        console.error('[Route: admins/get] Error:', err);
        return res.status(500).json({ error: err.message || 'Gagal mengambil data admin.' });
    }
});

/**
 * POST /api/bot/admins/:merchantId
 * Menambah atau memperbarui admin
 * Body: { id?, name, phone, role, description?, is_active?, auto_notify? }
 */
router.post('/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const { name, phone, role } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ error: 'Nama admin wajib diisi.' });
        }
        if (!phone || !phone.trim()) {
            return res.status(400).json({ error: 'Nomor WhatsApp admin wajib diisi.' });
        }

        const saved = await adminRepo.saveAdmin(merchantId, req.body);
        return res.json({
            success: true,
            message: 'Data admin berhasil disimpan.',
            data: saved
        });
    } catch (err) {
        console.error('[Route: admins/post] Error:', err);
        return res.status(500).json({ error: err.message || 'Gagal menyimpan admin.' });
    }
});

/**
 * DELETE /api/bot/admins/:merchantId/:adminId
 * Menghapus admin
 */
router.delete('/:merchantId/:adminId', async (req, res) => {
    try {
        const { merchantId, adminId } = req.params;
        await adminRepo.deleteAdmin(merchantId, adminId);
        return res.json({
            success: true,
            message: 'Admin berhasil dihapus.'
        });
    } catch (err) {
        console.error('[Route: admins/delete] Error:', err);
        return res.status(500).json({ error: err.message || 'Gagal menghapus admin.' });
    }
});

/**
 * PATCH /api/bot/admins/:merchantId/:adminId/toggle
 * Mengubah status aktif / nonaktif admin
 */
router.patch('/:merchantId/:adminId/toggle', async (req, res) => {
    try {
        const { merchantId, adminId } = req.params;
        const updated = await adminRepo.toggleAdminStatus(merchantId, adminId);
        if (!updated) {
            return res.status(404).json({ error: 'Admin tidak ditemukan.' });
        }
        return res.json({
            success: true,
            message: `Status admin berhasil diubah menjadi ${updated.is_active ? 'Aktif' : 'Nonaktif'}.`,
            data: updated
        });
    } catch (err) {
        console.error('[Route: admins/toggle] Error:', err);
        return res.status(500).json({ error: err.message || 'Gagal mengubah status admin.' });
    }
});

/**
 * GET /api/bot/admins/sessions/:merchantId
 * Mengambil daftar sesi live chat aktif antara pelanggan dan admin
 */
router.get('/sessions/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const liveChatService = require('../../services/liveChatService');
        const activeSessions = liveChatService.getActiveSessions(merchantId);
        return res.json({
            success: true,
            data: activeSessions
        });
    } catch (err) {
        console.error('[Route: admins/sessions/get] Error:', err);
        return res.status(500).json({ error: err.message || 'Gagal mengambil sesi live chat.' });
    }
});

/**
 * POST /api/bot/admins/sessions/:sessionId/close
 * Menutup sesi live chat dari panel web
 */
router.post('/sessions/:sessionId/close', async (req, res) => {
    try {
        const { sessionId } = req.params;
        const liveChatService = require('../../services/liveChatService');
        const session = liveChatService.activeSessions.get(sessionId);
        if (!session) {
            return res.status(404).json({ error: 'Sesi live chat tidak ditemukan atau sudah berakhir.' });
        }
        const sessionManager = require('../../core/sessionManager');
        const socket = sessionManager.getSocket(session.merchantId);
        await liveChatService.endSession(session, 'web_dashboard', socket);
        return res.json({
            success: true,
            message: 'Sesi live chat berhasil diakhiri.'
        });
    } catch (err) {
        console.error('[Route: admins/sessions/close] Error:', err);
        return res.status(500).json({ error: err.message || 'Gagal menutup sesi live chat.' });
    }
});

module.exports = router;

