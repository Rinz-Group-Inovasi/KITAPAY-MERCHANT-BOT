const express = require('express');
const router = express.Router();
const orderRepo = require('../../database/repositories/orderRepo');

/**
 * GET /api/bot/orders/:merchantId
 */
router.get('/:merchantId', async (req, res) => {
    try {
        const { merchantId } = req.params;
        const orders = await orderRepo.getOrdersByMerchant(merchantId);
        return res.json({ success: true, data: orders });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

/**
 * GET /api/bot/orders/:merchantId/:invoiceCode
 */
router.get('/:merchantId/:invoiceCode', async (req, res) => {
    try {
        const { invoiceCode } = req.params;
        const order = await orderRepo.getOrderByInvoice(invoiceCode);
        if (!order) {
            return res.status(404).json({ error: 'Pesanan tidak ditemukan.' });
        }
        return res.json({ success: true, data: order });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

module.exports = router;

