const express = require('express');
const cors = require('cors');

const sessionRoutes = require('./routes/sessionRoutes');
const productRoutes = require('./routes/productRoutes');
const orderRoutes = require('./routes/orderRoutes');
const webhookRoutes = require('./routes/webhookRoutes');
const groupRoutes = require('./routes/groupRoutes');
const promoRoutes = require('./routes/promoRoutes');
const adminRoutes = require('./routes/adminRoutes');

const app = express();

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Health Check
app.get('/health', (req, res) => {
    res.json({
        status: 'UP',
        service: 'KitaOrder - By KitaPay',
        timestamp: new Date().toISOString()
    });
});

// API Routes
app.use('/api/bot/session', sessionRoutes);
app.use('/api/bot/products', productRoutes);
app.use('/api/bot/orders', orderRoutes);
app.use('/api/bot/webhook', webhookRoutes);
app.use('/api/bot/groups', groupRoutes);
app.use('/api/bot/promo', promoRoutes);
app.use('/api/bot/admins', adminRoutes);

// 404 Handler
app.use((req, res) => {
    res.status(404).json({ error: 'Endpoint tidak ditemukan.' });
});

// Global Error Handler (Selalu kembalikan respon JSON, tidak pernah HTML)
app.use((err, req, res, next) => {
    console.error('[App Error Handler]', err);
    const status = err.status || err.statusCode || 500;
    res.status(status).json({
        success: false,
        error: err.type === 'entity.too.large' 
            ? 'Ukuran poster terlalu besar (maksimal 50MB).' 
            : (err.message || 'Terjadi kesalahan pada server bot.')
    });
});

module.exports = app;

