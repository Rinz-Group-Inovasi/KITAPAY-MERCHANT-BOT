const catalogService = require('../services/catalogService');
const orderService = require('../services/orderService');
const orderRepo = require('../database/repositories/orderRepo');
const productRepo = require('../database/repositories/productRepo');
const sessionRepo = require('../database/repositories/sessionRepo');
const sessionManager = require('../core/sessionManager');
const aiAgentService = require('../services/aiAgentService');
const { extractCustomerNameAndDetails, detectNameRevision } = require('../utils/customerParser');
const { forwardImageToStandbyAdmins } = require('../utils/mediaRelay');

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

class CustomerFlow {
    /**
     * Helper pengiriman pesan aman dengan auto-fallback ke sessionManager
     */
    async sendMessage(merchantId, socket, jid, content) {
        try {
            if (socket) {
                let targetJid = jid;
                if (targetJid && targetJid.endsWith('@lid')) {
                    try {
                        const { resolveLidToPhone } = require('../utils/jidHelper');
                        const resolved = resolveLidToPhone(merchantId, targetJid);
                        if (resolved.phone && resolved.realJid.endsWith('@s.whatsapp.net')) {
                            targetJid = resolved.realJid;
                        }
                    } catch (e) {}
                }
                const res = await socket.sendMessage(targetJid, content);
                try {
                    const { logActivity } = require('../utils/logger');
                    logActivity('OUTGOING_MESSAGE_SENT', {
                        merchantId,
                        targetJid,
                        messageId: res?.key?.id,
                        hasText: Boolean(content?.text || content?.caption)
                    });
                } catch (e) {}
                try {
                    const messageRouter = require('./messageRouter');
                    if (res?.key?.id && messageRouter.trackBotMessage) {
                        messageRouter.trackBotMessage(res.key.id);
                    }
                } catch (e) {}
                return res;
            }
        } catch (e) {
            console.warn(`[CustomerFlow] Direct socket.sendMessage gagal (${e.message}), menggunakan sessionManager...`);
        }
        return await sessionManager.sendMessage(merchantId, jid, content);
    }

    /**
     * Menemukan produk berdasarkan nomor index (1, 2...), kode unik, atau nama
     */
    findProduct(products, query) {
        if (!query || !products || products.length === 0) return null;
        const q = query.toLowerCase().trim();

        // 1. Cek index angka (1, 2...)
        const num = parseInt(q, 10);
        if (!isNaN(num) && num >= 1 && num <= products.length && String(num) === q) {
            return products[num - 1];
        }

        // 2. Cek kode produk persis
        const exactCode = products.find(p => p.code.toLowerCase() === q);
        if (exactCode) return exactCode;

        // 3. Cek kecocokan nama parsial
        const partialName = products.find(p => p.name.toLowerCase().includes(q));
        if (partialName) return partialName;

        return null;
    }

