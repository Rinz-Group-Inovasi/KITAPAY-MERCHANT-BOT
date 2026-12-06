const { supabase, isConfigured } = require('../database/supabase');
const sessionManager = require('../core/sessionManager');

class GroupService {
    constructor() {
        // Cache memory: merchantId -> Set of whitelisted groupJids
        this.cache = new Map();
        // Metadata: merchantId -> Map(groupJid -> { name, enabled, updatedAt })
        this.metaCache = new Map();
    }

    /**
     * Mengambil daftar groupJid yang diizinkan untuk merchant tertentu
     */
    async getWhitelistedGroupSet(merchantId) {
        if (this.cache.has(merchantId)) {
            return this.cache.get(merchantId);
        }

        const set = new Set();
        const metaMap = new Map();

        if (isConfigured()) {
            try {
                const key = `group_whitelist:${merchantId}`;
                const { data } = await supabase
                    .from('bot_chat_states')
                    .select('temp_data')
                    .eq('session_key', key)
                    .single();

                if (data && data.temp_data && Array.isArray(data.temp_data.groups)) {
                    for (const item of data.temp_data.groups) {
                        const jid = typeof item === 'string' ? item : item.id;
                        if (jid) {
                            set.add(jid);
                            metaMap.set(jid, {
                                id: jid,
                                name: item.name || 'Grup WhatsApp',
                                enabled: true,
                                updatedAt: item.updatedAt || new Date().toISOString()
                            });
                        }
                    }
                }
            } catch (err) {
                console.warn('[GroupService] Gagal memuat whitelist grup dari database:', err.message);
            }
        }

        this.cache.set(merchantId, set);
        this.metaCache.set(merchantId, metaMap);
        return set;
    }

    /**
     * Memeriksa apakah suatu grup masuk dalam whitelist
     */
    async isGroupWhitelisted(merchantId, groupJid) {
        if (!groupJid || !groupJid.endsWith('@g.us')) return false;
        const set = await this.getWhitelistedGroupSet(merchantId);
        return set.has(groupJid);
    }

    /**
     * Mengaktifkan atau menonaktifkan bot untuk grup tertentu
     */
    async toggleGroupWhitelist(merchantId, groupJid, enabled, groupName = 'Grup WhatsApp') {
        const set = await this.getWhitelistedGroupSet(merchantId);
        let metaMap = this.metaCache.get(merchantId);
        if (!metaMap) {
            metaMap = new Map();
            this.metaCache.set(merchantId, metaMap);
        }

        if (enabled) {
            set.add(groupJid);
            metaMap.set(groupJid, {
                id: groupJid,
                name: groupName,
                enabled: true,
                updatedAt: new Date().toISOString()
            });
        } else {
            set.delete(groupJid);
            metaMap.delete(groupJid);
        }

        // Simpan ke Supabase agar tersimpan permanen
        if (isConfigured()) {
            try {
                const key = `group_whitelist:${merchantId}`;
                const groupsArray = Array.from(metaMap.values());
                await supabase
                    .from('bot_chat_states')
                    .upsert({
                        session_key: key,
                        current_step: 'GROUP_WHITELIST',
                        temp_data: { groups: groupsArray },
                        updated_at: new Date().toISOString()
                    });
            } catch (err) {
                console.error('[GroupService] Gagal menyimpan whitelist grup ke DB:', err.message);
            }
        }

        return {
            groupJid,
            enabled,
            groupName,
            totalWhitelisted: set.size
        };
    }

    /**
     * Mengambil semua grup yang diikuti bot dari Baileys socket,
     * beserta status apakah grup tersebut sudah di-whitelist atau belum.
     */
    async getAvailableGroups(merchantId) {
        const whitelistedSet = await this.getWhitelistedGroupSet(merchantId);
        const metaMap = this.metaCache.get(merchantId) || new Map();

        let groupsList = [];

        // Ambil sesi socket aktif dari sessionManager
        const session = sessionManager.sessions.get(merchantId);
        if (session && session.socket && session.status === 'CONNECTED') {
            try {
                const participating = await session.socket.groupFetchAllParticipating();
                if (participating) {
                    for (const [jid, groupData] of Object.entries(participating)) {
                        groupsList.push({
                            id: jid,
                            name: groupData.subject || 'Grup WhatsApp',
                            description: groupData.desc || '',
                            participantCount: Array.isArray(groupData.participants) ? groupData.participants.length : 0,
                            isWhitelisted: whitelistedSet.has(jid),
                            creationTime: groupData.creation ? new Date(groupData.creation * 1000).toISOString() : null
                        });
                    }
                }
            } catch (e) {
                console.warn('[GroupService] Gagal fetch grup dari socket Baileys:', e.message);
            }
        }

        // Jika socket offline atau tidak menemukan grup, sertakan grup yang tersimpan di DB
        if (groupsList.length === 0 && metaMap.size > 0) {
            for (const [jid, meta] of metaMap.entries()) {
                groupsList.push({
                    id: jid,
                    name: meta.name || 'Grup WhatsApp',
                    description: '',
                    participantCount: 0,
                    isWhitelisted: true,
                    creationTime: meta.updatedAt
                });
            }
        }

        // Urutkan grup: yang di-whitelist di paling atas, lalu berdasarkan nama
        groupsList.sort((a, b) => {
            if (a.isWhitelisted !== b.isWhitelisted) {
                return a.isWhitelisted ? -1 : 1;
            }
            return a.name.localeCompare(b.name);
        });

        return groupsList;
    }
}

module.exports = new GroupService();

