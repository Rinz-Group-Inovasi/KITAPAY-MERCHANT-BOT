try {
    const { Agent, setGlobalDispatcher } = require('undici');
    setGlobalDispatcher(new Agent({ connect: { family: 4 } }));
} catch (e) {}

const { GoogleGenerativeAI } = require('@google/generative-ai');
const catalogService = require('./catalogService');
const orderService = require('./orderService');
const orderRepo = require('../database/repositories/orderRepo');
const sessionRepo = require('../database/repositories/sessionRepo');
const adminRepo = require('../database/repositories/adminRepo');
const sessionManager = require('../core/sessionManager');
const config = require('../../config');
const { logActivity } = require('../utils/logger');
const { resolveLidToPhone } = require('../utils/jidHelper');
const { extractCustomerNameAndDetails } = require('../utils/customerParser');

function formatRupiah(val) {
    return new Intl.NumberFormat('id-ID', {
        style: 'currency',
        currency: 'IDR',
        minimumFractionDigits: 0,
        maximumFractionDigits: 0
    }).format(Number(val) || 0);
}

function cleanHumanText(str) {
    if (!str) return str;
    let s = str;
    // Hapus kode teknis internal seperti [CANVA1], [NETFLIX1], [LOGO01]
    s = s.replace(/\[[A-Z0-9_\-]+\]\s*/gi, '');
    // Hapus tanda bintang ganda **bold** -> bold
    s = s.replace(/\*\*(.*?)\*\*/g, '$1');
    // Hapus tanda bintang tunggal *kata* -> kata
    s = s.replace(/\*([^*\n]+)\*/g, '$1');
    return s.trim();
}

/**
 * Mencocokkan teks obrolan dengan produk katalog secara cerdas (Fuzzy matching)
 */
function matchProductFuzzy(text, products) {
    if (!text || !products || products.length === 0) return null;
    const clean = text.toLowerCase();

    // 1. Cek kode persis atau nama lengkap
    let found = products.find(p => clean.includes(p.code.toLowerCase()) || clean.includes(p.name.toLowerCase()));
    if (found) return found;

    // 2. Cek kata kunci utama nama produk (abaikan kata umum)
    const stopWords = new Set(['1', '2', '3', 'bulan', 'bln', 'hari', 'tahun', 'pro', 'premium', 'akun', 'dan', 'atau', 'paket', 'desain']);
    for (const p of products) {
        const words = p.name.toLowerCase().split(/\s+/).filter(w => w.length >= 3 && !stopWords.has(w));
        if (words.some(w => clean.includes(w))) {
            return p;
        }
    }

    // 3. Cek kata dengan panjang >= 4
    for (const p of products) {
        const words = p.name.toLowerCase().split(/\s+/).filter(w => w.length >= 4);
        if (words.some(w => clean.includes(w))) {
            return p;
        }
    }
    return null;
}

class AIAgentService {
    constructor() {
        this.conversationHistory = new Map();
        this.contextProducts = new Map();
        this.maxHistoryLength = 10;
    }

    getHistory(sessionKey) {
        if (!this.conversationHistory.has(sessionKey)) {
            this.conversationHistory.set(sessionKey, []);
        }
        return this.conversationHistory.get(sessionKey);
    }

    addToHistory(sessionKey, role, text) {
        const history = this.getHistory(sessionKey);
        history.push({
            role: role === 'user' ? 'user' : 'model',
            parts: [{ text }]
        });
        if (history.length > this.maxHistoryLength) {
            history.splice(0, history.length - this.maxHistoryLength);
        }
    }

    clearHistory(sessionKey) {
        this.conversationHistory.delete(sessionKey);
        this.contextProducts.delete(sessionKey);
    }

    async sendMessage(merchantId, socket, jid, content) {
        try {
            if (socket) {
                let targetJid = jid;
                if (targetJid && targetJid.endsWith('@lid')) {
                    try {
                        const resolved = resolveLidToPhone(merchantId, targetJid);
                        if (resolved.phone && resolved.realJid.endsWith('@s.whatsapp.net')) {
                            targetJid = resolved.realJid;
                        }
                    } catch (e) {}
                }
                const res = await socket.sendMessage(targetJid, content);
                try {
                    logActivity('OUTGOING_MESSAGE_SENT', {
                        merchantId,
                        targetJid,
                        messageId: res?.key?.id,
                        hasText: Boolean(content?.text || content?.caption)
                    });
                } catch (e) {}
                try {
                    const messageRouter = require('../handlers/messageRouter');
                    if (res?.key?.id && messageRouter.trackBotMessage) {
                        messageRouter.trackBotMessage(res.key.id);
                    }
                } catch (e) {}
                return res;
            }
        } catch (e) {
            console.warn(`[AIAgentService] Direct socket.sendMessage gagal (${e.message}), menggunakan sessionManager...`);
        }
        return await sessionManager.sendMessage(merchantId, jid, content);
    }

    async simulateTyping(socket, jid, textLength = 40) {
        if (!socket || !jid) return;
        try {
            await socket.sendPresenceUpdate('composing', jid);
            const delay = Math.min(2200, Math.max(1000, textLength * 20));
            await new Promise(r => setTimeout(r, delay));
            await socket.sendPresenceUpdate('paused', jid);
        } catch (e) {}
    }

