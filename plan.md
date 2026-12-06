# 📋 Rencana Arsitektur & Implementasi: KitaOrder - By KitaPay

Dokumen ini menjelaskan arsitektur sistem, strategi pemisahan database, alur transaksi multi-produk, dan roadmap implementasi bertahap untuk **KitaOrder - By KitaPay** yang terintegrasi langsung dengan ekosistem payment gateway **Kitapay**.

---

## 1. Analisis & Keputusan Arsitektur Database (Isolasi Beban)

### Mengapa Memisahkan Database Bot dari Database Utama Kitapay?
Menyatukan seluruh data bot ke dalam database inti Kitapay berisiko fatal terhadap performa payment gateway:
1. **Intensitas Tulis Sangat Tinggi (High-Frequency Writes):** Baileys secara konstan memperbarui kunci sesi (*pre-keys, session keys, sender keys*), status pesan (*sent, delivered, read*), dan event koneksi.
2. **Risiko Exhaustion Connection Pool:** Pesan spam atau lonjakan chat pembeli di WhatsApp dapat menghabiskan koneksi pool database inti, sehingga transaksi checkout di web Kitapay bisa *timeout* atau lambat.
3. **Prinsip Blast Radius (Keamanan & Ketahanan Sistem):** Jika database bot mengalami lonjakan beban atau down, sistem utama pembayaran Kitapay (Pay-in / Payout) tetap beroperasi normal 100% tanpa gangguan.

### Arsitektur Terpisah (Decoupled Database Architecture)

```mermaid
flowchart TD
    subgraph KitapayCore["1. Kitapay Core Database (Primary)"]
        MerchantsTbl["Tabel merchants\n(merchant_id, nama_toko, status, tier)"]
        TxTbl["Tabel transactions\n(pembayaran, status lunas, settlement)"]
    end

    subgraph BotDB["2. Kitapay Bot Dedicated Database (Isolated)"]
        BotSessionsTbl["Tabel bot_sessions\n(merchant_id, wa_number, auth_keys, status)"]
        BotProductsTbl["Tabel bot_products\n(merchant_id, code, nama, type, stock, content)"]
        BotOrdersTbl["Tabel bot_orders\n(merchant_id, invoice, buyer_wa, address, total, status)"]
        BotLogsTbl["Tabel bot_message_logs\n(log chat, broadcast audit)"]
    end

    subgraph CoreBackend["Kitapay Core Backend (Express / Next.js)"]
        AuthBridge["Auth Middleware (Validasi Sesi Merchant)"]
        PayAPI["Payment API: /payments/create"]
    end

    subgraph BotEngine["Kitapay Merchant Bot Engine (Baileys)"]
        MultiSession["Multi-Session Baileys Manager"]
        SalesRouter["Sales & Order Handler"]
        Webhooks["Webhook Listener (Payment Callback)"]
    end

    AuthBridge -->|Baca Info Merchant| MerchantsTbl
    SalesRouter <-->|Simpan Produk & Catat Chat/Order| BotDB
    MultiSession <-->|Simpan State Auth Baileys| BotDB

    SalesRouter -->|Request QRIS Pembayaran via API| PayAPI
    PayAPI -->|Tulis Transaksi| TxTbl
    PayAPI -->|Callback Pembayaran Sukses| Webhooks
    Webhooks -->|Update Status & Auto-Kirim Produk| SalesRouter
```

* **Database Inti Kitapay (Read-Only / API Mode):**
  * Hanya diakses untuk memverifikasi `merchant_id` saat login di dashboard.
  * Pembuatan transaksi QRIS tetap melalui API `/payments/create` Kitapay, sehingga semua pencatatan fee, mutasi saldo, dan settlement tetap konsisten di core Kitapay.
* **Database Khusus Bot (Dedicated Bot DB):**
  * Menampung seluruh data operasional bot: sesi Baileys, katalog produk bot, keranjang & pesanan WhatsApp, serta log pesan.

---

## 2. Fitur Utama & Spesifikasi Fungsional

### A. Autentikasi WhatsApp Fleksibel (Pairing Code & QR Code)
Merchant dapat memilih metode pairing dari dashboard Kitapay:
* **Pairing Code (8 Digit):**
  1. Merchant memasukkan nomor WhatsApp toko di dashboard.
  2. Bot engine memanggil Baileys `socket.requestPairingCode(nomor)`.
  3. Kode 8 karakter muncul di layar (misal `ABCD-1234`).
  4. Merchant memasukkan kode di menu WhatsApp HP (*Perangkat Tertaut > Tautkan dengan nomor telepon*).
* **QR Code:**
  * Menampilkan QR Code dinamis di dashboard untuk discan via kamera WhatsApp.

### B. Penanganan Multi-Produk (Fisik, Digital, & Jasa)

```mermaid
flowchart TD
    ChatOrder["Pelanggan kirim chat: !beli [KODE] [JUMLAH]"] --> CheckType{"Deteksi Tipe Produk"}
    
    CheckType -->|Digital| DigitalFlow["1. Langsung generate invoice & QRIS\n2. Pembeli bayar\n3. Webhook lunas -> Bot kirim akun/voucher instan"]
    CheckType -->|Fisik| PhysicalFlow["1. Bot minta: Nama Penerima & Alamat Lengkap\n2. Konfirmasi & generate QRIS\n3. Webhook lunas -> Bot kirim struk ke pembeli & alert pengiriman ke merchant"]
    CheckType -->|Jasa / Layanan| ServiceFlow["1. Bot minta catatan / tanggal booking\n2. Generate QRIS\n3. Webhook lunas -> Terbitkan kode booking tiket"]
```

