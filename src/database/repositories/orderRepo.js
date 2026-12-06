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
                const { data, error } = await supabase
                    .from('bot_orders')
                    .insert(payload)
                    .select()
                    .single();
                if (data) {
                    localOrders.set(payload.invoice_code, data);
                    persistLocalOrders();
                    return data;
                }
            } catch (err) {}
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

        if (isConfigured()) {
            try {
                const { data, error } = await supabase
                    .from('bot_orders')
                    .select('*')
                    .eq('merchant_id', merchantId)
                    .order('created_at', { ascending: false })
                    .limit(limit);

                if (!error && data && data.length > 0) {
                    return data.map(d => checkOrderExpiry(d));
                }
            } catch (err) {}
        }

        const all = Array.from(localOrders.values());
        return all
            .filter(o => o.merchant_id === merchantId)
            .map(o => checkOrderExpiry(o))
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
            .slice(0, limit);
    }

    async getOrdersByCustomer(merchantId, customerPhone) {
        const cleanPhone = (customerPhone || '').replace(/\D/g, '');
        if (isConfigured()) {
            try {
                const { data } = await supabase
                    .from('bot_orders')
                    .select('*')
                    .eq('merchant_id', merchantId)
                    .ilike('customer_phone', `%${cleanPhone.slice(-8)}%`)
                    .order('created_at', { ascending: false });
                if (data && data.length > 0) return data.map(d => checkOrderExpiry(d));
            } catch (err) {}
        }

        const all = Array.from(localOrders.values());
        return all
            .filter(o => o.merchant_id === merchantId && (o.customer_phone || '').includes(cleanPhone.slice(-8)))
            .map(o => checkOrderExpiry(o))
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
