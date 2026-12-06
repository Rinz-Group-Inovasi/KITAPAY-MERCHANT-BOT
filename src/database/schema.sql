-- ==============================================================================
-- SKEMA SUPABASE: KITAORDER (DEDICATED BOT DATABASE)
-- Jalankan skrip ini di SQL Editor dashboard Supabase bot Anda.
-- ==============================================================================

-- Aktifkan ekstensi UUID jika belum ada
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 1. TABEL SESI BOT MERCHANT
-- Menyimpan status WhatsApp tiap merchant (Multi-Tenant Baileys Session)
CREATE TABLE IF NOT EXISTS bot_sessions (
    merchant_id VARCHAR(64) PRIMARY KEY,
    phone_number VARCHAR(32),
    owner_phone VARCHAR(32), -- Nomor WhatsApp Owner/Admin untuk notifikasi pesanan fisik & jasa
    status VARCHAR(32) DEFAULT 'DISCONNECTED', -- 'DISCONNECTED', 'CONNECTING', 'CONNECTED', 'PAIRING'
    pairing_code VARCHAR(16),
    qr_code TEXT,
    bot_name VARCHAR(128) DEFAULT 'KitaOrder',
    greeting_message TEXT DEFAULT 'Selamat datang di toko kami! Ketik *!katalog* untuk melihat daftar produk.',
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 2. TABEL KATALOG PRODUK BOT
-- Menyimpan produk jualan (Digital, Fisik, Layanan) per merchant
CREATE TABLE IF NOT EXISTS bot_products (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id VARCHAR(64) NOT NULL,
    code VARCHAR(64) NOT NULL,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    price BIGINT NOT NULL CHECK (price >= 0),
    type VARCHAR(32) NOT NULL DEFAULT 'digital', -- 'digital', 'physical', 'service'
    stock INTEGER NOT NULL DEFAULT 0,
    digital_payload TEXT, -- Lisensi/Akun/Link file otomatis jika produk digital
    image_url TEXT,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    UNIQUE(merchant_id, code)
);

CREATE INDEX IF NOT EXISTS idx_bot_products_merchant ON bot_products(merchant_id);
CREATE INDEX IF NOT EXISTS idx_bot_products_code ON bot_products(merchant_id, code);

-- 3. TABEL PESANAN & TRANSAKSI
-- Menyimpan riwayat order pelanggan dari WhatsApp
CREATE TABLE IF NOT EXISTS bot_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    merchant_id VARCHAR(64) NOT NULL,
    invoice_code VARCHAR(64) UNIQUE NOT NULL,
    customer_phone VARCHAR(32) NOT NULL,
    customer_name VARCHAR(128),
    shipping_address TEXT, -- Khusus produk fisik
    order_notes TEXT,
    items JSONB NOT NULL, -- Array: [{ product_id, code, name, price, qty, type, subtotal }]
    total_amount BIGINT NOT NULL CHECK (total_amount > 0),
    status VARCHAR(32) NOT NULL DEFAULT 'UNPAID', -- 'UNPAID', 'PAID', 'SHIPPED', 'COMPLETED', 'CANCELLED'
    kitapay_transaction_id VARCHAR(128),
    payment_method VARCHAR(64) DEFAULT 'QRIS',
    digital_delivered BOOLEAN DEFAULT FALSE,
    paid_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bot_orders_merchant ON bot_orders(merchant_id);
CREATE INDEX IF NOT EXISTS idx_bot_orders_invoice ON bot_orders(invoice_code);
CREATE INDEX IF NOT EXISTS idx_bot_orders_customer ON bot_orders(customer_phone);

-- 4. TABEL INTERAKTIF CHAT STATE (STATE MACHINE)
-- Mengelola alur chat multi-langkah (misal saat pelanggan diminta ketik alamat untuk produk fisik)
CREATE TABLE IF NOT EXISTS bot_chat_states (
    session_key VARCHAR(128) PRIMARY KEY, -- format: '{merchant_id}:{customer_phone}'
    current_step VARCHAR(64) NOT NULL DEFAULT 'IDLE', -- 'IDLE', 'AWAITING_PHYSICAL_ADDRESS', 'AWAITING_CONFIRMATION'
    temp_data JSONB DEFAULT '{}'::jsonb,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 5. TABEL AUDIT LOG & RIWAYAT PESAN (OPSIONAL)
CREATE TABLE IF NOT EXISTS bot_logs (
    id BIGSERIAL PRIMARY KEY,
    merchant_id VARCHAR(64),
    customer_phone VARCHAR(32),
    direction VARCHAR(8) NOT NULL, -- 'IN' (masuk) atau 'OUT' (keluar)
    message_text TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bot_logs_merchant ON bot_logs(merchant_id);

-- 6. MIGRASI TAMBAHAN (Jalankan jika database Anda dibuat dari skema versi sebelumnya)
ALTER TABLE bot_sessions ADD COLUMN IF NOT EXISTS owner_phone VARCHAR(32);

