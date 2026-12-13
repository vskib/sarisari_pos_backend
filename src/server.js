import 'dotenv/config';
import { loadConfig } from './config.js';
import { createSupabaseDeps } from './supabase.js';
import { createMailer } from './mailer.js';
import { createApp } from './app.js';

const config = loadConfig();
const { db, auth, photos } = createSupabaseDeps(config);
const mailer = createMailer(config);
if (!mailer) console.warn('SMTP_HOST is not set: owners will not be emailed when a cashier starts selling.');
const app = createApp({ config, db, auth, photos, mailer });

const server = app.listen(config.port, () => {
  console.log(`API listening on port ${config.port} (${config.env}); allowed origins: ${config.corsOrigins.join(', ')}`);
});
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e?.message ?? e));
