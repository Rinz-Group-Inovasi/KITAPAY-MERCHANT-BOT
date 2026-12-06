require('dotenv').config();

module.exports = {
    // Port server HTTP Bot Engine
    port: parseInt(process.env.PORT || '3005', 10),
    
    // Supabase khusus Bot (Dedicated Bot Database)
    supabase: {
        url: process.env.BOT_SUPABASE_URL || '',
        serviceKey: process.env.BOT_SUPABASE_SERVICE_KEY || process.env.BOT_SUPABASE_ANON_KEY || ''
    },

    // Kitapay Core Backend API URL (untuk verifikasi merchant & request pembayaran)
    kitapay: {
        apiUrl: process.env.KITAPAY_API_URL || 'https://apikita.rinzgroup.web.id/api',
        frontendUrl: process.env.KITAPAY_FRONTEND_URL || 'https://kitapay.rinzgroup.web.id',
        internalSecret: process.env.KITAPAY_INTERNAL_SECRET || 'kitapay-bot-internal-secret'
    },

    // Direktori penyimpanan file auth session Baileys
    sessionsDir: process.env.SESSIONS_DIR || './sessions',

    // Super Admin nomor WhatsApp (fallback untuk notifikasi darurat)
    superAdminNumber: process.env.SUPER_ADMIN_NUMBER || '6285282695970',

    // Konfigurasi AI Engine (Humanized Customer Service & Auto-Checkout)
    ai: {
        geminiApiKey: process.env.GEMINI_API_KEY || '',
        openaiApiKey: process.env.OPENAI_API_KEY || '',
        openaiBaseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
        model: process.env.AI_MODEL || 'gemini-3.5-flash-lite',
        enabled: process.env.AI_ENABLED !== 'false'
    }
};

