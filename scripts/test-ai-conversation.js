const dns = require('dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch (e) {}

const customerFlow = require('../src/handlers/customerFlow');

// Mock socket to capture replies and presence updates
function createMockSocket() {
    const messages = [];
    const presences = [];
    return {
        messages,
        presences,
        async sendMessage(jid, content) {
            messages.push({ jid, content });
            return { key: { id: 'mock_' + Date.now() }, message: content };
        },
        async sendPresenceUpdate(type, jid) {
            presences.push({ type, jid });
        }
    };
}

async function runScenario() {
    const merchantId = '7846095c-66ce-4545-8a78-1eb5f5eb014f';
    const customerPhone = '6281299998888';
    const senderJid = `${customerPhone}@s.whatsapp.net`;
    const socket = createMockSocket();

    console.log('\n======================================================');
    console.log('🤖 SIMULASI CHAT CUSTOMER VS HUMANIZED AI BOT');
    console.log('======================================================\n');

    const dialog = [
        'halo kak, sore',
        'min ready canva pro ga?',
        'bisa bayar pake bca atau gopay?',
        'mau beli 1 dong min',
        'katalog',
        'pesan netflix 1',
        'min mau ngomong sama admin'
    ];

    for (let i = 0; i < dialog.length; i++) {
        const text = dialog[i];
        console.log(`\n💬 [Customer]: "${text}"`);

        const startIndex = socket.messages.length;
        await customerFlow.handleMessage(merchantId, socket, {
            senderJid,
            customerPhone,
            text,
            isFromMe: false,
            isMerchantAdmin: false,
            isGroup: false,
            rawMessage: { key: { remoteJid: senderJid, fromMe: false } }
        });

        const newMessages = socket.messages.slice(startIndex);
        for (const msg of newMessages) {
            if (msg.content.text) {
                console.log(`🤖 [Bot Reply]:\n${msg.content.text}\n`);
            } else if (msg.content.image && msg.content.caption) {
                console.log(`🤖 [Bot QRIS Image Sent with Caption]:\n${msg.content.caption}\n`);
            }
        }
    }

    console.log('======================================================');
    console.log('✅ SIMULASI SELESAI BERHASIL TANPA ERROR!');
    console.log('======================================================\n');
}

runScenario().catch(err => {
    console.error('Test error:', err);
    process.exit(1);
});

