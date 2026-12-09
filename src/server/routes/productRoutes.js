const express = require('express');
const router = express.Router();
const productRepo = require('../../database/repositories/productRepo');

/**
 * GET /api/bot/products/:merchantId
 */
router.get('/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const products = await productRepo.getProductsByMerchant(merchantId);
        return res.json({ success: true, data: products });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/bot/products/:merchantId
 * Body: { code, name, description, price, type, stock, digital_payload, image_url }
 */
router.post('/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const { code, name, price, stock, type = 'digital', description, digital_payload, image_url } = req.body;

        if (!code || !name || price === undefined) {
            return res.status(400).json({ error: 'code, name, dan price wajib diisi.' });
        }

        const product = await productRepo.upsertProduct(merchantId, {
            code,
            name,
            description,
            price,
            stock: stock || 0,
            type,
            digital_payload,
            image_url
        });

        return res.json({ success: true, data: product });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

/**
 * DELETE /api/bot/products/:merchantId/:productId
 */
router.delete('/:merchantId/:productId', async (req, res) => {
    try {
        const { merchantId, productId } = req.params;
        const { code } = req.query;
        await productRepo.deleteProduct(merchantId, productId, code);
        return res.json({ success: true, message: 'Produk berhasil dihapus.' });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

module.exports = router;

