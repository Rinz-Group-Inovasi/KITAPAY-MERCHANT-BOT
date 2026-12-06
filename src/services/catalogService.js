const productRepo = require('../database/repositories/productRepo');

class CatalogService {
    async getCatalog(merchantId) {
        return await productRepo.getProductsByMerchant(merchantId);
    }

    async getProduct(merchantId, code) {
        return await productRepo.getProductByCode(merchantId, code);
    }

    formatCatalogMessage(products, storeName = 'Toko Kami') {
        if (!products || products.length === 0) {
            return `Halo kak! Saat ini belum ada produk yang tersedia di katalog ${storeName}.\n` +
                   `Silakan hubungi admin toko untuk informasi lebih lanjut ya kak 😊`;
        }

        let msg = `Daftar Produk di ${storeName}:\n\n`;

        products.forEach((p, idx) => {
            const formattedPrice = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(p.price);
            msg += `${idx + 1}. ${p.name}\n`;
            msg += `Harga: ${formattedPrice}\n`;
            if (p.description) {
                msg += `Info: ${p.description}\n`;
            }
            msg += `\n`;
        });

        msg += `Cara order mudah kak, bisa balas dengan nomor produk (misal: 1 atau 2), atau sebutkan langsung mau pesan apa ya 😊`;

        return msg.trim();
    }
}

module.exports = new CatalogService();
