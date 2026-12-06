const sharp = require('sharp');
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const config = require('../../config');
const sessionManager = require('../core/sessionManager');
const productRepo = require('../database/repositories/productRepo');
const orderRepo = require('../database/repositories/orderRepo');
const adminRepo = require('../database/repositories/adminRepo');
const sessionRepo = require('../database/repositories/sessionRepo');
const groupService = require('./groupService');
const { supabase, isConfigured } = require('../database/supabase');
const { loadJson, saveJson } = require('../database/localStore');

const PRESETS_FILE = 'bot_promo_presets.json';

function downloadImageBuffer(uri) {
    return new Promise((resolve, reject) => {
        if (!uri) return reject(new Error('URL gambar kosong.'));
        const parsed = new URL(uri);
        const client = parsed.protocol === 'https:' ? https : http;
        const options = {
            family: 4,
            servername: parsed.hostname,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) KitaPayBot/1.0'
            },
            timeout: 25000
        };

        const req = client.get(uri, options, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = new URL(res.headers.location, uri).toString();
                return downloadImageBuffer(nextUrl).then(resolve).catch(reject);
            }
            if (res.statusCode !== 200) {
                return reject(new Error(`HTTP ${res.statusCode} saat mengunduh poster`));
            }
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
        });

        req.on('timeout', () => {
            req.destroy(new Error('Koneksi timeout saat mengunduh gambar poster.'));
        });
        req.on('error', reject);
    });
}

