/**
 * Helper ekstraksi pintar Nama Pelanggan dan Instruksi/Alamat/Catatan
 * dari pesan natural WhatsApp pembeli.
 */
function extractCustomerNameAndDetails(text, productType = 'general') {
    let raw = (text || '').trim();
    if (!raw) return { name: 'Pelanggan', details: '' };

    // 1. Cek email jika ada
    const emailMatch = raw.match(/[\w.-]+@[\w.-]+\.[a-zA-Z]{2,}/);
    let email = emailMatch ? emailMatch[0] : null;

    // 2. Bersihkan conversational filler di depan (misal: "boleh deh atas nama...", "oke min an...", dll)
    let withoutFiller = raw.replace(/^(?:(?:boleh|mau|pesan|beli|order|ambil|oke|ok|siap|iya|ya|min|kak|admin|tolong|dong|deh|gas|gass)\s+)+/i, '').trim();

    // 3. Bersihkan prefix formal seperti 'atas nama', 'nama saya', 'an', dll baik di awal maupun di tengah kalimat pembuka
    const midPrefixMatch = withoutFiller.match(/^(?:.*?\b)?(?:atas\s*nama|a\.?n\.?|nama\s*(?:saya)?|pemesan)\s*[:=]?\s*(.*)$/i);
    let withoutPrefix = midPrefixMatch ? midPrefixMatch[1].trim() : withoutFiller;

    // Jika ada email, pisahkan sementara dari name candidate
    let textToParse = withoutPrefix;
    if (email) {
        textToParse = textToParse.replace(email, '').replace(/\b(?:email|mail)\s*[:=]?\s*/i, '').trim();
    }

    let name = '';
    let details = '';

    // 4. Cek pemisah eksplisit: koma, titik dua, baris baru, strip
    if (textToParse.includes(',') || textToParse.includes('\n') || textToParse.includes(' - ') || textToParse.includes(':')) {
        const parts = textToParse.split(/[\n,:]|\s+-\s+/);
        name = parts[0].trim();
        details = parts.slice(1).join(' ').trim();
    } else {
        // Cek pemisah kata kunci transisi
        const transitionMatch = textToParse.match(/^([a-zA-Z\s'.]{2,30}?)\s+(?:,|;|\s+)?\b(alamat|jl\.?|jalan|rt|rw|kecamatan|kota|konsep|brief|desain|logo|catatan|instruksi|saya|mau|pengen|ingin|tolong|buatkan|buat)\b\s*(.*)$/i);
        if (transitionMatch) {
            name = transitionMatch[1].trim();
            details = (transitionMatch[2] + ' ' + transitionMatch[3]).trim();
        } else {
            // Jika tidak ada pemisah kata kunci, cek apakah kalimat panjang (> 4 kata)
            const words = textToParse.split(/\s+/).filter(Boolean);
            if (words.length <= 4) {
                name = textToParse;
                details = '';
            } else {
                // Nama wajarnya 1-3 kata di awal
                name = words.slice(0, 3).join(' ');
                details = words.slice(3).join(' ');
            }
        }
    }

    // Bersihkan nama dari tanda baca sisa
    name = name.replace(/[^\w\s'.]/g, '').trim() || 'Pelanggan';

    // Jika ada email dan details belum mencakup email
    if (email) {
        if (!details) {
            details = email;
        } else if (!details.includes(email)) {
            details = `${details} (${email})`;
        }
    }

    return { name, details: details.trim() };
}

/**
 * Mendeteksi apakah pembeli sedang melakukan revisi/koreksi nama pada pesanan
 * yang sebelumnya sudah dibuat atau sedang diproses.
 */
function detectNameRevision(text) {
    const raw = (text || '').trim();
    if (!raw) return null;

    // Pola 1: 'atas namanya salah kak, harusnya Laksmana' / 'salah nama kak, harusnya Laksmana'
    const match1 = raw.match(/\b(?:salah|ralat|revisi|ganti|bukan|keliru)\b.*?\b(?:harusnya|jadi|menjadi|nama(?:nya)?\s*saya|nama yang benar)\b\s*([a-zA-Z\s'.]{2,30})/i);
    if (match1) return match1[1].replace(/[^\w\s'.]/g, '').trim();

    // Pola 2: 'nama(nya) salah kak, harusnya Laksmana'
    const match2 = raw.match(/\b(?:nama(?:nya)?\s*(?:salah|keliru|bukan)).*?\b(?:harusnya|jadi|menjadi|nama saya)\s*([a-zA-Z\s'.]{2,30})/i);
    if (match2) return match2[1].replace(/[^\w\s'.]/g, '').trim();

    // Pola 3: 'ganti/revisi nama jadi Laksmana'
    const match3 = raw.match(/\b(?:ganti|revisi|ubah|ralat)\s+nama\s*(?:pemesan|penerima|saya)?\s*(?:menjadi|ke|jadi)?\s*([a-zA-Z\s'.]{2,30})/i);
    if (match3) return match3[1].replace(/[^\w\s'.]/g, '').trim();

    // Pola 4: 'atas nama Laksmana bukan [X]' / 'bukan [X] tapi Laksmana'
    const match4 = raw.match(/\bbukan\s+[a-zA-Z\s'.]+\s+tapi\s+([a-zA-Z\s'.]{2,30})/i);
    if (match4) return match4[1].replace(/[^\w\s'.]/g, '').trim();

    return null;
}

module.exports = {
    extractCustomerNameAndDetails,
    detectNameRevision
};
