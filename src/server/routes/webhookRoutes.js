const express = require('express');
const router = express.Router();
const orderService = require('../../services/orderService');
const sessionManager = require('../../core/sessionManager');
const orderRepo = require('../../database/repositories/orderRepo');
const config = require('../../../config');

/**
 * POST /api/bot/webhook/kitapay
 * Menerima callback pembayaran sukses dari Kitapay Core
 */
router.post('/kitapay', async (req, res) => {
    try {
        const payload = req.body;
        console.log('🔔 [WEBHOOK] Menerima event pembayaran Kitapay:', JSON.stringify(payload));

        // Ambil data referensi / invoice
        const invoiceCode = payload.referenceId || payload.invoiceCode || payload.reference_id || payload.invoice_code;
        let merchantId = payload.merchantId || payload.merchant_id;
        const status = (payload.status || 'PAID').toUpperCase();

        if (!invoiceCode) {
            return res.status(400).json({ error: 'invoiceCode wajib disertakan.' });
        }

        // Cari data order jika merchantId belum disertakan
        const order = await orderRepo.getOrderByInvoice(invoiceCode);
        if (!merchantId && order) {
            merchantId = order.merchant_id;
        }
        if (!merchantId) {
            merchantId = process.env.DEFAULT_MERCHANT_UUID || '1a191778-415b-41e8-a532-b71ba0ce909b';
        }

        // Cek status pembayaran sukses
        const isPaid = status === 'PAID' || status === 'SUCCESS' || status === 'COMPLETED';
        if (isPaid) {
            console.log(`[WEBHOOK] Memproses auto-fulfillment untuk invoice: ${invoiceCode}`);
            await orderService.processPaymentSuccess(merchantId, invoiceCode, sessionManager);
        }

        return res.json({ 
            success: true, 
            message: `Webhook sukses diproses untuk invoice ${invoiceCode}.`,
            data: { invoiceCode, merchantId, status }
        });
    } catch (err) {
        console.error('❌ [WEBHOOK] Gagal memproses webhook:', err);
        return res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/bot/webhook/simulate
 * Simulator pembayaran sukses untuk pengujian alur bot dari awal sampai selesai
 */
router.post('/simulate', async (req, res) => {
    try {
        const { invoiceCode, merchantId: reqMerchantId, isSandbox, env } = req.body || {};

        // > Simulasi Webhook Hanya Diizinkan pada Mode Sandbox
        if (isSandbox !== true && env !== 'sandbox') {
            return res.status(403).json({
                error: 'Simulasi webhook hanya dapat dilakukan dalam mode Sandbox.'
            });
        }

        if (!invoiceCode) {
            return res.status(400).json({ error: 'invoiceCode wajib diisi untuk simulasi.' });
        }

        // Cari data order di database
        const cleanInvoice = invoiceCode.trim().toUpperCase();
        const order = await orderRepo.getOrderByInvoice(cleanInvoice);
        if (!order) {
            return res.status(404).json({ 
                error: `Pesanan dengan invoice "${cleanInvoice}" tidak ditemukan di database bot.` 
            });
        }

        const merchantId = reqMerchantId || order.merchant_id || process.env.DEFAULT_MERCHANT_UUID || '1a191778-415b-41e8-a532-b71ba0ce909b';

        console.log(`🧪 [SIMULATOR] Memulai simulasi pembayaran sukses untuk ${cleanInvoice} (Merchant: ${merchantId})`);
        
        // Jalankan auto-fulfillment & notifikasi
        const result = await orderService.processPaymentSuccess(merchantId, cleanInvoice, sessionManager);

        // Ambil data order terbaru setelah diupdate
        const updatedOrder = await orderRepo.getOrderByInvoice(cleanInvoice);

        return res.json({
            success: true,
            message: `Simulasi pembayaran sukses untuk invoice ${cleanInvoice} berhasil diproses!`,
            data: {
                invoiceCode: cleanInvoice,
                merchantId,
                status: 'PAID',
                customerPhone: order.customer_phone,
                items: order.items,
                totalAmount: order.total_amount,
                shippingAddress: order.shipping_address,
                orderNotes: order.order_notes,
                updatedOrder
            }
        });
    } catch (err) {
        console.error('❌ [SIMULATOR] Gagal simulasi webhook:', err);
        return res.status(500).json({ error: err.message || 'Gagal menjalankan simulasi webhook.' });
    }
});

module.exports = router;


