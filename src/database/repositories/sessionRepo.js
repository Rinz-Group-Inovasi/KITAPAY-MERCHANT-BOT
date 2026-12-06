const { supabase, isConfigured } = require('../supabase');
const { loadJson, saveJson } = require('../localStore');

const SESSIONS_FILE = 'bot_sessions.json';
const CHAT_STATES_FILE = 'bot_chat_states.json';
const initialSessions = loadJson(SESSIONS_FILE, {});
const initialChatStates = loadJson(CHAT_STATES_FILE, {});
const localSessions = new Map(Object.entries(initialSessions));
const localChatStates = new Map(Object.entries(initialChatStates));

function persistLocalSessions() {
    const obj = {};
    for (const [mId, sess] of localSessions.entries()) {
        obj[mId] = sess;
    }
    saveJson(SESSIONS_FILE, obj);
}

function persistLocalChatStates() {
    const obj = {};
    for (const [k, state] of localChatStates.entries()) {
        obj[k] = state;
    }
    saveJson(CHAT_STATES_FILE, obj);
}

class SessionRepository {
    async getSession(merchantId) {
        const local = localSessions.get(merchantId) || {};
        let dbSession = {};
        let dbSettings = {};

        if (isConfigured()) {
            try {
                const { data } = await supabase
                    .from('bot_sessions')
                    .select('*')
                    .eq('merchant_id', merchantId)
                    .single();
                if (data) dbSession = data;
            } catch (e) {}

            try {
                const { data } = await supabase
                    .from('bot_chat_states')
                    .select('temp_data')
                    .eq('session_key', `session_settings:${merchantId}`)
                    .single();
                if (data && data.temp_data) dbSettings = data.temp_data;
            } catch (e) {}
        }

        const fallbackOwner = process.env.OWNER_PHONE_NUMBER || '6285282695970';
        const finalOwnerPhone = dbSettings.owner_phone || dbSession.owner_phone || local.owner_phone || fallbackOwner;

        const merged = {
            ...local,
            ...dbSession,
            ...dbSettings,
            owner_phone: finalOwnerPhone
        };
        return merged;
    }

    async upsertSession(merchantId, updateData) {
        const payload = {
            merchant_id: merchantId,
            ...updateData,
            updated_at: new Date().toISOString()
        };

        const existing = localSessions.get(merchantId) || {};
        const merged = { ...existing, ...payload };
        localSessions.set(merchantId, merged);
        persistLocalSessions();

        if (isConfigured()) {
            if (updateData.owner_phone !== undefined || updateData.bot_name !== undefined || updateData.greeting_message !== undefined) {
                try {
                    await supabase
                        .from('bot_chat_states')
                        .upsert({
                            session_key: `session_settings:${merchantId}`,
                            current_step: 'SETTINGS',
                            temp_data: {
                                owner_phone: merged.owner_phone,
                                bot_name: merged.bot_name,
                                greeting_message: merged.greeting_message
                            },
                            updated_at: new Date().toISOString()
                        }, { onConflict: 'session_key' });
                } catch (e) {}
            }

            try {
                let supabasePayload = { ...payload };
                let { data, error } = await supabase
                    .from('bot_sessions')
                    .upsert(supabasePayload, { onConflict: 'merchant_id' })
                    .select()
                    .single();

                if (error && error.message && error.message.includes('owner_phone')) {
                    delete supabasePayload.owner_phone;
                    const retry = await supabase
                        .from('bot_sessions')
                        .upsert(supabasePayload, { onConflict: 'merchant_id' })
                        .select()
                        .single();
                    data = retry.data;
                }
                if (data) return { ...merged, ...data };
            } catch (err) {}
        }

        return merged;
    }

    async updateStatus(merchantId, status, extra = {}) {
        const payload = { ...extra };
        if (status) payload.status = status;

        const existing = localSessions.get(merchantId) || {};
        const merged = { ...existing, ...payload };
        localSessions.set(merchantId, merged);
        persistLocalSessions();

        if (status === 'CONNECTING') {
            return merged;
        }

        return await this.upsertSession(merchantId, payload);
    }

    async getChatState(merchantId, customerPhone) {
        const key = `${merchantId}:${customerPhone}`;
        if (isConfigured()) {
            try {
                const { data } = await supabase
                    .from('bot_chat_states')
                    .select('*')
                    .eq('session_key', key)
                    .single();
                if (data) return data;
            } catch (e) {}
        }
        return localChatStates.get(key) || { session_key: key, current_step: 'IDLE', temp_data: {} };
    }

    async setChatState(merchantId, customerPhone, step, tempData = {}) {
        const key = `${merchantId}:${customerPhone}`;
        const payload = {
            session_key: key,
            current_step: step,
            temp_data: tempData,
            updated_at: new Date().toISOString()
        };

        if (isConfigured()) {
            try {
                await supabase
                    .from('bot_chat_states')
                    .upsert(payload, { onConflict: 'session_key' });
            } catch (e) {}
        }
        localChatStates.set(key, payload);
        persistLocalChatStates();
        return payload;
    }

    async clearChatState(merchantId, customerPhone) {
        return this.setChatState(merchantId, customerPhone, 'IDLE', {});
    }
}

module.exports = new SessionRepository();
