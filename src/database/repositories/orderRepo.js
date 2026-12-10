const { supabase, isConfigured } = require('../supabase');
const { loadJson, saveJson } = require('../localStore');

const ORDERS_FILE = 'bot_orders.json';
const initialOrders = loadJson(ORDERS_FILE, {});
const localOrders = new Map(Object.entries(initialOrders)); // invoiceCode -> order

const EXPIRATION_WINDOW_MS = 60 * 60 * 1000; // 60 menit batas kadaluwarsa

function checkOrderExpiry(order) {
    if (!order) return order;
    if (order.status === 'UNPAID') {
        const createdAt = new Date(order.created_at).getTime();
        if (!isNaN(createdAt) && Date.now() - createdAt > EXPIRATION_WINDOW_MS) {
            order.status = 'EXPIRED';
            order.updated_at = new Date().toISOString();
        }
    }
    return order;
}

function persistLocalOrders() {
    const obj = {};
    for (const [inv, ord] of localOrders.entries()) {
        obj[inv] = ord;
    }
    saveJson(ORDERS_FILE, obj);
}

class OrderRepository {
    async createOrder(orderData) {
        const payload = {
            merchant_id: orderData.merchant_id,
            invoice_code: orderData.invoice_code,
            customer_phone: orderData.customer_phone,
            customer_name: orderData.customer_name || 'Pelanggan',
            shipping_address: orderData.shipping_address || null,
            order_notes: orderData.order_notes || null,
            items: orderData.items, // Array [{ product_id, code, name, price, qty, type, subtotal }]
            total_amount: Number(orderData.total_amount),
            status: orderData.status || 'UNPAID',
            payment_method: orderData.payment_method || 'QRIS',
            kitapay_transaction_id: orderData.kitapay_transaction_id || null,
            qr_string: orderData.qr_string || null,
            digital_delivered: false,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        };

        if (isConfigured()) {
            try {
                // > Hilangkan qr_string karena kolom tidak ada di tabel bot_orders Supabase
                const { qr_string: _ignoredQr, ...supabasePayload } = payload;
                const { data, error } = await supabase
                    .from('bot_orders')
                    .insert(supabasePayload)
                    .select()
                    .single();
                if (error) {
                    console.error('[OrderRepo] Error createOrder:', error.message);
                } else if (data) {
                    const merged = payload.qr_string ? { ...data, qr_string: payload.qr_string } : data;
                    localOrders.set(payload.invoice_code, merged);
                    persistLocalOrders();
                    return merged;
                }
            } catch (err) {
                console.warn('[OrderRepo] Exception createOrder:', err.message);
            }
        }

        payload.id = 'ord_' + Date.now();
        localOrders.set(payload.invoice_code, payload);
        persistLocalOrders();
        return payload;
    }

    async getOrderByInvoice(invoiceCode) {
        if (!invoiceCode) return null;
        const cleanInvoice = invoiceCode.trim().toUpperCase();
        if (isConfigured()) {
            try {
                const { data } = await supabase
                    .from('bot_orders')
                    .select('*')
                    .eq('invoice_code', cleanInvoice)
                    .single();
                if (data) {
                    const checked = checkOrderExpiry(data);
                    if (checked.status === 'EXPIRED' && data.status !== 'EXPIRED') {
                        supabase.from('bot_orders').update({ status: 'EXPIRED', updated_at: checked.updated_at }).eq('invoice_code', cleanInvoice).catch(() => {});
                    }
                    return checked;
                }
            } catch (err) {}
        }
        const local = localOrders.get(cleanInvoice);
        if (local) {
            const checked = checkOrderExpiry(local);
            if (checked.status === 'EXPIRED') {
                persistLocalOrders();
            }
            return checked;
        }
        return null;
    }