    /**
     * Memproses pesan masuk dari pembeli (Customer)
     */
    async handleMessage(merchantId, socket, msgInfo) {
        const { senderJid, customerPhone, text } = msgInfo;
        const cleanText = text.trim();
        const lowerText = cleanText.toLowerCase();

        // 1. Ambil status percakapan saat ini (State Machine)
        const chatState = await sessionRepo.getChatState(merchantId, customerPhone);
        let currentStep = chatState.current_step || 'IDLE';

        // Bersihkan state otomatis jika sudah lewat dari 15 menit tanpa aktivitas
        if (currentStep !== 'IDLE' && chatState.updated_at) {
            const stateAgeMs = Date.now() - new Date(chatState.updated_at).getTime();
            if (stateAgeMs > 15 * 60 * 1000) {
                await sessionRepo.clearChatState(merchantId, customerPhone);
                currentStep = 'IDLE';
            }
        }

        // 1.5 Deteksi Gambar dari Pelanggan & Teruskan Langsung ke Admin yang Siaga
        const hasImage = Boolean(msgInfo.hasImage && (msgInfo.imageRawMessage || msgInfo.rawMessage));
        if (hasImage && !msgInfo.isGroup) {
            const tempData = chatState.temp_data || {};
            const contextLabel =
                currentStep === 'AWAITING_SERVICE_NOTES'
                    ? `Instruksi Jasa: ${tempData.productName || 'Pesanan'} (a.n. ${tempData.customerName || 'Pelanggan'})`
                    : currentStep === 'AWAITING_PHYSICAL_ADDRESS'
                        ? `Detail Pengiriman: ${tempData.productName || 'Pesanan'} (a.n. ${tempData.customerName || 'Pelanggan'})`
                        : currentStep === 'AWAITING_DIGITAL_NOTES'
                            ? `Catatan Produk Digital: ${tempData.productName || 'Pesanan'} (a.n. ${tempData.customerName || 'Pelanggan'})`
                            : currentStep === 'AWAITING_CUSTOMER_NAME'
                                ? `Pesanan: ${tempData.productName || 'Produk'}`
                                : 'Chat Pelanggan';

            const messageRouter = require('./messageRouter');
            await forwardImageToStandbyAdmins({
                merchantId,
                socket,
                rawMessage: msgInfo.imageRawMessage || msgInfo.rawMessage,
                customerPhone,
                customerName: tempData.customerName || 'Pelanggan',
                caption: cleanText,
                contextLabel,
                trackBotMessage: messageRouter.trackBotMessage
            });

            // Jika gambar dikirim tanpa teks di luar step input catatan/alamat, langsung konfirmasi ke pelanggan
            const isAwaitingNotesStep =
                currentStep === 'AWAITING_PHYSICAL_ADDRESS' ||
                currentStep === 'AWAITING_SERVICE_NOTES' ||
                currentStep === 'AWAITING_DIGITAL_NOTES';
            if (!cleanText && !isAwaitingNotesStep) {
                return await this.sendMessage(merchantId, socket, senderJid, {
                    text: '🖼️ Gambar sudah kami terima dan langsung diteruskan ke admin yang siaga ya Kak! 😊\nJika ada catatan tambahan atau ingin pesan produk, silakan ketik saja ya Kak.'
                });
            }
        }

        // 2. Tombol Reset / Batal (Kapan saja customer ketik batal / 0 / reset / cancel / gak jadi)
        if (['0', 'batal', 'cancel', 'reset', 'kembali', 'gak jadi', 'ga jadi'].includes(lowerText)) {
            await sessionRepo.clearChatState(merchantId, customerPhone);
            aiAgentService.clearHistory(`${merchantId}:${customerPhone}`);
            await aiAgentService.simulateTyping(socket, senderJid, 30);
            return await this.sendMessage(merchantId, socket, senderJid, {
                text: 'Siap kak, proses sebelumnya sudah dibatalkan ya. Ada yang bisa kami bantu lagi? 😊'
            });
        }

        // 2b. Deteksi jika pelanggan melakukan koreksi/revisi nama pada pesanan aktif yang belum dibayar
        const revisedName = detectNameRevision(cleanText);
        if (revisedName) {
            const pendingOrder = await orderService.getLatestPendingOrder(merchantId, customerPhone);
            if (pendingOrder) {
                await sessionRepo.clearChatState(merchantId, customerPhone);
                const updateRes = await orderService.updatePendingOrder(merchantId, pendingOrder.invoice_code, {
                    customerName: revisedName
                });
                if (updateRes.success) {
                    if (updateRes.qrBuffer) {
                        return await this.sendMessage(merchantId, socket, senderJid, {
                            image: updateRes.qrBuffer,
                            caption: updateRes.summaryText
                        });
                    } else {
                        return await this.sendMessage(merchantId, socket, senderJid, { text: updateRes.summaryText });
                    }
                }
            }
        }

        // Deteksi sapaan murni dan pertanyaan agar tidak tertelan sebagai alamat/catatan
        const isGreeting = /^(halo|hai|hei|p|ping|selamat\s+(pagi|siang|sore|malam)|assalamualaikum|permisi|tes|test|min|kak)$/i.test(cleanText) ||
                           /^(halo|hai|selamat\s+(pagi|siang|sore|malam))\s+(min|kak|admin|toko)?$/i.test(cleanText);

        const isSkipNotes = /^(langsung|skip|pass|tidak|ga|gak|kosong|tanpa|lanjut)$/i.test(lowerText) ||
                            /\b(tidak ada|ga ada|gak ada|gada|ngga ada|tanpa catatan|gausah|ga usah|langsung aja|langsung min|skip aja)\b/i.test(lowerText);

        const isQuestion = !isSkipNotes && (cleanText.includes('?') || 
                           /\b(kenapa|kok|gimana|bagaimana|berapa|emang|emangnya|apakah|bisa ga|bisa gak|maksud|ready)\b/i.test(lowerText) ||
                           (/\bapa\b/i.test(lowerText) && !/\b(apa[- ]apa)\b/i.test(lowerText)));

        const isConfusedAboutInvoice = /\b(kok|kenapa|emang|emangnya|tiba-tiba|tiba tiba|ga pesan|gak pesan|belum pesan|ga order|gak order)\b/i.test(lowerText);

        // 2.5 STEP: Menunggu input nama pemesan
        if (currentStep === 'AWAITING_CUSTOMER_NAME') {
            if (isGreeting || isQuestion || isConfusedAboutInvoice) {
                await sessionRepo.clearChatState(merchantId, customerPhone);
                // Biarkan lanjut ke AI agent / CS flow
            } else if (cleanText.length >= 2) {
                const { productCode, qty = 1 } = chatState.temp_data || {};
                const products = await catalogService.getCatalog(merchantId);
                const product = products.find(p => p.code.toLowerCase() === (productCode || '').toLowerCase());

                const parsed = extractCustomerNameAndDetails(cleanText, product?.type || 'general');
                const customerName = parsed.name || 'Pelanggan';
                const details = parsed.details;

                if (!product) {
                    await sessionRepo.clearChatState(merchantId, customerPhone);
                    return await this.sendMessage(merchantId, socket, senderJid, {
                        text: `Siap Kak ${customerName}! Mau pesan produk apa nih Kak? Ketik katalog untuk melihat pilihan produk ya 😊`
                    });
                }

                // Jika pembeli langsung menyertakan rincian / instruksi / alamat sekaligus dalam 1 pesan
                if (details && details.length >= 2) {
                    await sessionRepo.clearChatState(merchantId, customerPhone);
                    const isPhysical = product.type === 'physical';
                    const shippingAddress = isPhysical ? details : null;
                    const orderNotes = !isPhysical ? details : null;

                    const orderResult = await orderService.createCheckoutOrder(merchantId, customerPhone, product, qty, shippingAddress, customerName, orderNotes);
                    if (!orderResult.success) {
                        return await this.sendMessage(merchantId, socket, senderJid, { text: orderResult.message });
                    }

                    if (orderResult.qrBuffer) {
                        return await this.sendMessage(merchantId, socket, senderJid, {
                            image: orderResult.qrBuffer,
                            caption: orderResult.summaryText
                        });
                    } else {
                        return await this.sendMessage(merchantId, socket, senderJid, { text: orderResult.summaryText });
                    }
                }

                // Jika belum ada details, tanyakan sesuai jenis produk dengan menyebut nama pemesan yang bersih
                // Jika produk fisik -> minta alamat pengiriman lengkap
                if (product.type === 'physical') {
                    await sessionRepo.setChatState(merchantId, customerPhone, 'AWAITING_PHYSICAL_ADDRESS', {
                        productCode: product.code,
                        productName: product.name,
                        price: product.price,
                        qty,
                        customerName,
                        type: 'physical'
                    });
                    return await this.sendMessage(merchantId, socket, senderJid, {
                        text: `Siap Kak ${customerName}! 👍\n\nUntuk pesanan ${product.name} (${formatRupiah(product.price * qty)}), boleh kirimkan alamat pengiriman lengkapnya ya Kak (Jalan, RT/RW, Kecamatan, Kota, Kode Pos) 📦`
                    });
                }

                // Jika produk jasa -> minta detail instruksi/brief
                if (product.type === 'service') {
                    await sessionRepo.setChatState(merchantId, customerPhone, 'AWAITING_SERVICE_NOTES', {
                        productCode: product.code,
                        productName: product.name,
                        price: product.price,
                        qty,
                        customerName,
                        type: 'service'
                    });
                    return await this.sendMessage(merchantId, socket, senderJid, {
                        text: `Siap Kak ${customerName}! 👍\n\nUntuk pesanan ${product.name} (${formatRupiah(product.price * qty)}), boleh jelaskan detail instruksi atau kebutuhan jasa yang diinginkan ya Kak 🛠️😊`
                    });
                }

                // Jika produk digital -> minta email/catatan
                await sessionRepo.setChatState(merchantId, customerPhone, 'AWAITING_DIGITAL_NOTES', {
                    productCode: product.code,
                    productName: product.name,
                    price: product.price,
                    qty,
                    customerName,
                    type: 'digital'
                });
                return await this.sendMessage(merchantId, socket, senderJid, {
                    text: `Siap Kak ${customerName}! 👍\n\nUntuk pengiriman dan aktivasi ${product.name}, boleh infokan email akun atau catatan khususnya ya Kak (bisa ketik email akun Anda, atau balas langsung jika tidak ada catatan) ✨`
                });
            } else {
                return await this.sendMessage(merchantId, socket, senderJid, {
                    text: `Boleh tahu pesanannya atas nama siapa ya, Kak? 😊\n(Ketik 0 jika ingin membatalkan)`
                });
            }
        }

        // 3. STEP: Sedang mengisi alamat (produk fisik), instruksi jasa (service), atau catatan/email (digital)
        if (currentStep === 'AWAITING_PHYSICAL_ADDRESS' || currentStep === 'AWAITING_SERVICE_NOTES' || currentStep === 'AWAITING_DIGITAL_NOTES') {
            const isSkip = isSkipNotes;
            // Jika customer menyapa, bertanya, atau bingung (dan bukan menyatakan skip catatan), batalkan state lama
            if (!isSkip && (isGreeting || isQuestion || isConfusedAboutInvoice)) {
                await sessionRepo.clearChatState(merchantId, customerPhone);
                // Lanjut ke AI Agent untuk merespon pertanyaan / sapaan / klarifikasi dengan luwes
            } else {
                const { productCode, qty = 1, customerName: rawCustomerName, type } = chatState.temp_data || {};
                const product = await productRepo.getProductByCode(merchantId, productCode);
                await sessionRepo.clearChatState(merchantId, customerPhone);

                if (!product) {
                    return await this.sendMessage(merchantId, socket, senderJid, {
                        text: '❌ Terjadi kesalahan: Produk tidak ditemukan lagi. Silakan pesan ulang.'
                    });
                }

                // Cek apakah customer merujuk ke chat sebelumnya ("itu udah dijelasin diatas", "kan tadi udah", dll)
                // atau jika rawCustomerName dari percakapan sebelumnya ternyata sudah memuat rincian/catatan
                const isReferringToPrevious = /\b(udah|sudah|tadi|diatas|atas|sebelah|samping|koma|nama saya|kan udah|kan sudah|baca)\b/i.test(lowerText);
                const prevParsed = extractCustomerNameAndDetails(rawCustomerName || '');

                let finalCustomerName = rawCustomerName || 'Pelanggan';
                let notes = isSkip ? null : (cleanText || (hasImage ? 'Lihat lampiran gambar yang sudah diteruskan ke admin siaga' : ''));

                if (isReferringToPrevious || prevParsed.details) {
                    if (prevParsed.name) finalCustomerName = prevParsed.name;
                    if (prevParsed.details) {
                        notes = prevParsed.details;
                    }
                }

                let isPhysical = type === 'physical';
                let shippingAddress = isPhysical ? notes : null;
                let orderNotes = !isPhysical ? notes : null;

                const orderResult = await orderService.createCheckoutOrder(merchantId, customerPhone, product, qty, shippingAddress, finalCustomerName, orderNotes);
                if (!orderResult.success) {
                    return await this.sendMessage(merchantId, socket, senderJid, { text: orderResult.message });
                }

                if (orderResult.qrBuffer) {
                    return await this.sendMessage(merchantId, socket, senderJid, {
                        image: orderResult.qrBuffer,
                        caption: orderResult.summaryText
                    });
                } else {
                    return await this.sendMessage(merchantId, socket, senderJid, { text: orderResult.summaryText });
                }
            }
        }

        // 4. STEP: Menunggu input jumlah / kuantitas barang
        if (currentStep === 'AWAITING_QTY') {
            const qty = parseInt(cleanText, 10);
            if (isNaN(qty) || qty <= 0) {
                return await this.sendMessage(merchantId, socket, senderJid, {
                    text: `Masukkan angka jumlah yang valid (minimal 1) ya kak, contoh: 1 atau 2.\n(Ketik 0 jika ingin membatalkan)`
                });
            }

            const productCode = chatState.temp_data?.productCode;
            const result = await orderService.initiateOrder(merchantId, customerPhone, productCode, qty);
            if (!result.success) {
                await sessionRepo.clearChatState(merchantId, customerPhone);
                return await this.sendMessage(merchantId, socket, senderJid, { text: result.message });
            }

            if (result.requireAddress) {
                return await this.sendMessage(merchantId, socket, senderJid, { text: result.message });
            }

            await sessionRepo.clearChatState(merchantId, customerPhone);

            // Kirim QRIS terpadu dengan rincian lengkap dalam 1 pesan
            if (result.qrBuffer) {
                await this.sendMessage(merchantId, socket, senderJid, {
                    image: result.qrBuffer,
                    caption: result.summaryText
                });
            } else {
                await this.sendMessage(merchantId, socket, senderJid, { text: result.summaryText });
            }
            return;
        }

        // 5. STEP: Menunggu input nomor invoice (Cek Status Pesanan)
        if (currentStep === 'AWAITING_INVOICE_NUMBER') {
            let inv = cleanText.toUpperCase();
            if (!inv.startsWith('INV-')) {
                const numOnly = inv.replace(/\D/g, '');
                if (numOnly.length >= 6) inv = `INV-${numOnly}`;
            }

            const order = await orderRepo.getOrderByInvoice(inv);
            await sessionRepo.clearChatState(merchantId, customerPhone);

            if (!order || order.merchant_id !== merchantId) {
                return await this.sendMessage(merchantId, socket, senderJid, {
                    text: `Pesanan dengan invoice ${cleanText} tidak ditemukan nih kak.\nKetik katalog untuk melihat daftar produk ya!`
                });
            }

            const formattedTotal = formatRupiah(order.total_amount);
            let statusBadge = order.status === 'PAID' ? '✅ Lunas (Sedang Diproses)' :
                               order.status === 'COMPLETED' ? '🎉 Selesai' :
                               order.status === 'UNPAID' ? '⏳ Menunggu Pembayaran' : order.status;

            let reply = `Status Pesanan: ${order.invoice_code}\n\n` +
                        `• Status: ${statusBadge}\n` +
                        `• Total: ${formattedTotal}\n` +
                        `• Tanggal: ${new Date(order.created_at).toLocaleString('id-ID')}\n`;

            if (order.status === 'UNPAID' && order.order_notes) {
                reply += `• Batas Waktu: ⏰ ${formatExpiryDisplay(order.order_notes)}\n`;
            }

            if (order.shipping_address) {
                reply += `• Alamat: ${order.shipping_address}\n`;
            }
            reply += `\nKetik katalog jika ingin melihat produk lainnya ya kak! 😊`;

            return await this.sendMessage(merchantId, socket, senderJid, { text: reply });
        }

        // 5.5 STEP: Menunggu pilihan Admin (Multi-Admin Routing)
        if (currentStep === 'AWAITING_ADMIN_SELECTION') {
            const adminRepo = require('../database/repositories/adminRepo');
            const { adminIds = [] } = chatState.temp_data || {};
            await sessionRepo.clearChatState(merchantId, customerPhone);

            const activeAdmins = await adminRepo.getActiveAdmins(merchantId);
            let selectedAdmin = null;

            // 1. Cek pilihan angka (1, 2, 3...)
            const numChoice = parseInt(cleanText, 10);
            if (!isNaN(numChoice) && numChoice >= 1 && numChoice <= adminIds.length) {
                const targetId = adminIds[numChoice - 1];
                selectedAdmin = activeAdmins.find(a => a.id === targetId);
            }

            // 2. Cek kecocokan nama / role
            if (!selectedAdmin) {
                selectedAdmin = activeAdmins.find(a => 
                    lowerText.includes(a.name.toLowerCase()) || 
                    lowerText.includes(a.role.toLowerCase()) ||
                    lowerText.includes((a.role_label || '').toLowerCase())
                );
            }

            if (selectedAdmin) {
                const liveChatService = require('../services/liveChatService');
                return await liveChatService.startSession(merchantId, socket, {
                    customerPhone,
                    customerName: 'Pelanggan',
                    customerJid: senderJid,
                    adminPhone: selectedAdmin.phone,
                    adminName: selectedAdmin.name,
                    adminRole: selectedAdmin.role,
                    adminRoleLabel: selectedAdmin.role_label,
                    reason: 'Pelanggan memilih admin dari menu bantuan'
                });
            }
        }

        // 6. DELEGASI KE HUMANIZED AI AGENT SERVICE
        // AI Agent menangani natural language, deteksi niat beli dari obrolan santai ("beli netflix 1", "ready spotify?", dsb),
        // tanya harga, pembayaran, dan auto-checkout QRIS KitaPay.
        return await aiAgentService.handleCustomerMessage({
            merchantId,
            socket,
            msgInfo
        });
    }
}

module.exports = new CustomerFlow();