    getToolDeclarations() {
        return [
            {
                name: 'kirim_katalog_lengkap',
                description: 'Mengirimkan pesan ringkasan katalog seluruh produk toko secara lengkap. HANYA dipanggil jika pelanggan secara eksplisit meminta melihat seluruh daftar menu / katalog toko (misal: "minta katalog lengkap dong", "lihat semua menu"). DILARANG memanggil tool ini jika pelanggan menanyakan atau tertarik pada produk tertentu (misal: "jasa desain", "canva", "netflix").',
                parameters: {
                    type: 'OBJECT',
                    properties: {}
                }
            },
            {
                name: 'buat_pesanan_qris',
                description: 'Membuat tagihan transaksi pembayaran QRIS resmi KitaPay setelah nama pemesan dan instruksi/alamat/catatan pesanan sudah diketahui dari pelanggan.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        kode_produk: {
                            type: 'STRING',
                            description: 'Kode unik atau nama produk yang ingin dibeli pelanggan (misal: "NETFLIX1", "CANVA1", "KAOS01", "LOGO01").'
                        },
                        jumlah: {
                            type: 'INTEGER',
                            description: 'Kuantitas atau jumlah unit barang yang dibeli (minimal 1).'
                        },
                        nama_pemesan: {
                            type: 'STRING',
                            description: 'Nama pemesan atau pelanggan untuk dicantumkan pada invoice pesanan.'
                        },
                        instruksi_atau_alamat: {
                            type: 'STRING',
                            description: 'Alamat pengiriman lengkap (jika produk fisik), instruksi/brief pengerjaan (jika produk jasa), atau email akun/catatan pengiriman (jika produk digital).'
                        }
                    },
                    required: ['kode_produk', 'jumlah', 'nama_pemesan', 'instruksi_atau_alamat']
                }
            },
            {
                name: 'revisi_data_pesanan',
                description: 'Mengoreksi atau merevisi nama pemesan, alamat pengiriman, atau catatan pada pesanan yang BELUM DIBAYAR (UNPAID) yang masih aktif, tanpa membuat tagihan/invoice baru yang menumpuk.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        nama_pemesan_baru: {
                            type: 'STRING',
                            description: 'Nama pemesan yang baru setelah diperbaiki/direvisi.'
                        },
                        catatan_atau_alamat_baru: {
                            type: 'STRING',
                            description: 'Catatan, instruksi, atau alamat baru jika ada perubahan.'
                        }
                    },
                    required: ['nama_pemesan_baru']
                }
            },
            {
                name: 'cek_status_pesanan',
                description: 'Mengecek status pembayaran dan riwayat pesanan pelanggan berdasarkan nomor invoice atau nomor WhatsApp mereka.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        invoice_code: {
                            type: 'STRING',
                            description: 'Kode invoice pesanan jika pelanggan menyebutkannya (misal: "INV-12345").'
                        }
                    }
                }
            },
            {
                name: 'hubungi_admin',
                description: 'Menghubungkan pelanggan dengan admin/owner toko manusia untuk komplain, bantuan khusus, atau kendala transaksi.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        alasan: {
                            type: 'STRING',
                            description: 'Rangkuman alasan pelanggan memerlukan bantuan admin manusia.'
                        }
                    },
                    required: ['alasan']
                }
            }
        ];
    }

    buildSystemInstruction(session, products, activeAdmins = []) {
        const storeName = session?.bot_name || 'Toko Kami';
        const greeting = session?.greeting_message || 'Selamat datang di toko kami!';

        const productSummary = (products || []).map(p => 
            `- Produk: ${p.name} (Kode internal tool: ${p.code}) | Harga: ${formatRupiah(p.price)} | Tipe: ${p.type} | Stok: ${p.stock}${p.description ? ' | Info: ' + p.description : ''}`
        ).join('\n');

        const adminSummary = (activeAdmins && activeAdmins.length > 0)
            ? activeAdmins.map(a => `- ${a.name} (${a.role_label || a.role}): ${a.description || 'Admin toko'}`).join('\n')
            : '- Admin Toko (Umum)';

        return `Kamu adalah admin WhatsApp toko online "${storeName}".
Website/Platform Pembayaran Toko: Menggunakan KitaPay (QRIS Instan Otomatis).
Sapaan Awal Toko: "${greeting}"

DAFTAR PRODUK TOKO:
${productSummary || '(Belum ada produk terdaftar)'}

TIM MULTI-ADMIN TOKO:
${adminSummary}

ATURAN GAYA BAHASA & KETIKAN (SANGAT PENTING - WAJIB PATUH):
1. Gaya Bicara:
   - Bersikaplah layaknya admin online shop WhatsApp manusia asli di Indonesia: ramah, santai, luwes, komunikatif, dan to-the-point.
   - Panggil pembeli dengan sapaan akrab "kak" atau "kakak", dan gunakan emoji secukupnya yang manis dan ramah (😊, 🙏, ✨, 🥰).
   - JANGAN berbicara kaku seperti robot, AI korporat, atau customer service birokratis.

2. DILARANG TANDA BINTANG & MARKDOWN TEBAL:
   - JANGAN gunakan format markdown ganda tebal (seperti **teks**).
   - JANGAN membubuhi tanda bintang (*) di setiap baris, kata, atau nama produk.
   - Gunakan teks polos mengalir biasa layaknya orang mengetik di aplikasi WhatsApp HP.

3. DILARANG MENYEBUT KODE INTERNAL PRODUK:
   - JANGAN PERNAH menyebutkan atau mengetik kode produk internal toko seperti [CANVA1], [NETFLIX1], [LOGO01] di pesan ke pelanggan!
   - Kode tersebut HANYA untuk parameter internal saat memanggil tool. Kepada pelanggan, selalu sebut nama produknya secara wajar dan natural (misalnya: "Canva Pro", "Netflix Premium", "Desain Logo").

4. DILARANG MEMBUAT DAFTAR KAKU / NUMBERING PANJANG:
   - Jangan menyusun jawaban dengan penomoran kaku (1., 2., 3.) atau format pointer poin-poin panjang seperti buatan ChatGPT, kecuali jika pembeli memang bertanya daftar banyak pilihan.
   - Jawablah dengan kalimat mengalir santai.
   - Contoh saat pembeli bertanya "selain jasa desain ada apa aja?":
     "Ada kak! Selain desain logo, kita juga ready Canva Pro 1 Bulan (15rb) sama Netflix Premium 1 Bulan (35rb). Kakak lagi butuh yang mana nih? 😊"

5. ATURAN PENERBITAN QRIS & PEMESANAN:
   - JANGAN PERNAH memanggil 'buat_pesanan_qris' jika pelanggan hanya menyapa (halo, hai, p), bertanya ketersediaan / info / harga, atau mengekspresikan pertanyaan/kebingungan.
   - Panggil 'buat_pesanan_qris' HANYA jika pembeli sudah jelas berniat membeli DAN SUDAH memberikan nama pemesan serta instruksi/alamat/catatannya.
   - Jika pembeli ingin beli tapi BELUM menyebut nama dan detail (alamat / catatan / email):
     Tanyakan dengan santai dan ramah:
     * Produk Digital: "Siap kak! Mau pesan [Nama Produk]-nya atas nama siapa ya? Dan boleh infokan email akun atau catatan khusus untuk aktivasinya kak? 😊"
     * Produk Fisik: "Siap kak! Mau pesan [Nama Produk]-nya atas nama siapa ya? Dan boleh kirimkan alamat lengkap pengirimannya ya kak 📦😊"
     * Produk Jasa: "Siap kak! Mau pesan [Nama Produk]-nya atas nama siapa ya? Dan boleh jelaskan konsep atau kebutuhan yang kakak inginkan ya kak 🛠️😊"
   - Jika pembeli menjawab bertahap (misal baru sebut nama): sambut namanya lalu tanyakan catatan/email/alamatnya dengan santai.
   - Jika pembeli sudah memberikan nama dan catatan (atau bilang langsung saja / tanpa catatan): BARU panggil tool 'buat_pesanan_qris'.

6. REVISI PESANAN:
   - Jika pembeli mengoreksi nama, alamat, atau catatan dari pesanan yang belum dibayar:
     Panggil tool 'revisi_data_pesanan'. JANGAN panggil 'buat_pesanan_qris' agar tidak dobel tagihan.

7. KATALOG LENGKAP:
   - JANGAN mengirimkan katalog lengkap jika pembeli hanya menanyakan 1 produk spesifik.
   - Panggil tool 'kirim_katalog_lengkap' HANYA jika pembeli secara eksplisit meminta melihat semua katalog/menu.

8. BANTUAN MANUSIA / HUBUNGI ADMIN:
   - Jika pelanggan komplain, mengajukan kendala pembayaran, bertanya hal di luar katalog toko, atau ingin berbicara langsung dengan manusia, panggil tool 'hubungi_admin' dengan menyertakan alasan yang jelas.

9. METODE PEMBAYARAN:
   - Semua Bank (BCA, Mandiri, BRI, BNI, dll) dan semua E-Wallet (GoPay, OVO, DANA, ShopeePay) melalui QRIS resmi KitaPay tanpa perlu konfirmasi manual (otomatis lunas).`;
    }

    async handleCustomerMessage({ merchantId, socket, msgInfo }) {
        const { senderJid, customerPhone, text } = msgInfo;
        const sessionKey = `${merchantId}:${customerPhone}`;

        const session = await sessionRepo.getSession(merchantId);
        const products = await catalogService.getCatalog(merchantId);

        const cleanText = text.trim();
        const lower = cleanText.toLowerCase();

        // 1. FAST PRE-CHECK: Pertanyaan seputar Katalog Produk (tanpa niat beli langsung)
        // Menanggapi secara instan (<0.3 detik) tanpa harus menunggu roundtrip remote AI
        const isAskingCatalog = /\b(katalog|menu|pricelist|daftar\s*(harga|produk|barang)?|list\s*(produk|harga|barang)?|ada\s*apa\s*aja|jual\s*(apa|produk)\s*aja|produk\s*(ada|apa|ready)\s*aja|mau\s*tau\s*produk|produknya\s*apa\s*aja)\b/i.test(lower) &&
                                !/\b(beli|order|pesan|ambil|checkout|cara)\b/i.test(lower);

        if (isAskingCatalog) {
            await this.simulateTyping(socket, senderJid, 35);
            const storeName = session?.bot_name || 'Toko Kami';
            const catalogText = catalogService.formatCatalogMessage(products, storeName);
            const intro = `Halo kak! Ini daftar produk yang ready di toko kami saat ini yaa ✨\n\n` +
                          `${catalogText}\n\n` +
                          `Mau pesan? Cukup balas santai, misal: "Beli 1" atau sebutkan nama produk yang diinginkan ya kak! 😊`;
            await this.sendMessage(merchantId, socket, senderJid, { text: intro });
            return;
        }

        // 2. FAST PRE-CHECK: Pertanyaan Metode Pembayaran murni
        // Misal: "metode pembayaran", "cara bayar apa aja", "bisa bayar lewat apa", "pembayaran via apa"
        const isPaymentMethodQuery = /\b(metode\s*pembayaran|cara\s*bayar|sistem\s*pembayaran|bisa\s*bayar\s*(lewat|pake|pakai|via)|bayar\s*(lewat|via|pake|pakai)\s*apa)\b/i.test(lower) &&
                                     !/\b(beli|order|pesan|ambil)\b/i.test(lower);
        if (isPaymentMethodQuery) {
            await this.simulateTyping(socket, senderJid, 35);
            const payInfo = `Halo kak! Untuk pembayaran di toko kami sangat praktis menggunakan QRIS Resmi (KitaPay) ya kak ✨\n\n` +
                            `Bisa dibayar melalui:\n` +
                            `• Semua Bank: BCA, Mandiri, BRI, BNI, BSI, CIMB, Permata, dll.\n` +
                            `• Semua E-Wallet: GoPay, OVO, DANA, ShopeePay, LinkAja.\n\n` +
                            `Kelebihan QRIS Kami: otomatis terverifikasi seketika tanpa perlu kirim bukti transfer 🥰\n\n` +
                            `Mau langsung dibantu order produk apa nih kak? (Ketik "katalog" untuk melihat daftar produk ya)`;
            await this.sendMessage(merchantId, socket, senderJid, { text: payInfo });
            return;
        }

        // Lacak jika pesan menyebutkan produk tertentu ke dalam memori sesi
        const mentionedProduct = matchProductFuzzy(text, products);
        if (mentionedProduct) {
            this.contextProducts.set(sessionKey, mentionedProduct.code);
        }

        const apiKey = config.ai.geminiApiKey || process.env.GEMINI_API_KEY;

        if (apiKey && config.ai.enabled) {
            const candidateModels = [
                config.ai.model || 'gemini-3.5-flash-lite',
                'gemini-3.5-flash'
            ];

            for (const targetModel of candidateModels) {
                let success = false;
                for (let attempt = 1; attempt <= 2; attempt++) {
                    try {
                        await this.processWithGemini({
                            apiKey,
                            merchantId,
                            socket,
                            senderJid,
                            customerPhone,
                            sessionKey,
                            text,
                            session,
                            products,
                            overrideModel: targetModel
                        });
                        success = true;
                        return;
                    } catch (err) {
                        const isRetryable = /503|timeout|high demand|overloaded/i.test(err.message || '');
                        if (isRetryable && attempt < 2) {
                            console.warn(`[AIAgentService] Gemini (${targetModel}) attempt ${attempt} gagal (${err.message}), mencoba ulang dalam 1 detik...`);
                            await new Promise(r => setTimeout(r, 1000));
                            continue;
                        }
                        console.warn(`[AIAgentService] Model ${targetModel} gagal (${err.message}), mencoba cluster cadangan...`);
                        logActivity('GEMINI_ERROR_FALLBACK', { model: targetModel, error: err.message });
                        break;
                    }
                }
                if (success) return;
            }
        }

        return await this.processWithSmartFallback({
            merchantId,
            socket,
            senderJid,
            customerPhone,
            sessionKey,
            text,
            session,
            products
        });
    }

    async processWithGemini(params) {
        const {
            apiKey,
            merchantId,
            socket,
            senderJid,
            customerPhone,
            sessionKey,
            text,
            session,
            products
        } = params;

        const modelName = params.overrideModel || config.ai.model || 'gemini-3.5-flash-lite';
        const genAI = new GoogleGenerativeAI(apiKey);
        const activeAdmins = await adminRepo.getActiveAdmins(merchantId);
        const model = genAI.getGenerativeModel({
            model: modelName,
            systemInstruction: this.buildSystemInstruction(session, products, activeAdmins),
            tools: [{ functionDeclarations: this.getToolDeclarations() }]
        });

        const history = this.getHistory(sessionKey);
        const chat = model.startChat({ history });

        await this.simulateTyping(socket, senderJid, text.length);

        const sendWithTimeout = async (payload) => {
            let timeoutId;
            const timeoutPromise = new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error('TIMEOUT_GEMINI_API')), 9000);
            });
            try {
                return await Promise.race([chat.sendMessage(payload), timeoutPromise]);
            } finally {
                clearTimeout(timeoutId);
            }
        };

        let result;
        try {
            result = await sendWithTimeout(text);
        } catch (err) {
            console.warn(`[AIAgentService] Gemini API gagal (${err.message}), beralih langsung ke Smart Fallback...`);
            throw err;
        }
        const response = await result.response;
        const functionCalls = response.functionCalls();

        if (functionCalls && functionCalls.length > 0) {
            for (const call of functionCalls) {
                console.log(`🤖 [AIAgent][${merchantId}] AI call tool "${call.name}" args:`, call.args);
                logActivity('AI_TOOL_CALL', { name: call.name, args: call.args });
                const toolResult = await this.executeTool({
                    name: call.name,
                    args: call.args,
                    merchantId,
                    socket,
                    senderJid,
                    customerPhone,
                    sessionKey,
                    session,
                    products
                });

                if (toolResult.handledDirectly) {
                    this.addToHistory(sessionKey, 'user', text);
                    this.addToHistory(sessionKey, 'model', toolResult.summaryText || 'Pesanan QRIS berhasil dibuat.');
                    return;
                }

                const followUp = await sendWithTimeout([
                    {
                        functionResponse: {
                            name: call.name,
                            response: toolResult
                        }
                    }
                ]);

                const followUpReply = cleanHumanText(followUp.response.text());
                await this.simulateTyping(socket, senderJid, followUpReply.length);
                await this.sendMessage(merchantId, socket, senderJid, { text: followUpReply });
                logActivity('AI_REPLY_SENT', { type: 'tool_followup', reply: followUpReply });

                this.addToHistory(sessionKey, 'user', text);
                this.addToHistory(sessionKey, 'model', followUpReply);
                return;
            }
        }

        const replyText = cleanHumanText(response.text());
        if (replyText) {
            await this.sendMessage(merchantId, socket, senderJid, { text: replyText });
            logActivity('AI_REPLY_SENT', { type: 'direct_reply', reply: replyText });
            this.addToHistory(sessionKey, 'user', text);
            this.addToHistory(sessionKey, 'model', replyText);

            // Jika balasan AI meminta nama pemesan ("atas nama siapa"), simpan state AWAITING_CUSTOMER_NAME
            const targetCode = this.contextProducts.get(sessionKey);
            if (targetCode && /atas\s*nama/i.test(replyText)) {
                await sessionRepo.setChatState(merchantId, customerPhone, 'AWAITING_CUSTOMER_NAME', {
                    productCode: targetCode,
                    qty: 1
                });
            }
        }
    }

    async executeTool({ name, args, merchantId, socket, senderJid, customerPhone, sessionKey, session, products }) {
        const sKey = sessionKey || `${merchantId}:${customerPhone}`;

        if (name === 'kirim_katalog_lengkap' || name === 'cek_katalog') {
            const storeName = session?.bot_name || 'Toko Kami';
            const catalogMsg = catalogService.formatCatalogMessage(products, storeName);
            await this.sendMessage(merchantId, socket, senderJid, { text: catalogMsg });
            return {
                handledDirectly: true,
                summaryText: catalogMsg
            };
        }

        if (name === 'buat_pesanan_qris') {
            const { kode_produk, jumlah = 1, nama_pemesan, instruksi_atau_alamat, nama_penerima, alamat_pengiriman, catatan } = args;
            const targetProduct = matchProductFuzzy(kode_produk, products) ||
                                  products.find(p => p.code.toLowerCase() === kode_produk.toLowerCase());

            if (!targetProduct) {
                const notFoundMsg = `Maaf kak, produk "${kode_produk}" tidak ditemukan di katalog toko 🙏\nKetik katalog untuk melihat daftar produk yang tersedia ya kak.`;
                await this.sendMessage(merchantId, socket, senderJid, { text: notFoundMsg });
                return { handledDirectly: true, summaryText: notFoundMsg };
            }

            // Simpan produk terakhir ke konteks memori
            this.contextProducts.set(sKey, targetProduct.code);

            if (targetProduct.stock < jumlah) {
                const outOfStockMsg = `Yah kak, mohon maaf stok untuk ${targetProduct.name} saat ini tersisa ${targetProduct.stock} unit 🙏`;
                await this.sendMessage(merchantId, socket, senderJid, { text: outOfStockMsg });
                return { handledDirectly: true, summaryText: outOfStockMsg };
            }

            const customerName = (nama_pemesan || nama_penerima || '').trim() || 'Pelanggan';
            const rawNotes = (instruksi_atau_alamat || alamat_pengiriman || catatan || '').trim() || null;
            const isPhysical = targetProduct.type === 'physical';
            const shippingAddress = isPhysical ? rawNotes : null;
            const orderNotes = !isPhysical ? rawNotes : null;

            const orderResult = await orderService.createCheckoutOrder(merchantId, customerPhone, targetProduct, jumlah, shippingAddress, customerName, orderNotes);
            if (!orderResult.success) {
                const failMsg = orderResult.message || 'Maaf kak, pesanan belum dapat diproses.';
                await this.sendMessage(merchantId, socket, senderJid, { text: failMsg });
                return { handledDirectly: true, summaryText: failMsg };
            }

            // Jika produk berupa layanan/jasa (butuh catatan spesifikasi) atau fisik butuh alamat
            if (orderResult.requireAddress || (orderResult.message && !orderResult.qrBuffer)) {
                const msgToSend = orderResult.message;
                await this.sendMessage(merchantId, socket, senderJid, { text: msgToSend });
                return { handledDirectly: true, summaryText: msgToSend };
            }

            // Jika QRIS berhasil dibuat
            if (orderResult.qrBuffer) {
                await this.sendMessage(merchantId, socket, senderJid, {
                    image: orderResult.qrBuffer,
                    caption: orderResult.summaryText
                });
                return { handledDirectly: true, summaryText: orderResult.summaryText };
            }

            if (orderResult.summaryText) {
                await this.sendMessage(merchantId, socket, senderJid, { text: orderResult.summaryText });
                return { handledDirectly: true, summaryText: orderResult.summaryText };
            }

            return { handledDirectly: true, summaryText: 'Pesanan berhasil dibuat.' };
        }

        if (name === 'revisi_data_pesanan') {
            const { nama_pemesan_baru, catatan_atau_alamat_baru } = args;
            const pendingOrder = await orderService.getLatestPendingOrder(merchantId, customerPhone);
            if (!pendingOrder) {
                const noOrderMsg = 'Tidak ditemukan pesanan aktif yang menunggu pembayaran untuk direvisi kak. Mau kami bantu buatkan pesanan baru? 😊';
                await this.sendMessage(merchantId, socket, senderJid, { text: noOrderMsg });
                return { handledDirectly: true, summaryText: noOrderMsg };
            }

            const updateRes = await orderService.updatePendingOrder(merchantId, pendingOrder.invoice_code, {
                customerName: nama_pemesan_baru,
                orderNotes: catatan_atau_alamat_baru
            });

            if (updateRes.qrBuffer) {
                await this.sendMessage(merchantId, socket, senderJid, {
                    image: updateRes.qrBuffer,
                    caption: updateRes.summaryText
                });
            } else if (updateRes.summaryText) {
                await this.sendMessage(merchantId, socket, senderJid, { text: updateRes.summaryText });
            }

            return { handledDirectly: true, summaryText: updateRes.summaryText };
        }

        if (name === 'cek_status_pesanan') {
            const { invoice_code } = args;
            if (invoice_code) {
                const order = await orderRepo.getOrderByInvoice(invoice_code);
                if (!order || order.merchant_id !== merchantId) {
                    const notFound = `Pesanan dengan invoice ${invoice_code} tidak ditemukan ya kak.\nKetik katalog untuk melihat produk toko.`;
                    await this.sendMessage(merchantId, socket, senderJid, { text: notFound });
                    return { handledDirectly: true, summaryText: notFound };
                }

                const formattedTotal = formatRupiah(order.total_amount);
                const statusBadge = order.status === 'PAID' ? 'Lunas (Sedang Diproses)' :
                                   order.status === 'COMPLETED' ? 'Selesai' :
                                   order.status === 'UNPAID' ? 'Menunggu Pembayaran' : order.status;
                const statusMsg = `Status Pesanan: ${order.invoice_code}\n\n` +
                                  `• Status: ${statusBadge}\n` +
                                  `• Total: ${formattedTotal}\n` +
                                  `• Waktu: ${new Date(order.created_at).toLocaleString('id-ID')}\n`;
                await this.sendMessage(merchantId, socket, senderJid, { text: statusMsg });
                return { handledDirectly: true, summaryText: statusMsg };
            }

            const orders = await orderRepo.getOrdersByCustomer(merchantId, customerPhone);
            if (!orders || orders.length === 0) {
                const noOrder = `Kakak belum memiliki riwayat pesanan di toko kami ya. Mau order apa nih kak? 😊`;
                await this.sendMessage(merchantId, socket, senderJid, { text: noOrder });
                return { handledDirectly: true, summaryText: noOrder };
            }
            let historyMsg = `Riwayat Pesanan Kakak:\n\n`;
            for (const o of orders.slice(0, 3)) {
                historyMsg += `• ${o.invoice_code} - ${formatRupiah(o.total_amount)} (${o.status})\n`;
            }
            await this.sendMessage(merchantId, socket, senderJid, { text: historyMsg });
            return { handledDirectly: true, summaryText: historyMsg };
        }

        if (name === 'hubungi_admin') {
            const targetAdmin = await adminRepo.findAdminForTopic(merchantId, args.alasan);
            const targetPhone = targetAdmin?.phone || await orderService.getOwnerDestinationNumber(merchantId);
            const targetName = targetAdmin?.name || 'Admin Toko';
            const targetRole = targetAdmin?.role || 'general';
            const targetRoleLabel = targetAdmin?.role_label || 'Admin';

            if (targetPhone) {
                const liveChatService = require('./liveChatService');
                await liveChatService.startSession(merchantId, socket, {
                    customerPhone,
                    customerName: 'Pelanggan',
                    customerJid: senderJid,
                    adminPhone: targetPhone,
                    adminName: targetName,
                    adminRole: targetRole,
                    adminRoleLabel: targetRoleLabel,
                    reason: args.alasan
                });
                return {
                    handledDirectly: true,
                    summaryText: `Sesi live chat langsung dengan ${targetName} telah dibuka melalui bot.`
                };
            }

            const fallbackMsg = `Maaf kak, saat ini tim admin sedang tidak berada di tempat. Silakan tinggalkan pesan atau coba beberapa saat lagi ya kak 🙏`;
            await this.sendMessage(merchantId, socket, senderJid, { text: fallbackMsg });
            return { handledDirectly: true, summaryText: fallbackMsg };
        }

        return { status: 'UNKNOWN_TOOL', handledDirectly: true };
    }

    /**
     * Smart Fallback Engine: NLP & Pattern CS Humanized Tanpa External API
     */
    async processWithSmartFallback(params) {
        const {
            merchantId,
            socket,
            senderJid,
            customerPhone,
            sessionKey,
            text,
            session,
            products
        } = params;

        const cleanText = text.trim();
        const lower = cleanText.toLowerCase();

        // 1. Deteksi Tombol Batal / Reset
        if (['batal', 'cancel', 'reset', 'kembali', 'gak jadi', 'ga jadi'].includes(lower)) {
            await sessionRepo.clearChatState(merchantId, customerPhone);
            this.contextProducts.delete(sessionKey);
            await this.simulateTyping(socket, senderJid, 30);
            return await this.sendMessage(merchantId, socket, senderJid, {
                text: 'Siap kak, proses sebelumnya sudah dibatalkan ya. Ada produk lain yang ingin dicari atau ditanyakan? 😊'
            });
        }

        // Deteksi apakah input berupa pertanyaan atau sapaan
        const isQuestion = lower.includes('?') || 
                           /\b(apa|apakah|kenapa|knp|kok|gimana|bagaimana|berapa|brp|emang|emangnya|masa|bisa ga|bisa gak|beneran|maksudnya|siapa)\b/i.test(lower);

        const isGreeting = /^(halo|hai|hey|hei|p|ping|assalamualaikum|samlikum|selamat\s+(pagi|siang|sore|malam)|permisi|tes|test|min|kak)(\s+(min|kak|admin|toko))?$/i.test(cleanText);

        // Deteksi kebingungan / komplain terkait QRIS atau tagihan tiba-tiba ("kok tiba-tiba qris?", "emang sebelumnya saya pesan ya?")
        const isConfusedAboutInvoice = /\b(kok|kenapa|emang|emangnya|tiba-tiba|tiba tiba|ga pesan|gak pesan|belum pesan|ga order|gak order)\b/i.test(lower) &&
                                       /\b(qris|tagihan|invoice|pesan|order|beli|bayar|muncul)\b/i.test(lower);

        if (isConfusedAboutInvoice) {
            await sessionRepo.clearChatState(merchantId, customerPhone);
            this.contextProducts.delete(sessionKey);
            await this.simulateTyping(socket, senderJid, 40);
            return await this.sendMessage(merchantId, socket, senderJid, {
                text: `Eh, maaf banget ya kak kalau sempat bikin kaget atau bingung! 🙏\n\n` +
                      `Tadi sistem kami otomatis menyiapkan instruksi pembayaran karena terdeteksi pertanyaan seputar produk & metode bayar.\n\n` +
                      `Tenang saja kak, kakak sama sekali tidak dikenakan biaya atau tagihan apapun. Jika tidak dibayar, QRIS tersebut akan otomatis batal dengan sendirinya kok 🥰\n\n` +
                      `Ada yang ingin kakak tanyakan dulu seputar produk toko kami? Kakak bisa tanya apa saja dengan santai ya!`
            });
        }

        // 1.5 Deteksi respon nama pemesan ("atas nama Budi", "nama saya Daffa", "an Daffa") jika ada produk di konteks
        const nameOnlyMatch = cleanText.match(/^(?:atas\s*nama|a\.?n\.?|nama\s*(?:saya)?)\s+([a-zA-Z\s]{2,30})$/i);
        if (nameOnlyMatch && this.contextProducts.has(sessionKey)) {
            const customerName = nameOnlyMatch[1].trim();
            const targetCode = this.contextProducts.get(sessionKey);
            const targetProduct = products.find(p => p.code.toLowerCase() === targetCode.toLowerCase());

            if (targetProduct) {
                await this.simulateTyping(socket, senderJid, 40);
                const orderResult = await orderService.initiateOrder(merchantId, customerPhone, targetProduct.code, 1, null, customerName);
                if (orderResult.success) {
                    if (orderResult.requireAddress || (orderResult.message && !orderResult.qrBuffer)) {
                        return await this.sendMessage(merchantId, socket, senderJid, { text: orderResult.message });
                    } else if (orderResult.qrBuffer) {
                        return await this.sendMessage(merchantId, socket, senderJid, {
                            image: orderResult.qrBuffer,
                            caption: orderResult.summaryText
                        });
                    } else if (orderResult.summaryText) {
                        return await this.sendMessage(merchantId, socket, senderJid, { text: orderResult.summaryText });
                    }
                    return;
                } else {
                    return await this.sendMessage(merchantId, socket, senderJid, { text: orderResult.message });
                }
            }
        }

        // 2. Deteksi Pertanyaan Metode Pembayaran (BCA, Mandiri, BRI, DANA, GoPay, QRIS, dsb)
        const paymentWords = ['bca', 'mandiri', 'bri', 'bni', 'bsi', 'cimb', 'dana', 'gopay', 'ovo', 'shopeepay', 'spay', 'qris', 'rekening', 'no rek', 'transfer', 'tf', 'mbanking', 'm-banking'];
        const isAskingPayment = /\b(metode\s*pembayaran|cara\s*bayar|sistem\s*pembayaran|bisa\s*bayar\s*(lewat|pake|pakai|via)|bayar\s*(lewat|via|pake|pakai)\s*apa)\b/i.test(lower) ||
                                (paymentWords.some(w => lower.includes(w)) && 
                                (['bayar', 'pembayaran', 'via', 'pake', 'pakai', 'bisa', 'terima', 'metode', 'ada'].some(t => lower.includes(t)) || lower.includes('qris')));

        if (isAskingPayment) {
            await this.simulateTyping(socket, senderJid, 50);
            const payInfo = `Halo kak! Untuk pembayaran di toko kami menggunakan QRIS Resmi (KitaPay) yaa kak ✨\n\n` +
                            `Bisa dibayar melalui:\n` +
                            `• Semua Bank: BCA, Mandiri, BRI, BNI, BSI, CIMB, Permata, dll.\n` +
                            `• Semua E-Wallet: GoPay, OVO, DANA, ShopeePay, LinkAja.\n\n` +
                            `Kelebihan QRIS Kami: langsung terverifikasi seketika secara otomatis tanpa perlu kirim struk/bukti transfer! 🥰\n\n` +
                            `Mau langsung dibantu order produk apa nih kak?`;
            return await this.sendMessage(merchantId, socket, senderJid, { text: payInfo });
        }

        // 3. Deteksi Pertanyaan Keamanan / Trust / Rekber
        if (['aman ga', 'aman gak', 'terpercaya', 'penipuan', 'bisa rekber', 'asli ga', 'legal ga'].some(p => lower.includes(p))) {
            await this.simulateTyping(socket, senderJid, 50);
            const trustInfo = `Pasti 100% aman dan terpercaya kak! 🛡️\n\n` +
                              `Toko kami menggunakan gerbang pembayaran resmi KitaPay yang berlisensi QRIS Nasional (ASPI & Bank Indonesia).\n` +
                              `Setiap pembayaran tercatat resmi dan otomatis terproses real-time.\n\n` +
                              `Kakak tertarik order produk apa nih? Boleh info ke kami ya kak 😊`;
            return await this.sendMessage(merchantId, socket, senderJid, { text: trustInfo });
        }

        // 4. Deteksi Pertanyaan Cara Order
        if (['cara beli', 'cara pesan', 'cara order', 'gimana pesannya', 'gimana belinya'].some(p => lower.includes(p))) {
            await this.simulateTyping(socket, senderJid, 45);
            const guideInfo = `Cara order gampang banget kak! 🥰\n\n` +
                              `1. Ketik "katalog" untuk melihat daftar produk & harga.\n` +
                              `2. Cukup balas chat ini, contoh: "Beli Netflix 1"\n` +
                              `3. Scan QRIS yang dikirimkan bot menggunakan m-banking atau e-wallet apa saja.\n` +
                              `4. Selesai! Pesanan kakak otomatis langsung aktif ✨\n\n` +
                              `Ada yang mau dicari saat ini kak?`;
            return await this.sendMessage(merchantId, socket, senderJid, { text: guideInfo });
        }

        // 5. Deteksi Niat Pembelian Natural & Konfirmasi ("boleh deh", "mau dong", "beli netflix 1", "pesan spotify 2", "mau beli 1 dong min", "order 1")
        // Catatan: JANGAN cocokkan jika kalimat berupa pertanyaan!
        const hasConfirmWord = !isQuestion && /\b(boleh deh|boleh min|mau dong|mau min|mau pesan|mau beli|oke siap|oke deh|siap min|gas min|gass|deal deh|lanjutkan pesanan|order sekarang|checkout sekarang)\b/i.test(lower);
        const hasBuyWord = hasConfirmWord || (!isQuestion && /\b(beli|order|pesan|ambil|checkout)\b/i.test(lower));
        if (hasBuyWord) {
            // Ambil jumlah/qty
            const qtyMatch = lower.match(/\b(\d+)\s*(?:pcs|buah|biji|unit|bulan|bln|akun)?\b/);
            const qty = qtyMatch ? parseInt(qtyMatch[1], 10) : 1;

            // Cari produk dalam pesan ini
            let target = matchProductFuzzy(lower, products);

            // Jika produk tidak disebutkan di pesan ini, gunakan produk dari riwayat obrolan sebelumnya!
            if (!target && this.contextProducts.has(sessionKey)) {
                const lastCode = this.contextProducts.get(sessionKey);
                target = products.find(p => p.code.toLowerCase() === lastCode.toLowerCase());
            }

            if (target) {
                // Ekstrak nama dan rincian (jika ada) menggunakan parser pintar
                const parsed = extractCustomerNameAndDetails(cleanText, target.type);
                const hasExplicitName = /(?:atas\s*nama|a\.?n\.?|nama\s*(?:saya)?)/i.test(cleanText);
                let detectedName = hasExplicitName ? parsed.name : null;

                // Jika nama dan catatan/instruksi sudah ada sekaligus di pesan awal
                if (detectedName && parsed.details && parsed.details.length >= 2) {
                    await this.simulateTyping(socket, senderJid, 40);
                    const isPhysical = target.type === 'physical';
                    const shippingAddress = isPhysical ? parsed.details : null;
                    const orderNotes = !isPhysical ? parsed.details : null;

                    const orderResult = await orderService.createCheckoutOrder(merchantId, customerPhone, target, qty, shippingAddress, detectedName, orderNotes);
                    if (orderResult.success) {
                        if (orderResult.qrBuffer) {
                            return await this.sendMessage(merchantId, socket, senderJid, {
                                image: orderResult.qrBuffer,
                                caption: orderResult.summaryText
                            });
                        } else if (orderResult.summaryText) {
                            return await this.sendMessage(merchantId, socket, senderJid, { text: orderResult.summaryText });
                        }
                    }
                }

                // Tanyakan data pemesan & instruksi/alamat/catatan sesuai jenis produk
                await sessionRepo.setChatState(merchantId, customerPhone, 'AWAITING_CUSTOMER_NAME', {
                    productCode: target.code,
                    qty,
                    customerName: detectedName || null
                });
                await this.simulateTyping(socket, senderJid, 40);

                let promptMsg;
                if (target.type === 'physical') {
                    promptMsg = `Siap Kak! Untuk pesanan ${target.name}, boleh tahu pesanannya atas nama siapa dan boleh kirimkan alamat lengkap pengirimannya ya Kak (Jalan, RT/RW, Kecamatan, Kota, Kode Pos) 📦😊`;
                } else if (target.type === 'service') {
                    promptMsg = `Siap Kak! Untuk pesanan ${target.name}, boleh tahu pesanannya atas nama siapa dan boleh jelaskan kebutuhan atau konsep jasa yang diinginkan ya Kak 🛠️😊`;
                } else {
                    promptMsg = `Siap Kak! Untuk pesanan ${target.name}, boleh tahu pesanannya atas nama siapa dan boleh infokan email akun atau catatan khusus untuk pengirimannya ya Kak? 😊`;
                }
                return await this.sendMessage(merchantId, socket, senderJid, { text: promptMsg });
            } else if (hasConfirmWord) {
                await this.simulateTyping(socket, senderJid, 30);
                const storeItems = products.map(p => p.name).slice(0, 3).join(', ');
                return await this.sendMessage(merchantId, socket, senderJid, {
                    text: `Siap kak! Mau pesan produk apa nih kak? (${storeItems || 'bisa ketik katalog untuk melihat daftar lengkap ya'}). 😊`
                });
            }
        }

        // 6. Deteksi Tanya Produk / Ketersediaan Stok ("ready canva pro?", "spotify ada?", "harga kaos berapa?")
        const matchedProduct = matchProductFuzzy(lower, products);
        if (matchedProduct) {
            this.contextProducts.set(sessionKey, matchedProduct.code);
            await this.simulateTyping(socket, senderJid, 45);

            const isStockReady = matchedProduct.stock > 0;
            const stockBadge = isStockReady ? `Ready Stock (${matchedProduct.stock} unit)` : `Stok Habis`;
            const formattedPrice = formatRupiah(matchedProduct.price);

            let prodMsg = `Halo kak! Untuk ${matchedProduct.name} saat ini ${stockBadge} yaa 🥰\n\n` +
                          `Harga: ${formattedPrice} / item\n`;

            if (matchedProduct.description) {
                prodMsg += `Deskripsi: ${matchedProduct.description}\n`;
            }

            if (isStockReady) {
                prodMsg += `\nKakak mau pesan berapa unit nih? Cukup balas santai, misal: "Beli 1" ya kak! ✨`;
            } else {
                prodMsg += `\nMohon maaf stok sedang habis, silakan ketik katalog untuk melihat pilihan lainnya ya kak.`;
            }

            return await this.sendMessage(merchantId, socket, senderJid, { text: prodMsg });
        }

        // 7. Deteksi Katalog / Menu / Pricelist / Opsi Angka 1
        const isCatalogRequest = ['1', 'katalog', '!katalog', '!menu', 'menu', 'produk', 'daftar harga', 'pricelist', 'jual apa', 'list', 'daftar'].includes(lower) ||
                                 /\b(katalog|menu|pricelist|daftar\s*(harga|produk|barang)?|list\s*(produk|harga|barang)?|ada\s*apa\s*aja|jual\s*(apa|produk)\s*aja|produk\s*(ada|apa|ready)\s*aja|mau\s*tau\s*produk|produknya\s*apa\s*aja)\b/i.test(lower);

        if (isCatalogRequest) {
            await this.simulateTyping(socket, senderJid, 45);
            const storeName = session?.bot_name || 'Toko Kami';
            const catalogText = catalogService.formatCatalogMessage(products, storeName);
            const intro = `Halo kak! Ini daftar produk yang ready di toko kami saat ini yaa ✨\n\n` +
                          `${catalogText}\n\n` +
                          `Mau beli? Cukup balas santai, misal: "Beli 1" atau sebutkan nama produknya ya kak!`;
            return await this.sendMessage(merchantId, socket, senderJid, { text: intro });
        }

        // 8. Deteksi Status Pesanan / Resi / Opsi Angka 2
        if (['2', 'status', '!status', 'cek pesanan', 'invoice', 'resi', 'orderan saya'].some(k => lower.startsWith(k) || lower === k)) {
            await this.simulateTyping(socket, senderJid, 40);
            const orders = await orderRepo.getOrdersByCustomer(merchantId, customerPhone);
            if (!orders || orders.length === 0) {
                await sessionRepo.setChatState(merchantId, customerPhone, 'AWAITING_INVOICE_NUMBER');
                return await this.sendMessage(merchantId, socket, senderJid, {
                    text: 'Belum ada riwayat pesanan dengan nomor WhatsApp ini nih kak.\n\nJika kakak punya nomor invoice, silakan ketik nomor invoice-nya ya (contoh: INV-12345678).\nAtau ketik katalog untuk melihat produk yang tersedia! 😊'
                });
            }

            const latest = orders[0];
            const statusMsg = `Detail Pesanan Terakhir Kakak:\n` +
                              `• Invoice: ${latest.invoice_code}\n` +
                              `• Status: ${latest.status === 'PAID' ? 'Lunas (Diproses)' : latest.status}\n` +
                              `• Total: ${formatRupiah(latest.total_amount)}\n` +
                              `• Metode: ${latest.payment_method}\n\n` +
                              `Jika butuh bantuan lebih lanjut terkait pesanan ini, silakan balas chat ini ya kak! 🙏`;
            return await this.sendMessage(merchantId, socket, senderJid, { text: statusMsg });
        }

        // 9. Deteksi Bantuan / Admin / Owner / Opsi Angka 3
        if (['3', 'admin', '!admin', 'owner', 'bantuan', 'cs', 'komplain', 'manusia', 'bicara sama orang'].some(k => lower.includes(k))) {
            await this.simulateTyping(socket, senderJid, 40);
            const activeAdmins = await adminRepo.getActiveAdmins(merchantId);
            if (activeAdmins.length > 1) {
                let msg = `Halo kak! Untuk terhubung langsung dengan tim kami, silakan pilih bagian yang ingin dihubungi ya:\n\n`;
                const adminIds = [];
                activeAdmins.forEach((adm, idx) => {
                    adminIds.push(adm.id);
                    const waLink = `https://wa.me/${adm.phone}?text=Halo%20kak%20${encodeURIComponent(adm.name)},%20saya%20butuh%20bantuan`;
                    msg += `${idx + 1}. ${adm.name} (${adm.role_label})\n`;
                    if (adm.description) msg += `   ${adm.description}\n`;
                    msg += `   👉 Chat: ${waLink}\n\n`;
                });
                msg += `Kakak bisa klik link di atas atau balas dengan nomor pilihan (misal: 1 atau 2), nanti bot kami bantu hubungkan langsung ya! 😊`;

                await sessionRepo.setChatState(merchantId, customerPhone, 'AWAITING_ADMIN_SELECTION', {
                    adminIds
                });
                return await this.sendMessage(merchantId, socket, senderJid, { text: msg });
            }

            const targetAdmin = activeAdmins[0];
            const targetPhone = targetAdmin?.phone || await orderService.getOwnerDestinationNumber(merchantId);
            const targetName = targetAdmin?.name || 'Admin Toko';
            const targetRole = targetAdmin?.role || 'general';
            const targetRoleLabel = targetAdmin?.role_label || 'Admin';

            if (targetPhone) {
                const liveChatService = require('./liveChatService');
                return await liveChatService.startSession(merchantId, socket, {
                    customerPhone,
                    customerName: 'Pelanggan',
                    customerJid: senderJid,
                    adminPhone: targetPhone,
                    adminName: targetName,
                    adminRole: targetRole,
                    adminRoleLabel: targetRoleLabel,
                    reason: `Pelanggan meminta bantuan admin: "${cleanText}"`
                });
            }

            const fallbackText = `Baik kak, tim admin sudah kami kabari ya. Mohon ditunggu sebentar ya kak 🙏✨`;
            return await this.sendMessage(merchantId, socket, senderJid, { text: fallbackText });
        }

        // 10. Deteksi Sapaan Hangat (Greeting)
        if (isGreeting || ['halo', 'hai', 'pagi', 'siang', 'sore', 'malam', 'assalamualaikum', 'permisi', 'hi', 'tes', 'hello', 'hey'].some(g => lower.startsWith(g))) {
            await this.simulateTyping(socket, senderJid, 40);
            const botName = session?.bot_name || 'Toko Kami';
            const greeting = `Halo kak! Selamat datang di ${botName} 🥰\n\n` +
                             `Ada yang bisa kami bantu hari ini kak?\n` +
                             `• Ketik katalog untuk melihat daftar produk & harga\n` +
                             `• Atau langsung sebutkan barang yang dicari, misal: "Ready Canva Pro min?"`;
            return await this.sendMessage(merchantId, socket, senderJid, { text: greeting });
        }

        // 11. Contextual In-Progress Order Fallback
        const contextCode = this.contextProducts.get(sessionKey);
        const contextProd = contextCode ? products.find(p => p.code.toLowerCase() === contextCode.toLowerCase()) : null;
        if (contextProd) {
            await this.simulateTyping(socket, senderJid, 35);
            const promptMsg = `Siap kak! Mau dibantu langsung terbitkan tagihan QRIS untuk ${contextProd.name} (${formatRupiah(contextProd.price)})? 😊\n\n` +
                              `Silakan balas: "Atas nama [Nama Anda]" ya kak!`;
            return await this.sendMessage(merchantId, socket, senderJid, { text: promptMsg });
        }

        // 12. Default Friendly CS Fallback
        await this.simulateTyping(socket, senderJid, 40);
        const defaultMsg = `Halo kak! Terima kasih sudah menghubungi kami 😊\n\n` +
                           `Biar lebih cepat kami bantu, kakak bisa:\n` +
                           `👉 Ketik "katalog" untuk melihat daftar produk & harga\n` +
                           `👉 Sebutkan produk yang mau diorder (contoh: "Min beli netflix 1")\n` +
                           `👉 Ketik "admin" jika ingin bertanya langsung dengan pengelola toko ya kak 🙏`;
        return await this.sendMessage(merchantId, socket, senderJid, { text: defaultMsg });
    }
}

module.exports = new AIAgentService();