    async getOrdersByMerchant(merchantId, limit = 50) {
        let localChanged = false;
        for (const [inv, ord] of localOrders.entries()) {
            if (ord.merchant_id === merchantId && ord.status === 'UNPAID') {
                const prev = ord.status;
                checkOrderExpiry(ord);
                if (ord.status !== prev) {
                    localChanged = true;
                    if (isConfigured()) {
                        supabase.from('bot_orders').update({ status: 'EXPIRED', updated_at: ord.updated_at }).eq('invoice_code', inv).catch(() => {});
                    }
                }
            }
        }
        if (localChanged) {
            persistLocalOrders();
        }

        const mergedByInvoice = new Map();
        for (const ord of localOrders.values()) {
            if (ord.merchant_id === merchantId) {
                mergedByInvoice.set(ord.invoice_code, checkOrderExpiry(ord));
            }
        }

        if (isConfigured()) {
            try {
                const { data, error } = await supabase
                    .from('bot_orders')
                    .select('*')
                    .eq('merchant_id', merchantId)
                    .order('created_at', { ascending: false })
                    .limit(limit);

                if (error) {
                    console.error('[OrderRepo] Error getOrdersByMerchant:', error.message);
                } else if (Array.isArray(data)) {
                    for (const row of data) {
                        mergedByInvoice.set(row.invoice_code, checkOrderExpiry(row));
                    }
                }
            } catch (err) {
                console.warn('[OrderRepo] Exception getOrdersByMerchant:', err.message);
            }
        }

        return Array.from(mergedByInvoice.values())
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
            .slice(0, limit);
    }

    async getOrdersByCustomer(merchantId, customerPhone) {
        const cleanPhone = (customerPhone || '').replace(/\D/g, '');
        const mergedByInvoice = new Map();
        for (const ord of localOrders.values()) {
            if (ord.merchant_id === merchantId && (ord.customer_phone || '').includes(cleanPhone.slice(-8))) {
                mergedByInvoice.set(ord.invoice_code, checkOrderExpiry(ord));
            }
        }

        if (isConfigured()) {
            try {
                const { data, error } = await supabase
                    .from('bot_orders')
                    .select('*')
                    .eq('merchant_id', merchantId)
                    .ilike('customer_phone', `%${cleanPhone.slice(-8)}%`)
                    .order('created_at', { ascending: false });
                if (error) {
                    console.error('[OrderRepo] Error getOrdersByCustomer:', error.message);
                } else if (Array.isArray(data)) {
                    for (const row of data) {
                        mergedByInvoice.set(row.invoice_code, checkOrderExpiry(row));
                    }
                }
            } catch (err) {}
        }

        return Array.from(mergedByInvoice.values())
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    }

    async updateOrder(invoiceCode, updates = {}) {
        const cleanInvoice = invoiceCode.trim().toUpperCase();
        const updatePayload = {
            ...updates,
            updated_at: new Date().toISOString()
        };

        if (isConfigured()) {
            try {
                const { qr_string: _ignoredQr, ...supabaseUpdatePayload } = updatePayload;
                const { data, error } = await supabase
                    .from('bot_orders')
                    .update(supabaseUpdatePayload)
                    .eq('invoice_code', cleanInvoice)
                    .select()
                    .single();
                if (error) {
                    console.error('[OrderRepo] Error updateOrder:', error.message);
                } else if (data) {
                    localOrders.set(cleanInvoice, data);
                    persistLocalOrders();
                    return data;
                }
            } catch (err) {}
        }

        const order = localOrders.get(cleanInvoice);
        if (order) {
            const updated = { ...order, ...updatePayload };
            localOrders.set(cleanInvoice, updated);
            persistLocalOrders();
            return updated;
        }
        return null;
    }

    async deleteOrder(invoiceCode) {
        const cleanInvoice = invoiceCode.trim().toUpperCase();
        if (isConfigured()) {
            try {
                await supabase
                    .from('bot_orders')
                    .delete()
                    .eq('invoice_code', cleanInvoice);
            } catch (err) {}
        }
        localOrders.delete(cleanInvoice);
        persistLocalOrders();
        return true;
    }

    async updateOrderStatus(invoiceCode, status, extra = {}) {
        const cleanInvoice = invoiceCode.trim().toUpperCase();
        const updatePayload = {
            status,
            ...extra,
            updated_at: new Date().toISOString()
        };

        if (status === 'PAID' && !updatePayload.paid_at) {
            updatePayload.paid_at = new Date().toISOString();
        }

        if (isConfigured()) {
            try {
                const { data } = await supabase
                    .from('bot_orders')
                    .update(updatePayload)
                    .eq('invoice_code', cleanInvoice)
                    .select()
                    .single();
                if (data) {
                    localOrders.set(cleanInvoice, data);
                    persistLocalOrders();
                    return data;
                }
            } catch (err) {}
        }

        const order = localOrders.get(cleanInvoice);
        if (order) {
            const updated = { ...order, ...updatePayload };
            localOrders.set(cleanInvoice, updated);
            persistLocalOrders();
            return updated;
        }
        return null;
    }
}

module.exports = new OrderRepository();
