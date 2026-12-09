const { supabase, isConfigured } = require('../supabase');
const { loadJson, saveJson } = require('../localStore');

const PRODUCTS_FILE = 'bot_products.json';
// Muat data lokal dari disk saat startup
const initialProducts = loadJson(PRODUCTS_FILE, {});
const localProducts = new Map(Object.entries(initialProducts)); // merchantId -> Array of products

function persistLocalProducts() {
    const obj = {};
    for (const [mId, prods] of localProducts.entries()) {
        obj[mId] = prods;
    }
    saveJson(PRODUCTS_FILE, obj);
}

class ProductRepository {
    async getProductsByMerchant(merchantId) {
        if (isConfigured()) {
            try {
                const { data, error } = await supabase
                    .from('bot_products')
                    .select('*')
                    .eq('merchant_id', merchantId)
                    .eq('is_active', true)
                    .order('created_at', { ascending: false });

                if (error) {
                    console.error('[ProductRepo] Error getProductsByMerchant:', error.message);
                } else if (data && data.length > 0) {
                    return data;
                }
            } catch (err) {
                console.warn('[ProductRepo] Jaringan ke Supabase timeout / fetch failed:', err.message);
            }
        }
        return localProducts.get(merchantId) || [];
    }

    async getProductByCode(merchantId, code) {
        if (!code) return null;
        const cleanCode = code.trim().toUpperCase();
        if (isConfigured()) {
            try {
                const { data, error } = await supabase
                    .from('bot_products')
                    .select('*')
                    .eq('merchant_id', merchantId)
                    .ilike('code', cleanCode)
                    .eq('is_active', true)
                    .order('created_at', { ascending: false })
                    .limit(1);

                if (error) {
                    console.error('[ProductRepo] Error getProductByCode:', error.message);
                } else if (data && data.length > 0) {
                    return data[0];
                }
            } catch (err) {}
        }

        const list = localProducts.get(merchantId) || [];
        return list.find(p => p.code.toUpperCase() === cleanCode && p.is_active !== false) || null;
    }

    async upsertProduct(merchantId, productData) {
        const payload = {
            merchant_id: merchantId,
            code: productData.code.trim().toUpperCase(),
            name: productData.name,
            description: productData.description || '',
            price: Number(productData.price),
            type: productData.type || 'digital', // 'digital', 'physical', 'service'
            stock: parseInt(productData.stock || 0, 10),
            digital_payload: productData.digital_payload || null,
            image_url: productData.image_url || null,
            is_active: productData.is_active !== undefined ? productData.is_active : true,
            updated_at: new Date().toISOString()
        };

        if (isConfigured()) {
            try {
                const { data, error } = await supabase
                    .from('bot_products')
                    .upsert(payload, { onConflict: 'merchant_id, code' })
                    .select()
                    .single();
                if (error) {
                    console.error('[ProductRepo] Error upsertProduct:', error.message);
                } else if (data) {
                    return data;
                }
            } catch (err) {
                console.warn('[ProductRepo] Timeout / fetch failed ke Supabase saat upsertProduct, fallback lokal:', err.message);
            }
        }

        let list = localProducts.get(merchantId) || [];
        const idx = list.findIndex(p => p.code.toUpperCase() === payload.code);
        if (idx >= 0) {
            list[idx] = { ...list[idx], ...payload };
        } else {
            payload.id = 'prod_' + Date.now();
            payload.created_at = new Date().toISOString();
            list.push(payload);
        }
        localProducts.set(merchantId, list);
        persistLocalProducts();
        return payload;
    }

    async deleteProduct(merchantId, productId, productCode) {
        const cleanId = String(productId || '').trim();
        const cleanCode = String(productCode || '').trim();

        if (isConfigured()) {
            try {
                const isUuid = cleanId.length === 36 && cleanId.includes('-');
                let query = supabase
                    .from('bot_products')
                    .update({ is_active: false })
                    .eq('merchant_id', merchantId);

                if (isUuid) {
                    query = query.eq('id', cleanId);
                } else {
                    query = query.ilike('code', cleanCode || cleanId);
                }

                const { error } = await query;
                if (error) {
                    console.error('[ProductRepo] Error deleteProduct:', error.message);
                }
            } catch (e) {
                console.warn('[ProductRepo] Timeout / fetch failed saat deleteProduct:', e.message);
            }
        }

        const list = localProducts.get(merchantId) || [];
        const targetLower = cleanId.toLowerCase();
        const codeLower = cleanCode.toLowerCase();
        localProducts.set(
            merchantId,
            list.filter((p) => {
                const pId = String(p.id || '').toLowerCase();
                const pCode = String(p.code || '').toLowerCase();
                return pId !== targetLower && pCode !== targetLower && (!codeLower || pCode !== codeLower);
            })
        );
        persistLocalProducts();
        return true;
    }

    async decrementStock(merchantId, productCode, qty) {
        const prod = await this.getProductByCode(merchantId, productCode);
        if (!prod) return false;

        const newStock = Math.max(0, prod.stock - qty);
        if (isConfigured()) {
            try {
                await supabase
                    .from('bot_products')
                    .update({ stock: newStock, updated_at: new Date().toISOString() })
                    .eq('id', prod.id);
            } catch (e) {}
        }

        prod.stock = newStock;
        let list = localProducts.get(merchantId) || [];
        const idx = list.findIndex(p => p.code.toUpperCase() === productCode.toUpperCase());
        if (idx >= 0) {
            list[idx].stock = newStock;
            persistLocalProducts();
        }
        return true;
    }
}

module.exports = new ProductRepository();
