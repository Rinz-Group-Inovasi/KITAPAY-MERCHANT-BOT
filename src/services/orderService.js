const productRepo = require('../database/repositories/productRepo');
const orderRepo = require('../database/repositories/orderRepo');
const sessionRepo = require('../database/repositories/sessionRepo');
const sessionManager = require('../core/sessionManager');
const kitapayClient = require('./kitapayClient');
const config = require('../../config');
const qrcode = require('qrcode');

function formatRupiah(val) {
    return new Intl.NumberFormat('id-ID', {
        style: 'currency',
        currency: 'IDR',
        minimumFractionDigits: 0,
        maximumFractionDigits: 0
    }).format(Number(val) || 0);
}

function formatExpiryDisplay(dateStr) {
    let d = dateStr ? new Date(dateStr) : new Date(Date.now() + 60 * 60 * 1000);
    if (isNaN(d.getTime())) d = new Date(Date.now() + 60 * 60 * 1000);

    const now = new Date();
    const isSameDay = d.getDate() === now.getDate() &&
        d.getMonth() === now.getMonth() &&
        d.getFullYear() === now.getFullYear();

    const timeStr = new Intl.DateTimeFormat('id-ID', {
        timeZone: 'Asia/Jakarta',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).format(d).replace('.', ':');

    if (isSameDay) {
        return `${timeStr} WIB (Berlaku 60 Menit)`;
    } else {
        const dateStrFormatted = new Intl.DateTimeFormat('id-ID', {
            timeZone: 'Asia/Jakarta',
            day: 'numeric',
            month: 'short'
        }).format(d);
        return `${dateStrFormatted}, ${timeStr} WIB (60 Menit)`;
    }
}

class OrderService {
    /**
     * Mengambil nomor WhatsApp tujuan notifikasi untuk Owner / Admin Toko
     */
    async getOwnerDestinationNumber(merchantId) {
        const session = await sessionRepo.getSession(merchantId);
        if (session && session.owner_phone) {
            let clean = session.owner_phone.replace(/\D/g, '');
            if (clean.startsWith('0')) clean = '62' + clean.substring(1);
            return clean;
        }
        if (process.env.OWNER_PHONE_NUMBER) {
            let clean = process.env.OWNER_PHONE_NUMBER.replace(/\D/g, '');
            if (clean.startsWith('0')) clean = '62' + clean.substring(1);
            return clean;
        }
        if (session && session.phone_number) {
            let clean = session.phone_number.replace(/\D/g, '');
            if (clean.startsWith('0')) clean = '62' + clean.substring(1);
            return clean;
        }
        return config.superAdminNumber ? config.superAdminNumber.replace(/\D/g, '') : null;
    }

    /**
     * Memulai alur pemesanan produk
     */
    async initiateOrder(merchantId, customerPhone, productCode, qty = 1, customNotesOrAddress = null, customerName = null) {
        const product = await productRepo.getProductByCode(merchantId, productCode);
        if (!product) {
            return {
                success: false,
                message: `❌ Produk dengan kode *${productCode}* tidak ditemukan. Ketik *1* atau *katalog* untuk melihat daftar produk.`
            };
        }

        if (product.stock < qty) {
            return {
                success: false,
                message: `⚠️ Maaf, stok untuk *${product.name}* tidak mencukupi (Tersisa: ${product.stock}, diminta: ${qty}).`
            };
        }

        // 1. Jika produk FISIK -> Cek apakah alamat sudah diberikan
        if (product.type === 'physical') {
            if (customNotesOrAddress && customNotesOrAddress.trim().length >= 5) {
                return await this.createCheckoutOrder(merchantId, customerPhone, product, qty, customNotesOrAddress.trim(), customerName);
            }

            await sessionRepo.setChatState(merchantId, customerPhone, 'AWAITING_PHYSICAL_ADDRESS', {
                productCode: product.code,
                productName: product.name,
                price: product.price,
                qty: qty,
                customerName: customerName || null,
                type: 'physical'
            });

            return {
                success: true,
                requireAddress: true,
                message: `📦 *PENGISIAN ALAMAT PENGIRIMAN*\n\n` +
                    (customerName ? `Pesanan atas nama: *${customerName}*\n` : '') +
                    `Produk: *${qty}x ${product.name}*\n` +
                    `Total: *${formatRupiah(product.price * qty)}*\n\n` +
                    `Mohon balas chat ini dengan rincian alamat pengiriman:\n` +
                    `*Jalan, RT/RW, Kecamatan, Kota, Kode Pos*\n\n` +
                    `_Ketik *0* untuk membatalkan._`
            };
        }

        // 2. Jika produk JASA / LAYANAN -> Cek apakah catatan/brief sudah diberikan
        if (product.type === 'service') {
            if (customNotesOrAddress && customNotesOrAddress.trim().length >= 3) {
                return await this.createCheckoutOrder(merchantId, customerPhone, product, qty, customNotesOrAddress.trim(), customerName);
            }

            await sessionRepo.setChatState(merchantId, customerPhone, 'AWAITING_SERVICE_NOTES', {
                productCode: product.code,
                productName: product.name,
                price: product.price,
                qty: qty,
                customerName: customerName || null,
                type: 'service'
            });

            return {
                success: true,
                requireAddress: true,
                message: `🛠️ *FORM RINCIAN LAYANAN / JASA*\n\n` +
                    (customerName ? `Pesanan atas nama: *${customerName}*\n` : '') +
                    `Produk: *${qty}x ${product.name}*\n` +
                    `Total: *${formatRupiah(product.price * qty)}*\n\n` +
                    `Mohon balas chat ini dengan rincian kebutuhan Anda:\n` +
                    `*Detail Request Jasa / Kebutuhan:*\n` +
                    `*Jadwal yang diinginkan (opsional):*\n\n` +
                    `_Ketik *0* untuk membatalkan._`
            };
        }

        // 3. Jika produk DIGITAL -> Langsung buat checkout
        return await this.createCheckoutOrder(merchantId, customerPhone, product, qty, null, customerName, customNotesOrAddress);
    }

    /**
     * Menangani input alamat (produk fisik) atau catatan request (produk jasa)
     */
    async handleAddressInput(merchantId, customerPhone, addressText) {
        const chatState = await sessionRepo.getChatState(merchantId, customerPhone);
        const validSteps = ['AWAITING_PHYSICAL_ADDRESS', 'AWAITING_SERVICE_NOTES'];

        if (!validSteps.includes(chatState.current_step) || !chatState.temp_data?.productCode) {
            return null;
        }

        const { productCode, qty, customerName } = chatState.temp_data;
        const product = await productRepo.getProductByCode(merchantId, productCode);

        // Bersihkan state percakapan
        await sessionRepo.clearChatState(merchantId, customerPhone);

        if (!product) {
            return {
                success: false,
                message: '❌ Terjadi kesalahan: Produk tidak ditemukan lagi. Silakan pesan ulang.'
            };
        }

        return await this.createCheckoutOrder(merchantId, customerPhone, product, qty, addressText, customerName);
    }

    /**
     * Mengirim notifikasi pesanan baru (menunggu pembayaran) ke WhatsApp Owner
     */
    async notifyOwnerNewOrder(merchantId, orderData) {
        try {
            const ownerPhone = await this.getOwnerDestinationNumber(merchantId);
            if (!ownerPhone) return;

            const isPhysical = orderData.product.type === 'physical';
            const formattedTotal = formatRupiah(orderData.totalAmount);
            const expiryDisplay = formatExpiryDisplay(orderData.expiresAt);
            const cleanCustPhone = orderData.customerPhone.replace(/\D/g, '');
            const waLink = `https://wa.me/${cleanCustPhone}`;

            const alertMsg = `🔔 *PESANAN ${isPhysical ? 'FISIK' : 'JASA'} BARU MASUK (Menunggu Pembayaran)*\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `Ada pesanan baru yang sedang menunggu pembayaran QRIS:\n\n` +
                `• *No. Invoice* : *${orderData.invoiceCode}*\n` +
                `• *Produk*      : *${orderData.qty}x ${orderData.product.name}*\n` +
                `• *Total Tagihan*: *${formattedTotal}*\n` +
                `• *Batas Waktu* : ⏰ *${expiryDisplay}*\n` +
                `• *Tipe*        : ${isPhysical ? '📦 Produk Fisik' : '🛠️ Layanan / Jasa'}\n\n` +
                `👤 *Data Pembeli:*\n` +
                `• Nama         : ${orderData.customerName || 'Pelanggan'}\n` +
                `• No. WhatsApp : +${cleanCustPhone}\n` +
                `• Chat Langsung: ${waLink}\n\n` +
                `📍 *Detail ${isPhysical ? 'Alamat Pengiriman' : 'Request Jasa'}:*\n` +
                `_${orderData.shippingAddress || 'Tidak ada catatan'}_\n\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `⏳ _Pembeli sedang melakukan pembayaran via QRIS._`;

            await sessionManager.sendMessage(merchantId, ownerPhone, { text: alertMsg });
            console.log(`[OrderService] Notifikasi pesanan baru terkirim ke owner: +${ownerPhone}`);
        } catch (err) {
            console.warn(`[OrderService] Gagal kirim notifikasi pesanan baru ke owner:`, err.message);
        }
    }

    /**
     * Mengirim notifikasi pembayaran lunas (siap proses/kirim) ke WhatsApp Owner & Admin Siaga
     */
    async notifyOwnerPaymentSuccess(merchantId, order) {
        try {
            const { getStandbyAdminPhones, consumeAndSendPendingImages } = require('../utils/mediaRelay');
            const standbyPhones = await getStandbyAdminPhones(merchantId);
            const ownerPhone = await this.getOwnerDestinationNumber(merchantId);
            const targets = Array.from(new Set([...(standbyPhones || []), ...(ownerPhone ? [ownerPhone] : [])].filter(Boolean)));
            if (targets.length === 0) return;

            const firstItem = order.items[0];
            const isPhysical = firstItem?.type === 'physical';
            const isDigital = firstItem?.type === 'digital';
            const formattedTotal = formatRupiah(order.total_amount);
            const cleanCustPhone = order.customer_phone.replace(/\D/g, '');
            const waLink = `https://wa.me/${cleanCustPhone}`;
            const orderDetailText = (isPhysical ? order.shipping_address : (order.order_notes || order.shipping_address)) || 'Tidak ada alamat/catatan';
            const detailLabel = isPhysical ? 'Alamat Pengiriman' : isDigital ? 'Catatan / Email Akun' : 'Kebutuhan Jasa';

            const alertMsg = `🎉 *PEMBAYARAN LUNAS: PESANAN ${isPhysical ? 'FISIK' : isDigital ? 'DIGITAL' : 'JASA'} SIAP DIPROSES!*\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `Pembayaran QRIS telah terverifikasi otomatis:\n\n` +
                `• *No. Invoice* : *${order.invoice_code}*\n` +
                `• *Status*      : ✅ *LUNAS*\n` +
                `• *Produk*      : *${order.items.map(i => `${i.qty}x ${i.name}`).join(', ')}*\n` +
                `• *Total Lunas* : *${formattedTotal}*\n` +
                `• *Tipe*        : ${isPhysical ? '📦 Produk Fisik (Kirim Kurir)' : isDigital ? '⚡ Produk Digital' : '🛠️ Layanan / Jasa'}\n\n` +
                `👤 *Data Pembeli:*\n` +
                `• Nama         : ${order.customer_name || 'Pelanggan'}\n` +
                `• No. WhatsApp : +${cleanCustPhone}\n` +
                `• Chat Pembeli : ${waLink}\n\n` +
                `📍 *Detail ${detailLabel}:*\n` +
                `_${orderDetailText}_\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `🚀 *Tindakan Penjual:*\n` +
                `${isPhysical
                    ? '1. Klik link chat di atas untuk mengonfirmasi pesanan ke pembeli.\n2. Segera siapkan & kemas paket untuk diserahkan ke kurir.\n3. Berikan nomor resi pelacakan ke pembeli.'
                    : '1. Klik link chat di atas untuk menghubungi pembeli langsung.\n2. Lakukan koordinasi pengerjaan / penyerahan hasil jasa.'}`;

            for (const targetPhone of targets) {
                await sessionManager.sendMessage(merchantId, targetPhone, { text: alertMsg }).catch(() => {});
            }

            // > Kirim Gambar Pesanan yang Disimpan Pelanggan Saat Proses Order ke Admin Siaga Setelah Lunas
            await consumeAndSendPendingImages({
                merchantId,
                customerPhone: order.customer_phone,
                invoiceCode: order.invoice_code,
                productSummary: order.items.map(i => `${i.qty}x ${i.name}`).join(', '),
                customerName: order.customer_name || 'Pelanggan',
                notes: orderDetailText,
                sendFn: (mId, phone, payload) => sessionManager.sendMessage(mId, phone, payload)
            });

            console.log(`[OrderService] Notifikasi lunas terkirim ke admin siaga: ${targets.map(p => '+' + p).join(', ')}`);
        } catch (err) {
            console.warn(`[OrderService] Gagal kirim alert lunas ke admin:`, err.message);
        }
    }

    /**
     * Mengambil pesanan aktif terakhir milik pelanggan yang statusnya masih UNPAID
     */
    async getLatestPendingOrder(merchantId, customerPhone) {
        const orders = await orderRepo.getOrdersByCustomer(merchantId, customerPhone);
        if (!orders || orders.length === 0) return null;

        const now = Date.now();
        const pending = orders.find(o => 
            o.status === 'UNPAID' && 
            (now - new Date(o.created_at).getTime() < 60 * 60 * 1000)
        );
        return pending || null;
    }

    /**
     * Memperbarui data nama pemesan / alamat / catatan pada pesanan UNPAID yang masih aktif
     * tanpa membuat invoice/tagihan baru yang menumpuk.
     */
    async updatePendingOrder(merchantId, invoiceCode, updates = {}) {
        const order = await orderRepo.getOrderByInvoice(invoiceCode);
        if (!order || order.status !== 'UNPAID') {
            return {
                success: false,
                message: 'Pesanan tidak ditemukan atau sudah dibayar.'
            };
        }

        const newCustomerName = updates.customerName || updates.customer_name || order.customer_name;
        const newShippingAddress = updates.shippingAddress !== undefined ? updates.shippingAddress : order.shipping_address;
        const newOrderNotes = updates.orderNotes !== undefined ? updates.orderNotes : order.order_notes;

        const updatedOrder = await orderRepo.updateOrder(order.invoice_code, {
            customer_name: newCustomerName,
            shipping_address: newShippingAddress,
            order_notes: newOrderNotes
        });

        const checkoutUrl = order.kitapay_transaction_id 
            ? `${kitapayClient.frontendUrl}/checkout/${order.kitapay_transaction_id}` 
            : null;

        let qrBuffer = null;
        const qrContent = order.qr_string || checkoutUrl;
        if (qrContent) {
            try {
                qrBuffer = await qrcode.toBuffer(qrContent, { width: 400, margin: 2 });
            } catch (e) {}
        }

        const primaryItem = (order.items && order.items[0]) || { name: 'Produk', qty: 1 };
        const expiryDisplay = formatExpiryDisplay(order.created_at ? new Date(new Date(order.created_at).getTime() + 60 * 60 * 1000) : null);

        let summaryText = `Data pesanan kamu berhasil diperbarui ya kak! ✅\n\n` +
            `Detail Tagihan:\n` +
            `• Invoice: ${order.invoice_code}\n` +
            `• Atas Nama: ${newCustomerName}\n` +
            `• Produk: ${primaryItem.name} (${primaryItem.qty || 1}x)\n` +
            `• Total Bayar: ${formatRupiah(order.total_amount)}\n` +
            `• Batas Waktu: ⏰ ${expiryDisplay}\n`;

        if (newShippingAddress) {
            summaryText += `• Alamat: ${newShippingAddress}\n`;
        } else if (newOrderNotes) {
            summaryText += `• Catatan/Brief: ${newOrderNotes}\n`;
        }

        summaryText += `\nSilakan scan kode QRIS di atas ya kak (bisa pakai GoPay, OVO, DANA, ShopeePay, BCA, atau m-banking apa saja).\n\n`;

        if (checkoutUrl) {
            summaryText += `Atau buka link pembayaran:\n${checkoutUrl}\n\n`;
        }
        summaryText += `Status pembayaran otomatis terverifikasi oleh KitaPay. Terima kasih! 🙏`;

        return {
            success: true,
            isUpdated: true,
            invoiceCode: order.invoice_code,
            totalAmount: order.total_amount,
            summaryText,
            qrBuffer,
            paymentUrl: checkoutUrl,
            order: updatedOrder
        };
    }

    /**
     * Membuat tagihan transaksi dan memanggil Kitapay Payment
     */
    async createCheckoutOrder(merchantId, customerPhone, product, qty, shippingAddress = null, customerName = null, orderNotes = null) {
        // Cek apakah pelanggan sudah memiliki pesanan UNPAID yang aktif untuk produk yang sama dalam 45 menit terakhir
        const existingPending = await this.getLatestPendingOrder(merchantId, customerPhone);
        if (
            existingPending &&
            Array.isArray(existingPending.items) &&
            existingPending.items.some(it => (it.code || '').toLowerCase() === (product.code || '').toLowerCase())
        ) {
            // Pelanggan sudah memiliki pesanan untuk produk ini yang belum dibayar.
            // Cukup perbarui data nama pemesan / instruksi yang ada agar tidak membuat tagihan baru yang menumpuk!
            return await this.updatePendingOrder(merchantId, existingPending.invoice_code, {
                customerName: customerName || existingPending.customer_name,
                shippingAddress: shippingAddress !== null ? shippingAddress : existingPending.shipping_address,
                orderNotes: orderNotes !== null ? orderNotes : existingPending.order_notes
            });
        }

        const baseAmount = product.price * qty;
        const invoiceCode = `INV-${Date.now().toString().slice(-8)}`;

        const orderItem = {
            product_id: product.id,
            code: product.code,
            name: product.name,
            price: product.price,
            qty: qty,
            type: product.type,
            subtotal: baseAmount
        };

        // Request QRIS / Pembayaran ke Kitapay Core (patuh pada settingan biaya merchant)
        const paymentResult = await kitapayClient.createPayment({
            merchantId,
            amount: baseAmount,
            customerPhone,
            invoiceCode,
            orderTitle: `${qty}x ${product.name}`,
            metadata: {
                source: 'kitaorder',
                invoiceCode,
                customerName: customerName || 'Pelanggan',
                shippingAddress: shippingAddress || '',
                orderNotes: orderNotes || '',
                items: [orderItem]
            }
        });

        // Ambil nominal final dan fee dari backend Kitapay
        const finalGrossAmount = Number(paymentResult.amount || baseAmount);
        const feeAmount = Number(paymentResult.fee || (finalGrossAmount > baseAmount ? finalGrossAmount - baseAmount : 0));
        const expiryDisplay = formatExpiryDisplay(paymentResult.expiresAt);

        // Buat order di database dengan customer_name dan total_amount sesuai nominal akhir
        const order = await orderRepo.createOrder({
            merchant_id: merchantId,
            invoice_code: invoiceCode,
            customer_phone: customerPhone,
            customer_name: customerName || 'Pelanggan',
            shipping_address: shippingAddress,
            order_notes: orderNotes || null,
            items: [orderItem],
            total_amount: finalGrossAmount,
            status: 'UNPAID',
            kitapay_transaction_id: paymentResult.transactionId,
            qr_string: paymentResult.qrString || null
        });

        let qrBuffer = null;
        if (paymentResult.qrString) {
            try {
                qrBuffer = await qrcode.toBuffer(paymentResult.qrString, { width: 400, margin: 2 });
            } catch (e) {
                console.error('Gagal generate QR buffer:', e);
            }
        }

        const isPhysical = product.type === 'physical';
        const isService = product.type === 'service';

        let summaryText = `Pesanan kamu sudah dibuat ya kak! ✨\n\n` +
            `Detail Tagihan:\n` +
            `• Invoice: ${invoiceCode}\n` +
            (customerName ? `• Atas Nama: ${customerName}\n` : '') +
            `• Produk: ${product.name} (${qty}x)\n`;

        if (feeAmount > 0) {
            summaryText += `• Harga Produk: ${formatRupiah(baseAmount)}\n` +
                `• Biaya Pemrosesan: ${formatRupiah(feeAmount)}\n` +
                `• Total Bayar: ${formatRupiah(finalGrossAmount)}\n`;
        } else {
            summaryText += `• Total Bayar: ${formatRupiah(finalGrossAmount)}\n`;
        }

        summaryText += `• Batas Waktu: ⏰ ${expiryDisplay}\n`;

        if (shippingAddress) {
            summaryText += `• Alamat: ${shippingAddress}\n`;
        } else if (orderNotes) {
            summaryText += `• Catatan/Email: ${orderNotes}\n`;
        }

        summaryText += `\nSilakan scan kode QRIS di atas sebelum batas waktu ya kak (bisa pakai BCA, Mandiri, BRI, GoPay, OVO, DANA, ShopeePay, atau m-banking apa saja).\n\n`;

        if (paymentResult.paymentUrl) {
            summaryText += `Atau bisa juga bayar lewat link ini:\n${paymentResult.paymentUrl}\n\n`;
        }

        summaryText += `Setelah pembayaran berhasil, pesanan akan otomatis terverifikasi oleh KitaPay. Terima kasih! 🙏`;

        // Kirim notifikasi ke WhatsApp Owner jika produk FISIK, JASA, atau ada catatan order
        if (isPhysical || isService || orderNotes) {
            await this.notifyOwnerNewOrder(merchantId, {
                invoiceCode,
                customerPhone,
                customerName: customerName || 'Pelanggan',
                product,
                qty,
                totalAmount: finalGrossAmount,
                expiresAt: paymentResult.expiresAt,
                shippingAddress: shippingAddress || orderNotes
            });
        }

        return {
            success: true,
            invoiceCode,
            totalAmount: finalGrossAmount,
            summaryText,
            qrBuffer,
            paymentUrl: paymentResult.paymentUrl,
            order
        };
    }

    /**
     * Memproses pesanan yang telah dibayar (dipanggil oleh Webhook Kitapay)
     */
    async processPaymentSuccess(merchantId, invoiceCode, sessionMgr = sessionManager) {
        const order = await orderRepo.getOrderByInvoice(invoiceCode);
        if (!order) {
            console.error(`[OrderService] Order tidak ditemukan untuk invoice: ${invoiceCode}`);
            return false;
        }

        if (order.status === 'PAID') {
            console.log(`[OrderService] Invoice ${invoiceCode} sudah lunas sebelumnya.`);
            return true;
        }

        // 1. Update status pesanan menjadi PAID
        await orderRepo.updateOrderStatus(invoiceCode, 'PAID');

        // 2. Kurangi stok produk
        for (const item of order.items) {
            await productRepo.decrementStock(merchantId, item.code, item.qty);
        }

        // 3. Auto-Fulfillment via WhatsApp
        const customerJid = order.customer_phone;
        const firstItem = order.items[0];
        const product = await productRepo.getProductByCode(merchantId, firstItem.code);

        if (product && product.type === 'digital') {
            // Produk Digital: Kirim langsung isi lisensi / akun ke pelanggan
            const digitalPayload = product.digital_payload || 'Terima kasih telah berbelanja! Hubungi admin untuk detail akun.';
            const fulfillmentMsg = `Pembayaran kamu sudah kami terima dan lunas ya kak! 🎉\n\n` +
                `Invoice: ${invoiceCode}\n` +
                `Produk: ${product.name}\n\n` +
                `Detail Akun / Lisensi Digital:\n` +
                `${digitalPayload}\n\n` +
                `Simpan pesan ini dengan baik ya kak. Terima kasih banyak sudah berbelanja di toko kami! 🙏✨`;

            try {
                await sessionMgr.sendMessage(merchantId, customerJid, { text: fulfillmentMsg });
                console.log(`[OrderService] Payload digital terkirim ke pembeli: ${customerJid}`);
            } catch (err) {
                console.warn(`[OrderService] Gagal kirim WA ke pembeli (${customerJid}):`, err.message);
            }
            await orderRepo.updateOrderStatus(invoiceCode, 'COMPLETED', { digital_delivered: true });

        } else if (product && (product.type === 'physical' || product.type === 'service')) {
            const isPhysical = product.type === 'physical';

            // Kirim notifikasi pesanan sedang diproses ke pembeli
            const buyerMsg = isPhysical
                ? `Pembayaran kamu sudah kami terima dan lunas ya kak! 🎉\n\n` +
                `Invoice: ${invoiceCode}\n` +
                `Pesanan ${order.items.map(i => i.name).join(', ')} sedang disiapkan oleh penjual.\n` +
                `Nomor resi pengiriman akan diinfokan setelah paket diserahkan ke kurir ya kak. Terima kasih! 🙏`
                : `Pembayaran kamu sudah kami terima dan lunas ya kak! 🎉\n\n` +
                `Invoice: ${invoiceCode}\n` +
                `Pesanan jasa ${order.items.map(i => i.name).join(', ')} telah kami terima.\n` +
                `Penjual akan segera menghubungi kamu melalui nomor WhatsApp ini untuk koordinasi pengerjaan. Terima kasih! 🙏`;

            try {
                await sessionMgr.sendMessage(merchantId, customerJid, { text: buyerMsg });
                console.log(`[OrderService] Notifikasi pembayaran terkirim ke pembeli: ${customerJid}`);
            } catch (err) {
                console.warn(`[OrderService] Gagal kirim WA ke pembeli (${customerJid}):`, err.message);
            }

            // Beri tahu Owner Toko di nomor WhatsApp mereka
            await this.notifyOwnerPaymentSuccess(merchantId, order);
        }

        return true;
    }
}

module.exports = new OrderService();
