const { supabase, isConfigured } = require('../supabase');
const { loadJson, saveJson } = require('../localStore');

const ADMINS_FILE = 'bot_admins.json';
const initialAdmins = loadJson(ADMINS_FILE, {});
const localAdmins = new Map(Object.entries(initialAdmins)); // merchantId -> Array of admins

function persistLocalAdmins() {
    const obj = {};
    for (const [mId, admins] of localAdmins.entries()) {
        obj[mId] = admins;
    }
    saveJson(ADMINS_FILE, obj);
}

const ROLE_LABELS = {
    sales: 'CS Penjualan & Produk',
    service: 'Tim Desain & Jasa',
    support: 'Bantuan & Komplain',
    general: 'Admin Umum / Kasir'
};

class AdminRepository {
    getRoleLabel(role) {
        return ROLE_LABELS[role] || role || 'Admin';
    }

    async getAdmins(merchantId) {
        if (!merchantId) return [];

        if (isConfigured()) {
            try {
                const { data } = await supabase
                    .from('bot_chat_states')
                    .select('temp_data')
                    .eq('session_key', `merchant_admins:${merchantId}`)
                    .single();
                if (data && data.temp_data && Array.isArray(data.temp_data.admins)) {
                    localAdmins.set(merchantId, data.temp_data.admins);
                    persistLocalAdmins();
                    return data.temp_data.admins;
                }
            } catch (e) {}
        }

        const admins = localAdmins.get(merchantId) || [];
        // Jika belum ada admin terdaftar sama sekali, sediakan admin default dari owner phone
        if (admins.length === 0) {
            const sessionRepo = require('./sessionRepo');
            const sess = await sessionRepo.getSession(merchantId);
            const fallbackPhone = sess?.owner_phone || process.env.OWNER_PHONE_NUMBER || '6285282695970';
            const defaultAdmin = {
                id: `adm_default_${merchantId.slice(0, 8)}`,
                merchant_id: merchantId,
                name: sess?.bot_name || 'Admin Utama',
                phone: fallbackPhone,
                role: 'general',
                role_label: 'Admin Umum / Kasir',
                description: 'Penanggung jawab utama & notifikasi pesanan',
                is_active: true,
                auto_notify: true,
                created_at: new Date().toISOString()
            };
            admins.push(defaultAdmin);
            localAdmins.set(merchantId, admins);
            persistLocalAdmins();
        }

        return admins;
    }

    async getActiveAdmins(merchantId) {
        const admins = await this.getAdmins(merchantId);
        return admins.filter(a => a.is_active);
    }

    async saveAdmin(merchantId, adminData) {
        const list = await this.getAdmins(merchantId);
        let phone = String(adminData.phone || '').replace(/\D/g, '');
        if (phone.startsWith('0')) phone = '62' + phone.substring(1);

        const role = adminData.role || 'general';
        const role_label = adminData.role_label || this.getRoleLabel(role);

        let savedItem;
        if (adminData.id) {
            // Update existing
            const idx = list.findIndex(a => a.id === adminData.id);
            if (idx >= 0) {
                list[idx] = {
                    ...list[idx],
                    ...adminData,
                    phone: phone || list[idx].phone,
                    role,
                    role_label,
                    updated_at: new Date().toISOString()
                };
                savedItem = list[idx];
            } else {
                savedItem = {
                    ...adminData,
                    id: adminData.id,
                    merchant_id: merchantId,
                    phone,
                    role,
                    role_label,
                    is_active: adminData.is_active !== undefined ? Boolean(adminData.is_active) : true,
                    auto_notify: adminData.auto_notify !== undefined ? Boolean(adminData.auto_notify) : true,
                    created_at: new Date().toISOString()
                };
                list.push(savedItem);
            }
        } else {
            // Create new
            savedItem = {
                id: `adm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                merchant_id: merchantId,
                name: adminData.name || 'Admin',
                phone,
                role,
                role_label,
                description: adminData.description || '',
                is_active: adminData.is_active !== undefined ? Boolean(adminData.is_active) : true,
                auto_notify: adminData.auto_notify !== undefined ? Boolean(adminData.auto_notify) : true,
                created_at: new Date().toISOString()
            };
            list.push(savedItem);
        }

        localAdmins.set(merchantId, list);
        persistLocalAdmins();

        if (isConfigured()) {
            try {
                await supabase
                    .from('bot_chat_states')
                    .upsert({
                        session_key: `merchant_admins:${merchantId}`,
                        current_step: 'ADMINS',
                        temp_data: { admins: list },
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'session_key' });
            } catch (e) {}
        }

        return savedItem;
    }

    async deleteAdmin(merchantId, adminId) {
        let list = await this.getAdmins(merchantId);
        list = list.filter(a => a.id !== adminId);
        localAdmins.set(merchantId, list);
        persistLocalAdmins();

        if (isConfigured()) {
            try {
                await supabase
                    .from('bot_chat_states')
                    .upsert({
                        session_key: `merchant_admins:${merchantId}`,
                        current_step: 'ADMINS',
                        temp_data: { admins: list },
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'session_key' });
            } catch (e) {}
        }

        return true;
    }

    async toggleAdminStatus(merchantId, adminId) {
        const list = await this.getAdmins(merchantId);
        const item = list.find(a => a.id === adminId);
        if (!item) return null;

        item.is_active = !item.is_active;
        item.updated_at = new Date().toISOString();
        localAdmins.set(merchantId, list);
        persistLocalAdmins();

        if (isConfigured()) {
            try {
                await supabase
                    .from('bot_chat_states')
                    .upsert({
                        session_key: `merchant_admins:${merchantId}`,
                        current_step: 'ADMINS',
                        temp_data: { admins: list },
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'session_key' });
            } catch (e) {}
        }

        return item;
    }

    /**
     * Mencari admin yang paling relevan dengan topik / alasan yang disampaikan pelanggan
     */
    async findAdminForTopic(merchantId, reason = '') {
        const activeAdmins = await this.getActiveAdmins(merchantId);
        if (activeAdmins.length === 0) return null;

        const lowerReason = (reason || '').toLowerCase();

        // 1. Cek kecocokan Jasa / Desain
        if (/\b(desain|logo|banner|vector|corel|photoshop|revisi|brief|jasa|layanan|kustom|custom)\b/i.test(lowerReason)) {
            const serviceAdmin = activeAdmins.find(a => a.role === 'service');
            if (serviceAdmin) return serviceAdmin;
        }

        // 2. Cek kecocokan Komplain / Kendala Pembayaran / Akun
        if (/\b(komplain|kendala|error|masalah|batal|refund|belum masuk|gagal|bantuan|tanya bukti)\b/i.test(lowerReason)) {
            const supportAdmin = activeAdmins.find(a => a.role === 'support');
            if (supportAdmin) return supportAdmin;
        }

        // 3. Cek kecocokan Penjualan / Beli / Stok
        if (/\b(beli|order|pesan|stok|harga|katalog|promo|diskon|netflix|canva|spotify)\b/i.test(lowerReason)) {
            const salesAdmin = activeAdmins.find(a => a.role === 'sales');
            if (salesAdmin) return salesAdmin;
        }

        // 4. Default: Admin umum / admin pertama yang aktif
        const generalAdmin = activeAdmins.find(a => a.role === 'general');
        return generalAdmin || activeAdmins[0];
    }
}

module.exports = new AdminRepository();

