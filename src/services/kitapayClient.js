const https = require('https');
const http = require('http');
const config = require('../../config');

function postJson(urlStr, data, headers = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(urlStr);
        const isHttps = url.protocol === 'https:';
        const client = isHttps ? https : http;
        const postData = JSON.stringify(data);

        const options = {
            hostname: url.hostname,
            port: url.port || (isHttps ? 443 : 80),
            path: url.pathname + url.search,
            method: 'POST',
            family: 4,
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postData),
                'User-Agent': 'KitaOrderBot/1.0',
                ...headers
            },
            timeout: 12000
        };

        const req = client.request(options, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: parsed });
                } catch (e) {
                    resolve({ ok: false, status: res.statusCode, error: body });
                }
            });
        });

        req.on('timeout', () => {
            req.destroy(new Error('TIMEOUT_KITAPAY_API'));
        });

        req.on('error', (err) => {
            reject(err);
        });

        req.write(postData);
        req.end();
    });
}

class KitapayClient {
    constructor() {
        this.baseUrl = config.kitapay.apiUrl;
        this.frontendUrl = config.kitapay.frontendUrl || 'https://kitapay.rinzgroup.web.id';
        this.secret = config.kitapay.internalSecret;
    }

    /**
     * Meminta pembuatan QRIS / Tagihan Pembayaran ke Backend Kitapay
     * @param {object} params
     * @param {string} params.merchantId - ID Merchant Kitapay
     * @param {number} params.amount - Total tagihan (Rp)
     * @param {string} params.customerPhone - Nomor HP pembeli
     * @param {string} params.invoiceCode - Kode invoice unik
     * @param {string} params.orderTitle - Judul/nama pesanan
     * @param {boolean} [params.chargeFeeToCustomer] - Opsional (jika diabaikan, backend akan patuh pada settingan merchant di database Kitapay)
     */
    async createPayment(params) {
        const { merchantId, amount, customerPhone, invoiceCode, orderTitle, chargeFeeToCustomer, metadata } = params;

        let cleanPhone = customerPhone.replace(/\D/g, '');
        if (cleanPhone.startsWith('62')) {
            cleanPhone = '0' + cleanPhone.substring(2);
        } else if (!cleanPhone.startsWith('08') && !cleanPhone.startsWith('628')) {
            cleanPhone = '08' + cleanPhone.slice(-9).padStart(9, '1');
        }

        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        const validMerchantId = uuidRegex.test(merchantId) 
            ? merchantId 
            : (process.env.DEFAULT_MERCHANT_UUID || '1a191778-415b-41e8-a532-b71ba0ce909b');

        const payload = {
            merchantId: validMerchantId,
            amount: Number(amount),
            customerEmail: `${cleanPhone}@kitapay.customer.id`,
            customerWhatsapp: cleanPhone,
            paymentMethod: 'qris',
            referenceId: invoiceCode,
            description: `Pembelian ${orderTitle} via KitaOrder Bot`
        };

        // Jika didefinisikan secara eksplisit, kirim. Jika tidak, biarkan backend sinkron dengan settingan DB merchant.
        if (chargeFeeToCustomer !== undefined) {
            payload.chargeFeeToCustomer = Boolean(chargeFeeToCustomer);
        }
        if (metadata && typeof metadata === 'object') {
            payload.metadata = metadata;
        }

        try {
            const response = await postJson(`${this.baseUrl}/payments/create`, payload, {
                'x-internal-secret': this.secret
            });

            if (response.ok && response.data) {
                const data = response.data;
                const qrString = data.qrisString ||
                                 data.data?.qrisString ||
                                 data.paymentData?.qr_string || 
                                 data.data?.paymentData?.qr_string;
                const txId = data.transactionId || data.data?.id || `tx_${Date.now()}`;
                const checkoutUrl = `${this.frontendUrl}/checkout/${txId}`;
                const grossAmount = data.amount ?? data.data?.amount ?? Number(amount);
                const netAmount = data.netAmount ?? data.data?.netAmount ?? Number(amount);
                const totalDeduction = data.totalDeduction ?? data.data?.totalDeduction ?? (grossAmount - netAmount);
                const expiresAt = data.expiresAt || data.data?.expiresAt || new Date(Date.now() + 60 * 60 * 1000).toISOString();

                console.log(`[KitapayClient] ✅ Berhasil membuat transaksi KitaPay resmi (${txId}) dengan link: ${checkoutUrl}`);

                return {
                    success: true,
                    transactionId: txId,
                    qrString,
                    paymentUrl: checkoutUrl,
                    amount: grossAmount,
                    netAmount: netAmount,
                    totalDeduction: totalDeduction,
                    fee: totalDeduction,
                    expiresAt,
                    raw: data
                };
            } else {
                console.warn(`[KitapayClient] Gagal memanggil API Kitapay (${response.status}):`, response.error || response.data);
            }
        } catch (err) {
            console.warn('[KitapayClient] Koneksi ke backend Kitapay tidak tersedia:', err.message);
        }

        // Fallback Simulasi jika backend offline
        const simTxId = `sim_${Date.now()}`;
        const fallbackUrl = `${this.frontendUrl}/checkout/${simTxId}`;
        console.log(`[KitapayClient] Menggunakan simulasi pembayaran untuk ${invoiceCode} -> ${fallbackUrl}`);
        return {
            success: true,
            isSimulation: true,
            transactionId: simTxId,
            qrString: `00020101021226680016ID.CO.KITAPAY.WWW0118936000000000000000520458125303360540${amount}5802ID5910KITAPAY6007JAKARTA6304ABCD`,
            paymentUrl: fallbackUrl,
            amount: Number(amount),
            netAmount: Number(amount),
            totalDeduction: 0,
            fee: 0,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString()
        };
    }
}

module.exports = new KitapayClient();

