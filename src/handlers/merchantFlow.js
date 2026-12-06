const productRepo = require('../database/repositories/productRepo');
const orderRepo = require('../database/repositories/orderRepo');
const sessionRepo = require('../database/repositories/sessionRepo');
const promotionService = require('../services/promotionService');

class MerchantFlow {
    async handleMessage(merchantId, socket, msgInfo) {
        const { senderJid, text } = msgInfo;
        const cleanText = text.trim();

        // 1. !adminmenu / !admin
        if (cleanText === '!admin' || cleanText === '!adminmenu') {
            const menuText = `👑 *MENU PENGELOLA TOKO (ADMIN)*\n\n` +
                             `• *!stok* : Cek semua stok barang toko\n` +
                             `• *!pesanan* : Lihat daftar 10 pesanan terbaru\n` +
                             `• *!setowner [NOMOR]* : Atur nomor WA owner untuk notifikasi pesanan fisik/jasa\n` +
                             `• *!tambahproduk [KODE] [NAMA] [HARGA] [STOK] [TIPE]*\n` +
                             `  _Contoh: !tambahproduk VP100 Voucher_100k 95000 10 digital_\n\n` +
                             `📢 *FITUR IKLAN & PROMOSI:*\n` +
                             `• *!iklan [KODE]* : Kirim flyer iklan produk ke semua grup whitelist\n` +
                             `• *!poststatus [KODE]* : Posting flyer iklan ke Status WhatsApp (Story WA)\n` +
                             `• *!promosi [KODE]* : Posting ke Status WA sekaligus broadcast ke grup whitelist\n` +
                             `  _Contoh: !iklan JOKI01 atau !poststatus JOKI01_\n`;
            return await socket.sendMessage(senderJid, { text: menuText });
        }

        // 2. !stok atau !listproduk
        if (cleanText === '!stok' || cleanText === '!listproduk') {
            const products = await productRepo.getProductsByMerchant(merchantId);
            if (products.length === 0) {
                return await socket.sendMessage(senderJid, {
                    text: '⚠️ Belum ada produk yang didaftarkan. Gunakan *!tambahproduk* atau input via dashboard Kitapay.'
                });
            }

            let report = `📦 *DAFTAR STOK BARANG TOKO (${products.length} item)*\n\n`;
            products.forEach((p, idx) => {
                const formattedPrice = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(p.price);
                report += `${idx + 1}. *${p.name}* (\`${p.code}\`)\n` +
                          `   • Tipe: ${p.type} | Stok: *${p.stock}*\n` +
                          `   • Harga: ${formattedPrice}\n\n`;
            });

            return await socket.sendMessage(senderJid, { text: report });
        }

        // 3. !pesanan
        if (cleanText === '!pesanan') {
            const orders = await orderRepo.getOrdersByMerchant(merchantId, 10);
            if (orders.length === 0) {
                return await socket.sendMessage(senderJid, { text: 'Belum ada pesanan masuk.' });
            }

            let list = `📋 *10 PESANAN TERAKHIR*\n\n`;
            orders.forEach((o, idx) => {
                const formattedPrice = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(o.total_amount);
                list += `${idx + 1}. *${o.invoice_code}* [${o.status}]\n` +
                        `   • Pembeli: ${o.customer_phone}\n` +
                        `   • Total: ${formattedPrice}\n` +
                        `   • Waktu: ${new Date(o.created_at).toLocaleTimeString('id-ID')}\n\n`;
            });

            return await socket.sendMessage(senderJid, { text: list });
        }

        // 4. !setowner [NOMOR_HP] atau !owner [NOMOR_HP]
        if (cleanText.startsWith('!setowner ') || cleanText.startsWith('!owner ')) {
            const rawPhone = cleanText.split(/\s+/)[1];
            if (!rawPhone) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Format salah!\nContoh: *!setowner 081234567890*`
                });
            }

            let cleanPhone = rawPhone.replace(/\D/g, '');
            if (cleanPhone.startsWith('0')) cleanPhone = '62' + cleanPhone.substring(1);

            await sessionRepo.updateStatus(merchantId, undefined, { owner_phone: cleanPhone });

            return await socket.sendMessage(senderJid, {
                text: `✅ *Nomor WhatsApp Owner Berhasil Diperbarui!*\n\n` +
                      `Setiap ada pesanan produk fisik/jasa baru yang masuk atau lunas, notifikasi dan rincian lengkap pembeli akan otomatis dikirimkan ke:\n` +
                      `👉 *+${cleanPhone}*`
            });
        }

        // 5. !tambahproduk [KODE] [NAMA] [HARGA] [STOK] [TIPE]
        if (cleanText.startsWith('!tambahproduk ')) {
            const raw = cleanText.substring(14).trim();
            const parts = raw.split(/\s+/);

            if (parts.length < 5) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Format salah!\nContoh: *!tambahproduk VP100 Voucher_Game 100000 5 digital*`
                });
            }

            const [code, name, priceStr, stockStr, type] = parts;
            const price = parseInt(priceStr, 10);
            const stock = parseInt(stockStr, 10);
            const lowerType = type.toLowerCase();
            const cleanType = (lowerType === 'fisik' || lowerType === 'physical') ? 'physical' :
                              (lowerType === 'jasa' || lowerType === 'service') ? 'service' : 'digital';

            if (isNaN(price) || isNaN(stock)) {
                return await socket.sendMessage(senderJid, { text: '❌ Harga dan stok harus berupa angka!' });
            }

            try {
                const cleanName = name.replace(/_/g, ' ');
                await productRepo.upsertProduct(merchantId, {
                    code,
                    name: cleanName,
                    price,
                    stock,
                    type: cleanType,
                    description: `Produk ${cleanName}`
                });

                return await socket.sendMessage(senderJid, {
                    text: `✅ *Produk Berhasil Ditambahkan!*\n\n• Kode: \`${code.toUpperCase()}\`\n• Nama: *${cleanName}*\n• Harga: Rp ${price.toLocaleString('id-ID')}\n• Stok: ${stock}\n• Tipe: ${cleanType}`
                });
            } catch (err) {
                return await socket.sendMessage(senderJid, { text: `❌ Gagal menambahkan produk: ${err.message}` });
            }
        }

        // 6. !iklan [KODE] atau !broadcast [KODE] -> Broadcast flyer ke grup-grup whitelist
        if (cleanText.startsWith('!iklan ') || cleanText.startsWith('!broadcast ')) {
            const rawCode = cleanText.split(/\s+/)[1];
            if (!rawCode) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Format salah!\nContoh: *!iklan JOKI01*`
                });
            }

            const product = await productRepo.getProductByCode(merchantId, rawCode);
            if (!product) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Produk dengan kode *${rawCode.toUpperCase()}* tidak ditemukan.`
                });
            }

            await socket.sendMessage(senderJid, {
                text: `⏳ Sedang menyiapkan banner & menyiarkan iklan produk *${product.name}* ke grup WhatsApp...`
            });

            try {
                const result = await promotionService.executePromotion(merchantId, {
                    productCode: product.code,
                    promoType: 'promo',
                    targets: ['groups']
                });

                const groupsResult = result.groupsResult;
                if (groupsResult && groupsResult.success) {
                    return await socket.sendMessage(senderJid, {
                        text: `✅ *Iklan Produk Berhasil Dibroadcast ke Grup!*\n━━━━━━━━━━━━━━━━━━━━\n` +
                              `• Produk   : *${product.name}* (\`${product.code}\`)\n` +
                              `• Terkirim : *${groupsResult.sentCount} grup WhatsApp*\n` +
                              (groupsResult.failedCount > 0 ? `• Gagal    : ${groupsResult.failedCount} grup\n` : '') +
                              `\n_Flyer modern & rincian produk sudah terkirim._`
                    });
                } else {
                    return await socket.sendMessage(senderJid, {
                        text: `⚠️ Gagal broadcast ke grup: ${groupsResult?.error || 'Tidak ada grup whitelisted aktif'}`
                    });
                }
            } catch (err) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Error broadcast iklan: ${err.message}`
                });
            }
        }

        // 7. !poststatus [KODE] atau !statuswa [KODE] -> Post ke WhatsApp Status (Story)
        if (cleanText.startsWith('!poststatus ') || cleanText.startsWith('!statuswa ')) {
            const rawCode = cleanText.split(/\s+/)[1];
            if (!rawCode) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Format salah!\nContoh: *!poststatus JOKI01*`
                });
            }

            const product = await productRepo.getProductByCode(merchantId, rawCode);
            if (!product) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Produk dengan kode *${rawCode.toUpperCase()}* tidak ditemukan.`
                });
            }

            await socket.sendMessage(senderJid, {
                text: `⏳ Sedang memproses dan memposting flyer *${product.name}* ke Status WhatsApp...`
            });

            try {
                const result = await promotionService.executePromotion(merchantId, {
                    productCode: product.code,
                    promoType: 'promo',
                    targets: ['status']
                });

                const statusResult = result.statusResult;
                if (statusResult && statusResult.success) {
                    return await socket.sendMessage(senderJid, {
                        text: `✅ *Iklan Produk Berhasil Diposting ke WhatsApp Status!*\n━━━━━━━━━━━━━━━━━━━━\n` +
                              `• Produk      : *${product.name}* (\`${product.code}\`)\n` +
                              `• Jangkauan   : *${statusResult.recipientsCount} kontak/pelanggan*\n` +
                              `\n_Buka tab Pembaruan (Status) WhatsApp Anda untuk melihat cerita yang baru saja diposting._`
                    });
                } else {
                    return await socket.sendMessage(senderJid, {
                        text: `⚠️ Gagal memposting status: ${statusResult?.error || 'Koneksi error'}`
                    });
                }
            } catch (err) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Error post status: ${err.message}`
                });
            }
        }

        // 8. !promosi [KODE] -> Post ke Status WA SEKALIGUS broadcast ke grup-grup whitelist
        if (cleanText.startsWith('!promosi ')) {
            const rawCode = cleanText.split(/\s+/)[1];
            if (!rawCode) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Format salah!\nContoh: *!promosi JOKI01*`
                });
            }

            const product = await productRepo.getProductByCode(merchantId, rawCode);
            if (!product) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Produk dengan kode *${rawCode.toUpperCase()}* tidak ditemukan.`
                });
            }

            await socket.sendMessage(senderJid, {
                text: `⏳ Sedang memposting ke Status WhatsApp DAN menyiarkan ke grup whitelist...`
            });

            try {
                const result = await promotionService.executePromotion(merchantId, {
                    productCode: product.code,
                    promoType: 'promo',
                    targets: ['status', 'groups']
                });

                return await socket.sendMessage(senderJid, {
                    text: `🚀 *Promosi Produk Berhasil Diterbitkan!*\n━━━━━━━━━━━━━━━━━━━━\n` +
                          `• Produk   : *${product.name}* (\`${product.code}\`)\n` +
                          `• Status WA : 🟢 Berhasil (Menjangkau ${result.statusResult?.recipientsCount || 0} kontak)\n` +
                          `• Grup WA   : 🟢 Terkirim ke ${result.groupsResult?.sentCount || 0} grup whitelist`
                });
            } catch (err) {
                return await socket.sendMessage(senderJid, {
                    text: `❌ Error promosi: ${err.message}`
                });
            }
        }
    }
}

module.exports = new MerchantFlow();
