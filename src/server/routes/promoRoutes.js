const express = require('express');
const router = express.Router();
const promotionService = require('../../services/promotionService');
const productRepo = require('../../database/repositories/productRepo');
const sessionRepo = require('../../database/repositories/sessionRepo');
const sessionManager = require('../../core/sessionManager');

/**
 * GET /api/bot/promo/preview/:merchantId
 * Memberikan live preview banner SVG & teks caption promo
 */
router.get('/preview/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const { code, type, customMessage, useCustomImage } = req.query;

        if (!code) {
            return res.status(400).json({ error: 'Parameter "code" (kode produk) wajib disertakan.' });
        }

        const product = await productRepo.getProductByCode(merchantId, code);
        if (!product) {
            return res.status(404).json({ error: `Produk "${code}" tidak ditemukan.` });
        }

        const session = sessionManager.sessions.get(merchantId);
        const botSession = await sessionRepo.getSession(merchantId);
        const merchantName = botSession?.business_name || 'KitaPay Merchant Store';
        const botPhone = session?.phoneNumber || botSession?.phone_number || '';

        const options = {
            promoType: type || 'promo',
            customMessage: customMessage || '',
            merchantName,
            botPhone,
            useCustomImage: useCustomImage === 'true'
        };

        const bannerSvg = promotionService.createBannerSvg(product, options);
        const caption = promotionService.buildCaption(product, options);

        res.json({
            success: true,
            product,
            caption,
            bannerSvg,
            options
        });
    } catch (err) {
        console.error('[PromoRoutes] Error preview:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/bot/promo/publish
 * Menerbitkan iklan ke Status WhatsApp dan/atau Grup WhatsApp
 */
router.post('/publish', async (req, res) => {
    try {
        const {
            merchantId,
            posterUrl,
            posterBase64,
            caption,
            productCode,
            promoType,
            customMessage,
            targets,
            targetGroupJids,
            useCustomImage
        } = req.body;

        if (!merchantId) {
            return res.status(400).json({ error: 'merchantId wajib disertakan.' });
        }

        if (!posterUrl && !posterBase64 && !productCode) {
            return res.status(400).json({ error: 'Poster gambar iklan wajib diunggah.' });
        }

        if (!caption && !productCode) {
            return res.status(400).json({ error: 'Teks iklan / caption wajib diisi.' });
        }

        if (!targets || !Array.isArray(targets) || targets.length === 0) {
            return res.status(400).json({ error: 'Pilih minimal satu target publikasi (status atau groups).' });
        }

        const result = await promotionService.executePromotion(merchantId, {
            posterUrl,
            posterBase64,
            caption,
            productCode,
            promoType,
            customMessage,
            targets,
            targetGroupJids,
            useCustomImage
        });

        if (!result.overallSuccess) {
            return res.status(400).json({
                success: false,
                error: result.errorMessage,
                data: result
            });
        }

        res.json({
            success: true,
            data: result
        });
    } catch (err) {
        console.error('[PromoRoutes] Error publish:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * GET /api/bot/promo/history/:merchantId
 * Mengambil riwayat pengiriman iklan/promosi
 */
router.get('/history/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const history = await promotionService.getHistory(merchantId);
        res.json({
            success: true,
            data: history
        });
    } catch (err) {
        console.error('[PromoRoutes] Error get history:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * GET /api/bot/promo/contacts/:merchantId
 * Mengambil daftar kontak WhatsApp yang tersinkronkan dari HP bot
 */
router.get('/contacts/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const contacts = sessionManager.getContacts(merchantId);
        res.json({
            success: true,
            count: contacts.length,
            data: contacts
        });
    } catch (err) {
        console.error('[PromoRoutes] Error get contacts:', err);
        res.status(500).json({ error: err.message });
    }
});

// > Parse Teks Kontak (.vcf vCard, .csv, atau Daftar Nomor) Menjadi Array Kontak
function parseContactsText(rawText) {
    if (!rawText || typeof rawText !== 'string') return [];
    const results = [];

    if (/BEGIN:VCARD/i.test(rawText)) {
        const cards = rawText.split(/BEGIN:VCARD/i);
        for (const card of cards) {
            if (!/TEL/i.test(card)) continue;
            const fnMatch = card.match(/^FN[^:]*:(.+)$/im);
            const name = fnMatch ? fnMatch[1].trim() : '';
            const telMatches = card.matchAll(/^TEL[^:]*:(.+)$/gim);
            for (const m of telMatches) {
                const rawPhone = m[1].trim();
                if (rawPhone) results.push({ phoneNumber: rawPhone, name });
            }
        }
        return results;
    }

    const lines = rawText.split(/[\r\n;]+/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // Format CSV: "Nama,08123..." atau "08123...,Nama" atau hanya nomor
        if (trimmed.includes(',') && !/^\+?\d[\d\s\-()]+,\+?\d/.test(trimmed)) {
            const parts = trimmed.split(',').map((p) => p.replace(/^"|"$/g, '').trim());
            const phonePart = parts.find((p) => p.replace(/\D/g, '').length >= 8);
            const namePart = parts.find((p) => p !== phonePart) || '';
            if (phonePart) results.push({ phoneNumber: phonePart, name: namePart });
            continue;
        }
        const commaNums = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
        for (const token of commaNums) {
            const digits = token.replace(/\D/g, '');
            if (digits.length >= 8 && digits.length <= 16) {
                results.push({ phoneNumber: digits, name: '' });
            }
        }
    }
    return results;
}

/**
 * POST /api/bot/promo/contacts/:merchantId/sync
 * Sinkronkan ulang kontak dari WhatsApp (App State + mapping LID + order + admin)
 */
router.post('/contacts/:merchantId/sync', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const result = await sessionManager.syncContacts(merchantId);
        res.json({
            success: true,
            count: result.count,
            added: result.added,
            botConnected: result.botConnected
        });
    } catch (err) {
        console.error('[PromoRoutes] Error sync contacts:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/bot/promo/contacts/:merchantId/import
 * Impor banyak kontak dari teks nomor, CSV, atau file .vcf (vCard HP)
 */
router.post('/contacts/:merchantId/import', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const { rawText, contacts } = req.body || {};

        let list = Array.isArray(contacts) ? contacts : [];
        if (typeof rawText === 'string' && rawText.trim()) {
            list = [...list, ...parseContactsText(rawText)];
        }

        if (list.length === 0) {
            return res.status(400).json({ error: 'Tidak ada nomor kontak valid yang ditemukan.' });
        }

        const saved = sessionManager.addContactsBulk(merchantId, list);
        res.json({
            success: true,
            parsedCount: list.length,
            imported: saved.added,
            count: saved.total
        });
    } catch (err) {
        console.error('[PromoRoutes] Error import contacts:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/bot/promo/contacts/:merchantId
 * Menambahkan nomor kontak baru ke buku telepon bot
 */
router.post('/contacts/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const { phoneNumber, name } = req.body;
        if (!phoneNumber) {
            return res.status(400).json({ error: 'Nomor telepon wajib diisi.' });
        }
        const saved = sessionManager.addContact(merchantId, { phoneNumber, name });
        res.json({
            success: true,
            contact: saved
        });
    } catch (err) {
        console.error('[PromoRoutes] Error add contact:', err);
        res.status(500).json({ error: err.message });
    }
});

// > Ambil Daftar Preset Promosi Merchant
router.get('/presets/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const presets = await promotionService.getPresets(merchantId);
        res.json({ success: true, data: presets });
    } catch (err) {
        console.error('[PromoRoutes] Error get presets:', err);
        res.status(500).json({ error: err.message });
    }
});

// > Simpan atau Perbarui Preset Promosi Merchant
router.post('/presets/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const { id, name, posterUrl, caption, productCode, targetStatus, targetGroups, targetGroupJids } = req.body || {};

        if (!String(name || '').trim()) {
            return res.status(400).json({ error: 'Nama preset wajib diisi.' });
        }
        if (!posterUrl && !String(caption || '').trim()) {
            return res.status(400).json({ error: 'Unggah poster atau isi teks pesan terlebih dahulu.' });
        }

        const result = await promotionService.savePreset(merchantId, {
            id,
            name,
            posterUrl,
            caption,
            productCode,
            targetStatus,
            targetGroups,
            targetGroupJids
        });

        res.json({ success: true, data: result.preset, presets: result.presets });
    } catch (err) {
        console.error('[PromoRoutes] Error save preset:', err);
        res.status(500).json({ error: err.message });
    }
});

// > Hapus Preset Promosi Merchant
router.delete('/presets/:merchantId/:presetId', async (req, res) => {
    try {
        const { merchantId, presetId } = req.params;
        const presets = await promotionService.deletePreset(merchantId, presetId);
        res.json({ success: true, data: presets });
    } catch (err) {
        console.error('[PromoRoutes] Error delete preset:', err);
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;

