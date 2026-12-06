const dns = require('dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch (e) {}
try {
    const { Agent, setGlobalDispatcher } = require('undici');
    setGlobalDispatcher(new Agent({ connect: { family: 4 } }));
} catch (e) {}

const app = require('./src/server/app');
const config = require('./config');
const sessionManager = require('./src/core/sessionManager');
const messageRouter = require('./src/handlers/messageRouter');
const { KITAPAY_WHITE_LOGO } = require('./src/utils/banner');

function printBanner() {
    const cyan = '\x1b[96m';
    const bold = '\x1b[1m';
    const dim = '\x1b[90m';
    const reset = '\x1b[0m';

    console.log();
    console.log(KITAPAY_WHITE_LOGO);
    console.log();
    console.log(`  ${bold}${cyan}Welcome to KitaOrder!${reset}`);
    console.log(`  ${dim}WhatsApp Commerce Engine  •  Member of Rinz Group${reset}`);
    console.log();
}

async function bootstrap() {
    printBanner();

    const cyan = '\x1b[96m';
    const bold = '\x1b[1m';
    const dim = '\x1b[90m';
    const green = '\x1b[32m';
    const reset = '\x1b[0m';

    // 1. Hubungkan message router ke session manager
    sessionManager.setMessageHandler((merchantId, socket, messageUpsert) => {
        messageRouter.handleIncoming(merchantId, socket, messageUpsert);
    });

    // 2. Jalankan HTTP REST & Webhook Server
    const server = app.listen(config.port, () => {
        console.log(`  ${green}●${reset} ${bold}Service Online${reset} : ${cyan}http://localhost:${config.port}${reset}`);
        console.log(`  ${dim}├─${reset} Sessions   : ${dim}/api/bot/session${reset}`);
        console.log(`  ${dim}├─${reset} Products   : ${dim}/api/bot/products${reset}`);
        console.log(`  ${dim}├─${reset} Orders     : ${dim}/api/bot/orders${reset}`);
        console.log(`  ${dim}└─${reset} Webhook    : ${dim}/api/bot/webhook/kitapay${reset}\n`);
    });
    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.error(`  ❌ Port ${config.port} sudah digunakan proses lain. Hentikan proses lama terlebih dahulu.`);
            process.exit(1);
        }
        throw err;
    });

    // 3. Pulihkan sesi yang sebelumnya aktif (jika ada)
    console.log(`  ${dim}🔍 Memeriksa sesi WhatsApp tersimpan...${reset}`);
    await sessionManager.init();
    console.log(`  ${green}✓${reset} Engine siap menerima koneksi.\n`);

    // 4. Graceful Shutdown
    const shutdown = async () => {
        console.log(`\n  ${dim}🛑 Menghentikan KitaOrder Service...${reset}`);
        server.close(() => {
            console.log(`  ${dim}✓ Server HTTP ditutup.${reset}\n`);
            process.exit(0);
        });
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

bootstrap().catch(err => {
    console.error('Fatal Error saat bootstrap:', err);
    process.exit(1);
});
