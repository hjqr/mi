require('dotenv').config();
const c = require('./lib/core');
const app = require('./app');

for (const k of ['DISCORD_TOKEN', 'CHANNEL_ID', 'STAFF_ROLE_ID', 'STAFF_API_KEY'])
  if (!process.env[k]) { console.error(`Manquant : ${k}`); process.exit(1); }

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) { console.error('PORT invalide.'); process.exit(1); }

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

c.purge();
setInterval(c.purge, 3600e3).unref();

require('./bot')(c.client);
c.client.once('ready', () => console.log(`Bot connecté : ${c.client.user.tag}`));
c.client.login(c.DISCORD_TOKEN);

const srv = app.listen(PORT, HOST, () => console.log(`API sur http://${HOST}:${PORT}`));

const stop = async () => {
  await c.save();
  srv.close();
  try { c.client.destroy(); } catch {}
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);