---

## 3. Struktur Modul & Folder Proyek

```text
KITAPAY MERCHANT BOT/
├── config/
│   ├── env.js                # Konfigurasi port, DB bot, URL Kitapay Core
│   └── index.js
├── src/
│   ├── core/
│   │   ├── sessionManager.js # Pengelola multi-session Baileys per merchant
│   │   └── socketBuilder.js  # Generator koneksi Baileys (QR & Pairing Code)
│   ├── database/
│   │   ├── botDb.js          # Koneksi pool ke Database Khusus Bot
│   │   ├── schema.sql        # Skrip inisialisasi tabel bot
│   │   └── repositories/
│   │       ├── productRepo.js
│   │       ├── orderRepo.js
│   │       └── sessionRepo.js
│   ├── services/
│   │   ├── catalogService.js # Logika produk & cek stok
│   │   └── orderService.js   # Logika pembuatan tagihan & fulfillment
│   │   └── kitapayClient.js  # Integrasi ke Kitapay Payment API (/payments/create)
│   ├── handlers/
│   │   ├── messageRouter.js  # Router pesan masuk
│   │   ├── customerFlow.js   # !katalog, !beli, pengisian alamat, invoice
│   │   └── merchantFlow.js   # !stok, !tambahproduk, !pesanan (perintah admin)
│   ├── server/
│   │   ├── app.js            # Express server untuk REST API & Webhook
│   │   └── routes/
│   │       ├── sessionRoutes.js # Endpoint dashboard (Start Pairing/QR, Status, Logout)
│   │       ├── productRoutes.js # CRUD produk dari dashboard web
│   │       └── webhookRoutes.js # Menerima notifikasi pembayaran sukses dari Kitapay
└── index.js                  # Entry point aplikasi
```

---

## 4. Tahapan Implementasi (Roadmap Eksekusi)

### Tahap 1: Setup Baileys Multi-Session & Pairing Engine
- Migrasi dari `whatsapp-web.js` ke `@whiskeysockets/baileys` & `@hapi/boom`.
- Implementasi `sessionManager` yang mampu menjalankan sesi unik untuk setiap `merchant_id`.
- Sediakan REST API endpoint:
  - `POST /api/bot/session/start` (mendukung mode `qr` dan mode `pairing_code`).
  - `GET /api/bot/session/status/:merchantId`.
  - `POST /api/bot/session/logout/:merchantId`.

### Tahap 2: Setup Dedicated Bot Database (Supabase)
- Konfigurasi Supabase khusus Bot (menggunakan `@supabase/supabase-js` dan PostgreSQL schema Supabase).
- Buat skrip migrasi SQL di Supabase:
  - `bot_sessions`: State autentikasi, status koneksi WhatsApp, dan metadata toko.
  - `bot_products`: Katalog produk (nama, kode, harga, stok, tipe `digital`/`physical`/`service`, payload voucher/kredensial).
  - `bot_orders`: Transaksi pesanan, data pengiriman fisik, status (`UNPAID`, `PAID`, `SHIPPED`, `COMPLETED`).
  - `bot_logs`: Riwayat pesan dan interaksi pelanggan.

### Tahap 3: Logika Transaksi Bot (Customer & Merchant Handlers)
- Handler percakapan pelanggan:
  - Menu & Katalog (`!menu`, `!katalog`).
  - Alur pembelian produk digital (otomatis ke pembayaran).
  - Alur pembelian produk fisik (pengumpulan data alamat penerima).
- Handler perintah pemilik toko via WhatsApp:
  - Cek ringkasan transaksi & stok produk.

### Tahap 4: Integrasi Pembayaran Kitapay & Webhook Auto-Fulfillment
- Klien integrasi internal ke Kitapay:
  - Memanggil endpoint `/payments/create` dengan membawa `merchant_id`.
  - Menerima respon QRIS dan mengirimkannya ke chat WhatsApp pelanggan.
- Webhook receiver:
  - Menerima callback saat status transaksi menjadi `PAID`.
  - Memproses *auto-fulfillment*:
    - Produk Digital: Mengirim lisensi/voucher langsung ke chat WhatsApp pembeli.
    - Produk Fisik: Mengirim bukti pembayaran ke pembeli & meneruskan detail kirim ke nomor WhatsApp merchant.

### Tahap 5: Integrasi Dashboard Kitapay (Frontend Next.js)
- Penambahan menu/tab **"Bot WhatsApp"** di `KITAPAY/frontend/src/app/dashboard/whatsapp-bot`.
- Tampilan UI:
  - Kartu koneksi: Tombol *Scan QR* atau *Tautkan via Pairing Code*.
  - Manajemen Produk Bot: Tambah, edit, dan hapus barang jualan.
  - Tabel Daftar Pesanan masuk dari WhatsApp.

---

## 5. Pertimbangan Keamanan & Ketahanan (Best Practices)
1. **Rate Limiting & Delay Anti-Banned:** Menambahkan jeda waktu acak (1–3 detik) saat bot mengirim pesan berturut-turut untuk menjaga nomor WhatsApp tetap aman dari blokir.
2. **Session Persistence:** State sesi Baileys disimpan secara aman dan otomatis direkoneksi saat server mengalami restart.
3. **Data Privacy:** Data pengiriman fisik pelanggan terenkripsi dan hanya dapat diakses oleh merchant pemilik toko.