function escapeXml(unsafe) {
    if (!unsafe) return '';
    return unsafe.toString()
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function formatRupiah(num) {
    return new Intl.NumberFormat('id-ID', {
        style: 'currency',
        currency: 'IDR',
        maximumFractionDigits: 0
    }).format(num || 0);
}

class PromotionService {
    constructor() {
        this.localHistory = new Map(); // merchantId -> array of history records
        this.localPresets = new Map(Object.entries(loadJson(PRESETS_FILE, {}))); // merchantId -> array of presets
    }

    // > Simpan Daftar Preset Promosi ke File JSON Lokal Persisten
    _persistLocalPresets() {
        const obj = {};
        for (const [mId, list] of this.localPresets.entries()) {
            obj[mId] = list;
        }
        saveJson(PRESETS_FILE, obj);
    }

    // > Ambil Semua Preset Promosi Merchant (Supabase + Fallback Lokal)
    async getPresets(merchantId) {
        if (!merchantId) return [];
        if (isConfigured()) {
            try {
                const key = `promo_presets:${merchantId}`;
                const { data } = await supabase
                    .from('bot_chat_states')
                    .select('temp_data')
                    .eq('session_key', key)
                    .single();

                if (data && data.temp_data && Array.isArray(data.temp_data.presets)) {
                    this.localPresets.set(merchantId, data.temp_data.presets);
                    this._persistLocalPresets();
                    return data.temp_data.presets;
                }
            } catch (e) {}
        }
        return this.localPresets.get(merchantId) || [];
    }

    // > Simpan atau Perbarui Preset Promosi Merchant
    async savePreset(merchantId, input = {}) {
        const presets = [...(await this.getPresets(merchantId))];
        const now = new Date().toISOString();
        const existingIdx = input.id ? presets.findIndex((p) => p.id === input.id) : -1;

        const cleanName = String(input.name || '').trim() || `Preset ${presets.length + 1}`;
        const nextRecord = {
            id: existingIdx >= 0 ? presets[existingIdx].id : `preset_${Date.now()}`,
            merchantId,
            name: cleanName,
            posterUrl: String(input.posterUrl || ''),
            caption: String(input.caption || ''),
            productCode: String(input.productCode || ''),
            targetStatus: input.targetStatus !== false,
            targetGroups: Boolean(input.targetGroups),
            targetGroupJids: Array.isArray(input.targetGroupJids) ? input.targetGroupJids : [],
            createdAt: existingIdx >= 0 ? presets[existingIdx].createdAt : now,
            updatedAt: now
        };

        if (existingIdx >= 0) {
            presets[existingIdx] = nextRecord;
        } else {
            presets.unshift(nextRecord);
        }
        const trimmed = presets.slice(0, 30);

        this.localPresets.set(merchantId, trimmed);
        this._persistLocalPresets();

        if (isConfigured()) {
            try {
                await supabase
                    .from('bot_chat_states')
                    .upsert({
                        session_key: `promo_presets:${merchantId}`,
                        current_step: 'PROMO_PRESETS',
                        temp_data: { presets: trimmed },
                        updated_at: now
                    }, { onConflict: 'session_key' });
            } catch (e) {
                console.warn('[PromotionService] Gagal simpan preset promo ke DB:', e.message);
            }
        }

        return { preset: nextRecord, presets: trimmed };
    }

    // > Hapus Preset Promosi Merchant
    async deletePreset(merchantId, presetId) {
        const presets = (await this.getPresets(merchantId)).filter((p) => p.id !== presetId);
        this.localPresets.set(merchantId, presets);
        this._persistLocalPresets();

        if (isConfigured()) {
            try {
                await supabase
                    .from('bot_chat_states')
                    .upsert({
                        session_key: `promo_presets:${merchantId}`,
                        current_step: 'PROMO_PRESETS',
                        temp_data: { presets },
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'session_key' });
            } catch (e) {
                console.warn('[PromotionService] Gagal hapus preset promo di DB:', e.message);
            }
        }

        return presets;
    }

    /**
     * Membuat SVG flyer / poster promosi modern fintech
     */
    createBannerSvg(product, options = {}) {
        const merchantName = options.merchantName || 'KitaPay Merchant Store';
        const promoType = options.promoType || 'promo'; // 'promo', 'flash_sale', 'restock', 'new'
        const customBadge = options.customBadge || '';
        
        let badgeText = '🔥 PROMO SPESIAL';
        let badgeBg = '#059669'; // Emerald
        let badgeColor = '#ffffff';

        if (promoType === 'flash_sale') {
            badgeText = '⚡ FLASH SALE';
            badgeBg = '#d97706'; // Amber
        } else if (promoType === 'restock') {
            badgeText = '✨ RESTOCK PRODUK';
            badgeBg = '#0284c7'; // Sky/Cyan
        } else if (promoType === 'new') {
            badgeText = '📢 PRODUK BARU';
            badgeBg = '#7c3aed'; // Purple
        }

        if (customBadge) {
            badgeText = customBadge.toUpperCase();
        }

        const productName = (product.name || 'Produk Unggulan').toUpperCase();
        const formattedPrice = formatRupiah(product.price);
        const productType = (product.type || 'digital').toUpperCase();
        const stockText = (product.stock !== undefined && product.stock !== null) 
            ? `Stok: ${product.stock} Tersedia` 
            : 'Stok Siap Kirim';

        return `
        <svg width="800" height="800" viewBox="0 0 800 800" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stop-color="#090E1A" />
              <stop offset="50%" stop-color="#111827" />
              <stop offset="100%" stop-color="#172554" />
            </linearGradient>
            <linearGradient id="cardGrad" x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stop-color="#1e293b" stop-opacity="0.95" />
              <stop offset="100%" stop-color="#0f172a" stop-opacity="0.98" />
            </linearGradient>
            <linearGradient id="btnGrad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stop-color="#00DDFD" />
              <stop offset="100%" stop-color="#0284c7" />
            </linearGradient>
          </defs>

          <!-- Background with subtle lighting -->
          <rect width="800" height="800" fill="url(#bg)" />
          <circle cx="160" cy="160" r="180" fill="#00DDFD" fill-opacity="0.08" filter="blur(60px)" />
          <circle cx="650" cy="650" r="220" fill="#10B981" fill-opacity="0.06" filter="blur(70px)" />

          <!-- Main Container Card -->
          <rect x="50" y="50" width="700" height="700" rx="28" fill="url(#cardGrad)" stroke="#334155" stroke-width="2" />

          <!-- Top Header / Merchant Name -->
          <text x="90" y="115" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="700" font-size="22" fill="#94A3B8" letter-spacing="1">
            ${escapeXml(merchantName.toUpperCase())}
          </text>

          <!-- Badge Pill Top Right -->
          <rect x="520" y="86" width="190" height="40" rx="20" fill="${badgeBg}" />
          <text x="615" y="112" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="700" font-size="14" fill="${badgeColor}" text-anchor="middle" letter-spacing="1">
            ${escapeXml(badgeText)}
          </text>

          <line x1="90" y1="145" x2="710" y2="145" stroke="#334155" stroke-width="1.5" />

          <!-- Product Category & Tag Badges -->
          <rect x="90" y="180" width="115" height="32" rx="8" fill="#1E293B" stroke="#475569" stroke-width="1" />
          <text x="147" y="201" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="600" font-size="13" fill="#38BDF8" text-anchor="middle">
            🏷️ ${escapeXml(productType)}
          </text>

          <rect x="220" y="180" width="150" height="32" rx="8" fill="#1E293B" stroke="#475569" stroke-width="1" />
          <text x="295" y="201" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="600" font-size="13" fill="#10B981" text-anchor="middle">
            ⚡ ${escapeXml(stockText)}
          </text>

          <rect x="385" y="180" width="140" height="32" rx="8" fill="#1E293B" stroke="#475569" stroke-width="1" />
          <text x="455" y="201" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="600" font-size="13" fill="#F59E0B" text-anchor="middle">
            🛡️ Garansi Resmi
          </text>

          <!-- Product Name (Large & Bold) -->
          <text x="90" y="275" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="800" font-size="42" fill="#F8FAFC">
            ${escapeXml(productName.length > 25 ? productName.substring(0, 23) + '...' : productName)}
          </text>

          <!-- Short Description -->
          <text x="90" y="320" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="400" font-size="19" fill="#94A3B8">
            ${escapeXml(product.description ? (product.description.length > 55 ? product.description.substring(0, 52) + '...' : product.description) : 'Pesanan diproses instan dengan QRIS otomatis KitaPay.')}
          </text>

          <!-- Center Feature Box -->
          <rect x="90" y="360" width="620" height="155" rx="20" fill="#0B1329" stroke="#1E293B" stroke-width="1.5" />
          
          <!-- Label Harga -->
          <text x="125" y="412" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="600" font-size="16" fill="#94A3B8" letter-spacing="0.5">
            HARGA SPESIAL HARI INI
          </text>

          <!-- Harga Angka -->
          <text x="125" y="475" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="800" font-size="48" fill="#00DDFD">
            ${escapeXml(formattedPrice)}
          </text>

          <!-- Kode Produk Badge -->
          <rect x="510" y="432" width="170" height="44" rx="12" fill="#1E293B" stroke="#00DDFD" stroke-width="1.5" />
          <text x="595" y="460" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="700" font-size="15" fill="#F8FAFC" text-anchor="middle">
            KODE: ${escapeXml(product.code)}
          </text>

          <!-- Call to Action Button Pill -->
          <rect x="90" y="550" width="620" height="68" rx="34" fill="url(#btnGrad)" />
          <text x="400" y="593" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="700" font-size="22" fill="#091428" text-anchor="middle">
            🛒 Pesan Cepat via WhatsApp ➔
          </text>

          <!-- Footer Info -->
          <text x="400" y="665" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="500" font-size="15" fill="#64748B" text-anchor="middle">
            Ketik !beli ${escapeXml(product.code)} di chat • Pembayaran QRIS Otomatis Terverifikasi
          </text>
          <text x="400" y="695" font-family="'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-weight="600" font-size="13" fill="#00DDFD" text-anchor="middle" letter-spacing="1">
            POWERED BY KITAPAY
          </text>
        </svg>`;
    }

    /**
     * Menghasilkan Buffer Gambar Banner (JPEG)
     */
    async generateBannerBuffer(product, options = {}) {
        // Jika produk memiliki image_url dan opsi preferImageUrl aktif, fetch gambarnya
        if (options.useCustomImage && product.image_url) {
            try {
                return await downloadImageBuffer(product.image_url);
            } catch (e) {
                console.warn('[PromotionService] Gagal download custom image_url, fallback ke auto-generator:', e.message);
            }
        }

        const svg = this.createBannerSvg(product, options);
        return await sharp(Buffer.from(svg)).jpeg({ quality: 90 }).toBuffer();
    }

    /**
     * Membangun Teks Caption Promosi WhatsApp
     */
    buildCaption(product, options = {}) {
        const promoType = options.promoType || 'promo';
        const formattedPrice = formatRupiah(product.price);
        const stockText = (product.stock !== undefined && product.stock !== null) 
            ? `${product.stock} Unit` 
            : 'Tersedia';

        let header = `🔥 *PROMO SPESIAL: ${product.name.toUpperCase()}*`;
        if (promoType === 'flash_sale') {
            header = `⚡ *FLASH SALE TERBATAS: ${product.name.toUpperCase()}*`;
        } else if (promoType === 'restock') {
            header = `✨ *RESTOCK PRODUK: ${product.name.toUpperCase()}*`;
        } else if (promoType === 'new') {
            header = `📢 *PRODUK BARU TERSEDIA: ${product.name.toUpperCase()}*`;
        }

        const customMessage = options.customMessage ? `\n\n_${options.customMessage.trim()}_\n` : '';
        const botPhone = (options.botPhone || '').replace(/\D/g, '');
        const waLink = botPhone ? `https://wa.me/${botPhone}?text=!beli%20${product.code}` : '';

        return `${header}\n` +
               `━━━━━━━━━━━━━━━━━━━━\n` +
               `💵 *Harga Spesial* : *${formattedPrice}*\n` +
               `📦 *Stok*          : *${stockText}*\n` +
               `🏷️ *Kode Order*    : *!beli ${product.code}*\n` +
               `${customMessage}\n` +
               `👉 *Cara Pemesanan Cepat:*\n` +
               `• Balas pesan ini: ketik *!beli ${product.code}*\n` +
               (waLink ? `• Atau chat langsung bot kami:\n  ${waLink}\n\n` : '\n') +
               `_⚡ Pembayaran otomatis via QRIS (BCA, Mandiri, GoPay, Dana, OVO, dll). Powered by KitaPay._`;
    }

    /**
     * Mengumpulkan JID nomor penerima untuk status WhatsApp (Story)
     * Menggunakan konsep "Kontak Saya" (My Contacts):
     * 1. Seluruh kontak tersimpan + mapping @lid -> nomor telepon asli dari disk
     * 2. Nomor Owner & Admin Toko
     * 3. Nomor bot sendiri (agar status muncul di "Status Saya" pada HP bot)
     * 4. Pelanggan terdahulu yang pernah bertransaksi dari database pesanan
     */
    async getStatusRecipients(merchantId, socket) {
        const session = sessionManager.sessions.get(merchantId);
        if (session?.mergeKnownContacts) {
            await session.mergeKnownContacts().catch(() => {});
        }

        const recipientSet = new Set();
        const addPhone = (raw) => {
            if (!raw) return;
            let clean = String(raw).split('@')[0].split(':')[0].replace(/\D/g, '');
            if (clean.startsWith('0')) clean = '62' + clean.substring(1);
            if (clean.length >= 8 && clean.length <= 15 && !clean.startsWith('0')) {
                recipientSet.add(`${clean}@s.whatsapp.net`);
            }
        };

        // 0. Kumpulkan daftar user LID agar tidak ada LID palsu yang lolos sebagai @s.whatsapp.net
        const knownLidUsers = new Set();
        const sessionDir = path.join(config.sessionsDir, merchantId);
        if (fs.existsSync(sessionDir)) {
            try {
                for (const f of fs.readdirSync(sessionDir)) {
                    if (f.startsWith('lid-mapping-') && f.endsWith('_reverse.json')) {
                        const lidUser = f.slice('lid-mapping-'.length, -'_reverse.json'.length);
                        if (lidUser) knownLidUsers.add(lidUser);
                        try {
                            const realPn = JSON.parse(fs.readFileSync(path.join(sessionDir, f), 'utf8'));
                            addPhone(realPn);
                        } catch (e) {}
                    }
                }
            } catch (e) {}
        }

        // 1. Kontak yang tersimpan di buku telepon WhatsApp bot (sudah termasuk impor & @lid teresolusi)
        try {
            const savedContacts = sessionManager.getContacts(merchantId);
            if (Array.isArray(savedContacts)) {
                for (const c of savedContacts) {
                    const candidate = c?.phoneNumber || c?.id || '';
                    const digits = String(candidate).split('@')[0].split(':')[0].replace(/\D/g, '');
                    if (digits && !knownLidUsers.has(digits)) {
                        addPhone(digits);
                    }
                }
                console.log(`[PromotionService] Memuat ${savedContacts.length} kontak buku telepon bot WhatsApp.`);
            }
        } catch (e) {
            console.warn('[PromotionService] Gagal membaca kontak buku telepon:', e.message);
        }

        // 2. Nomor Owner & Admin Toko
        try {
            const sessRow = await sessionRepo.getSession(merchantId);
            if (sessRow?.owner_phone) addPhone(sessRow.owner_phone);
        } catch (e) {}
        try {
            const admins = await adminRepo.getAdmins(merchantId);
            if (Array.isArray(admins)) {
                for (const adm of admins) {
                    if (adm?.phone) addPhone(adm.phone);
                }
            }
        } catch (e) {}

        // 3. Nomor Bot Sendiri (Wajib agar status ter-sync ke tab "Status Saya" di aplikasi WhatsApp HP)
        if (socket?.user?.id) {
            addPhone(socket.user.id);
        }

        // 4. Pembeli Sebelumnya dari Database Order (hingga 500 order terbaru)
        try {
            const orders = await orderRepo.getOrdersByMerchant(merchantId, 500);
            for (const o of orders) {
                if (o?.customer_phone) addPhone(o.customer_phone);
            }
        } catch (e) {}

        // Filter ketat: hanya nomor telepon E.164 valid berformat @s.whatsapp.net
        const cleanList = Array.from(recipientSet).filter((jid) => {
            if (typeof jid !== 'string' || !jid.endsWith('@s.whatsapp.net')) return false;
            const user = jid.split('@')[0];
            return /^[1-9]\d{7,14}$/.test(user) && !knownLidUsers.has(user);
        });

        console.log(`[PromotionService] Total penerima Status WA ("Kontak Saya") yang valid: ${cleanList.length}`);
        return cleanList;
    }

    /**
     * Memposting Flyer & Caption ke WhatsApp Status (WhatsApp Story)
     */
    async postToStatus(merchantId, payload) {
        const session = sessionManager.sessions.get(merchantId);
        if (!session || !session.socket || session.status !== 'CONNECTED') {
            throw new Error('Bot WhatsApp belum terhubung. Silakan hubungkan bot terlebih dahulu.');
        }

        const socket = session.socket;
        const bannerBuf = payload.bannerBuffer || await this.generateBannerBuffer(payload.product, payload.options);
        const caption = payload.caption || this.buildCaption(payload.product, {
            ...payload.options,
            botPhone: session.phoneNumber
        });

        const statusJidList = await this.getStatusRecipients(merchantId, socket);
        if (statusJidList.length === 0) {
            throw new Error('Belum ada kontak penerima Status WA. Silakan sinkronkan kontak WA atau impor kontak terlebih dahulu.');
        }

        console.log(`📢 [PromotionService][${merchantId}] Memposting Status WhatsApp ke ${statusJidList.length} kontak...`);

        // Pre-warm device cache & sesi E2E per batch agar ribuan kontak tidak gagal/timeout dalam satu IQ query
        if (typeof socket.getUSyncDevices === 'function') {
            const BATCH_SIZE = 100;
            for (let i = 0; i < statusJidList.length; i += BATCH_SIZE) {
                const chunk = statusJidList.slice(i, i + BATCH_SIZE);
                try {
                    const devices = await socket.getUSyncDevices(chunk, true, false);
                    if (Array.isArray(devices) && devices.length > 0 && typeof socket.assertSessions === 'function') {
                        await socket.assertSessions(devices.map((d) => d.jid), false);
                    }
                } catch (e) {
                    console.warn(`[PromotionService][${merchantId}] Pre-warm batch ${Math.floor(i / BATCH_SIZE) + 1} dilewati:`, e.message);
                }
            }
        }

        const sentMsg = await socket.sendMessage('status@broadcast', {
            image: bannerBuf,
            caption: caption
        }, {
            statusJidList: statusJidList,
            broadcast: true
        });

        return {
            success: true,
            messageId: sentMsg?.key?.id,
            recipientsCount: statusJidList.length
        };
    }

    /**
     * Mengirim Iklan Produk ke Grup WhatsApp
     */
    async broadcastToGroups(merchantId, payload) {
        const session = sessionManager.sessions.get(merchantId);
        if (!session || !session.socket || session.status !== 'CONNECTED') {
            throw new Error('Bot WhatsApp belum terhubung. Silakan pastikan bot berstatus Online.');
        }

        const socket = session.socket;
        const bannerBuf = payload.bannerBuffer || await this.generateBannerBuffer(payload.product, payload.options);
        const caption = payload.caption || this.buildCaption(payload.product, {
            ...payload.options,
            botPhone: session.phoneNumber
        });

        // Tentukan daftar groupJid target (wajib berformat grup resmi WhatsApp @g.us)
        let rawTargets = payload.targetGroupJids || [];
        if (rawTargets.length === 0 || rawTargets.includes('all_whitelisted')) {
            const whitelistedSet = await groupService.getWhitelistedGroupSet(merchantId);
            rawTargets = Array.from(whitelistedSet);
        }

        // Filter ketat: HANYA izinkan grup WhatsApp (@g.us), tolak semua nomor pribadi untuk mencegah spam chat personal
        const targetGroupJids = rawTargets.filter(jid => typeof jid === 'string' && jid.endsWith('@g.us'));

        if (targetGroupJids.length === 0) {
            throw new Error('Belum ada grup WhatsApp sasaran yang dipilih. Silakan pilih minimal 1 grup komunitas/toko.');
        }

        const results = [];
        for (const jid of targetGroupJids) {
            try {
                await socket.sendMessage(jid, {
                    image: bannerBuf,
                    caption: caption
                });
                results.push({ jid, status: 'SENT' });
                // Delay 600ms antar grup untuk mencegah spam limit WA
                await new Promise(r => setTimeout(r, 600));
            } catch (err) {
                console.error(`[PromotionService] Gagal broadcast ke grup ${jid}:`, err.message);
                results.push({ jid, status: 'FAILED', error: err.message });
            }
        }

        const sentCount = results.filter(r => r.status === 'SENT').length;
        const failedCount = results.filter(r => r.status === 'FAILED').length;

        if (sentCount === 0 && failedCount > 0) {
            throw new Error(`Gagal mengirim ke ${failedCount} grup WhatsApp: ${results[0]?.error || 'Unknown error'}`);
        }

        return {
            success: sentCount > 0,
            totalTargets: targetGroupJids.length,
            sentCount,
            failedCount,
            details: results
        };
    }

    /**
     * Eksekutor Promosi Terpadu (bisa status, grup, atau keduanya)
     */
    async executePromotion(merchantId, { posterUrl, posterBase64, caption, productCode, promoType, customMessage, targets, targetGroupJids, useCustomImage }) {
        let product = null;
        if (productCode) {
            product = await productRepo.getProductByCode(merchantId, productCode);
        }

        const session = sessionManager.sessions.get(merchantId);
        const botSession = await sessionRepo.getSession(merchantId);
        const merchantName = botSession?.business_name || 'KitaPay Merchant Store';
        const botPhone = session?.phoneNumber || botSession?.phone_number || '';

        const options = {
            promoType: promoType || 'promo',
            customMessage: customMessage || '',
            merchantName,
            botPhone,
            useCustomImage: !!useCustomImage
        };

        // Ambil image buffer langsung dari posterBase64 atau Cloudinary posterUrl
        let bannerBuf = null;
        if (posterBase64) {
            try {
                const cleanB64 = posterBase64.replace(/^data:image\/\w+;base64,/, '');
                bannerBuf = Buffer.from(cleanB64, 'base64');
            } catch (e) {
                console.warn('[PromotionService] Gagal parse posterBase64:', e.message);
            }
        }

        if (!bannerBuf && posterUrl) {
            try {
                bannerBuf = await downloadImageBuffer(posterUrl);
            } catch (err) {
                console.error('[PromotionService] Gagal fetch poster dari Cloudinary:', err);
                throw new Error(`Gagal mengunduh poster dari Cloudinary (${err.message})`);
            }
        } else if (!bannerBuf && product) {
            bannerBuf = await this.generateBannerBuffer(product, options);
        } else if (!bannerBuf) {
            throw new Error('Poster gambar iklan wajib diunggah.');
        }

        // Siapkan caption iklan
        let finalCaption = (caption || '').trim();
        if (!finalCaption && product) {
            finalCaption = this.buildCaption(product, options);
        }
        if (!finalCaption) {
            throw new Error('Teks iklan / caption wajib diisi.');
        }

        const executionSummary = {
            id: 'promo_' + Date.now(),
            merchantId,
            posterUrl: posterUrl || null,
            productCode: product ? product.code : null,
            productName: product ? product.name : (finalCaption.split('\n')[0].replace(/[*_~`]/g, '').substring(0, 35) || 'Iklan Promosi'),
            productPrice: product ? product.price : null,
            promoType: options.promoType,
            caption: finalCaption,
            targets: targets || ['status'],
            statusResult: null,
            groupsResult: null,
            createdAt: new Date().toISOString()
        };

        // 1. Post ke Status WA jika dipilih
        if (targets.includes('status')) {
            try {
                executionSummary.statusResult = await this.postToStatus(merchantId, {
                    product,
                    bannerBuffer: bannerBuf,
                    caption: finalCaption,
                    options
                });
            } catch (e) {
                executionSummary.statusResult = { success: false, error: e.message };
            }
        }

        // 2. Kirim ke Grup WhatsApp jika dipilih
        if (targets.includes('groups')) {
            try {
                executionSummary.groupsResult = await this.broadcastToGroups(merchantId, {
                    product,
                    bannerBuffer: bannerBuf,
                    caption: finalCaption,
                    options,
                    targetGroupJids
                });
            } catch (e) {
                executionSummary.groupsResult = { success: false, error: e.message };
            }
        }

        // Evaluasi keberhasilan penyiaran secara menyeluruh
        const statusOk = !targets.includes('status') || !!executionSummary.statusResult?.success;
        const groupsOk = !targets.includes('groups') || (!!executionSummary.groupsResult?.success && executionSummary.groupsResult?.sentCount > 0);

        if (!statusOk && !groupsOk) {
            const errs = [];
            if (executionSummary.statusResult?.error) errs.push(`Status: ${executionSummary.statusResult.error}`);
            if (executionSummary.groupsResult?.error) errs.push(`Grup: ${executionSummary.groupsResult.error}`);
            executionSummary.overallSuccess = false;
            executionSummary.errorMessage = errs.join(' | ') || 'Gagal menyiarkan iklan ke WhatsApp.';
        } else {
            executionSummary.overallSuccess = true;
        }

        // Simpan ke riwayat promosi
        await this.saveHistory(merchantId, executionSummary);

        return executionSummary;
    }

    /**
     * Mengambil riwayat promosi merchant
     */
    async getHistory(merchantId) {
        if (isConfigured()) {
            try {
                const key = `promo_history:${merchantId}`;
                const { data } = await supabase
                    .from('bot_chat_states')
                    .select('temp_data')
                    .eq('session_key', key)
                    .single();

                if (data && data.temp_data && Array.isArray(data.temp_data.history)) {
                    return data.temp_data.history;
                }
            } catch (e) {}
        }
        return this.localHistory.get(merchantId) || [];
    }

    /**
     * Menyimpan event promosi ke riwayat
     */
    async saveHistory(merchantId, record) {
        let history = await this.getHistory(merchantId);
        history.unshift(record);
        // Simpan maksimal 30 riwayat terakhir
        if (history.length > 30) history = history.slice(0, 30);

        this.localHistory.set(merchantId, history);

        if (isConfigured()) {
            try {
                const key = `promo_history:${merchantId}`;
                await supabase
                    .from('bot_chat_states')
                    .upsert({
                        session_key: key,
                        current_step: 'PROMO_HISTORY',
                        temp_data: { history },
                        updated_at: new Date().toISOString()
                    });
            } catch (e) {
                console.warn('[PromotionService] Gagal simpan riwayat promo ke DB:', e.message);
            }
        }
    }
}

module.exports = new PromotionService();

