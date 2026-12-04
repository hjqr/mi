require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder,
  ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder,
  TextInputStyle, MessageFlags
} = require('discord.js');

const { DISCORD_TOKEN, CHANNEL_ID, STAFF_ROLE_ID, PORT = 3000 } = process.env;
const PREFIX = process.env.PREFIX || '+';

/* ---------- Stockage (JSON) ---------- */
const DB_FILE = path.join(__dirname, 'data.json');
let db = {};
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
const save = () => {
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
};

/* ---------- Discord ---------- */
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

const COLORS = { pending: 0xf1c40f, code_sent: 0x3498db, review: 0xe67e22, validated: 0x2ecc71, refused: 0xe74c3c };
const LABELS = {
  pending: 'À traiter : envoyer le code au participant',
  code_sent: 'Code envoyé : en attente de la saisie du participant',
  review: 'Code saisi : à vérifier',
  validated: 'Validé',
  refused: 'Refusé'
};
const btn = (id, label, style) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);

function render(e) {
  const embed = new EmbedBuilder()
    .setTitle(`Participation #${e.id.slice(0, 6)} — Snapchat+ ${e.duration} mois`)
    .setColor(COLORS[e.status])
    .addFields(
      { name: 'Snapchat', value: `\`${e.snap}\`` },
      { name: 'Téléphone', value: `\`${e.phone}\`` },
      { name: 'Statut', value: LABELS[e.status] }
    )
    .setTimestamp(e.createdAt);
  if (e.code) embed.addFields({ name: 'Code saisi', value: `\`${e.code}\`` });

  const row = new ActionRowBuilder();
  if (e.status === 'pending')
    row.addComponents(
      btn(`sent:${e.id}`, 'Code envoyé', ButtonStyle.Primary),
      btn(`refuse:${e.id}`, 'Refuser', ButtonStyle.Danger)
    );
  else if (e.status === 'code_sent')
    row.addComponents(
      btn(`code:${e.id}`, 'Saisir le code', ButtonStyle.Primary),
      btn(`refuse:${e.id}`, 'Refuser', ButtonStyle.Danger)
    );
  else if (e.status === 'review')
    row.addComponents(
      btn(`ok:${e.id}`, 'Valider', ButtonStyle.Success),
      btn(`retry:${e.id}`, 'Mauvais code', ButtonStyle.Secondary),
      btn(`refuse:${e.id}`, 'Refuser', ButtonStyle.Danger)
    );
  return { embeds: [embed], components: row.components.length ? [row] : [] };
}

async function updateMessage(e) {
  try {
    const ch = await client.channels.fetch(CHANNEL_ID);
    const msg = await ch.messages.fetch(e.msgId);
    await msg.edit(render(e));
  } catch (err) { console.error('updateMessage:', err.message); }
}

/* ---------- Validation partagée (site + commande) ---------- */
function normalizePhone(raw) {
  let p = String(raw || '').replace(/[\s.\-()]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  else if (/^0\d{9}$/.test(p)) p = '+33' + p.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}

const DURATIONS = [3, 6, 12];

function buildEntry({ snap, phone, duration }) {
  const p = normalizePhone(phone);
  const d = Number(duration);
  const s = String(snap || '').trim().replace(/^@/, '');
  if (!DURATIONS.includes(d)) return { error: 'Durée invalide (3, 6 ou 12 mois).' };
  if (!/^[a-zA-Z0-9._-]{3,30}$/.test(s)) return { error: 'Nom d’utilisateur Snapchat invalide.' };
  if (!p) return { error: 'Numéro invalide (ex : 06 12 34 56 78 ou +33612345678).' };
  if (Object.values(db).some((x) => x.phone === p && x.status !== 'refused'))
    return { error: 'Ce numéro est déjà inscrit.' };
  return {
    entry: {
      id: crypto.randomBytes(16).toString('hex'),
      phone: p, snap: s, duration: d,
      status: 'pending', code: null, createdAt: Date.now()
    }
  };
}

async function publish(entry) {
  const ch = await client.channels.fetch(CHANNEL_ID);
  const msg = await ch.send(render(entry));
  entry.msgId = msg.id;
  db[entry.id] = entry;
  save();
}

/* ---------- Boutons / modal ---------- */
client.on('interactionCreate', async (i) => {
  const deny = (content) => i.reply({ content, flags: MessageFlags.Ephemeral });

  if (i.isModalSubmit()) {
    if (STAFF_ROLE_ID && !i.member?.roles?.cache?.has(STAFF_ROLE_ID)) return deny('Réservé au staff.');
    const [, id] = i.customId.split(':');
    const e = db[id];
    if (!e) return deny('Participation introuvable.');
    if (e.status !== 'code_sent') return deny('Le code ne peut pas être saisi maintenant.');
    const code = i.fields.getTextInputValue('code').trim();
    if (!/^[A-Za-z0-9]{3,12}$/.test(code)) return deny('Code invalide (3 à 12 caractères alphanumériques).');
    e.code = code;
    e.status = 'review';
    e.handledBy = i.user.tag;
    save();
    await updateMessage(e);
    return i.reply({ content: 'Code enregistré.', flags: MessageFlags.Ephemeral });
  }

  if (!i.isButton()) return;
  const [action, id] = i.customId.split(':');

  if (STAFF_ROLE_ID && !i.member?.roles?.cache?.has(STAFF_ROLE_ID)) return deny('Réservé au staff.');
  const e = db[id];
  if (!e) return deny('Participation introuvable.');

  if (action === 'code' && e.status === 'code_sent') {
    const modal = new ModalBuilder()
      .setCustomId(`modalcode:${e.id}`)
      .setTitle('Saisie du code')
      .addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('code')
          .setLabel('Code reçu par le participant')
          .setStyle(TextInputStyle.Short)
          .setMinLength(3)
          .setMaxLength(12)
          .setRequired(true)
      ));
    return i.showModal(modal);
  }

  if (action === 'sent' && e.status === 'pending') e.status = 'code_sent';
  else if (action === 'ok' && e.status === 'review') e.status = 'validated';
  else if (action === 'retry' && e.status === 'review') { e.status = 'code_sent'; e.code = null; }
  else if (action === 'refuse' && !['validated', 'refused'].includes(e.status)) e.status = 'refused';
  else return deny('Action impossible dans l’état actuel.');

  e.handledBy = i.user.tag;
  save();
  await i.update(render(e));
});

/* ---------- Commande +verif ---------- */
client.on('messageCreate', async (msg) => {
  if (msg.author.bot || !msg.content.startsWith(PREFIX)) return;
  const [cmd, ...args] = msg.content.slice(PREFIX.length).trim().split(/\s+/);
  if (cmd.toLowerCase() !== 'verif') return;

  if (STAFF_ROLE_ID && !msg.member?.roles?.cache?.has(STAFF_ROLE_ID))
    return msg.reply('Réservé au staff.');

  if (args.length < 3)
    return msg.reply(`Usage : \`${PREFIX}verif <snapchat> <téléphone> <3|6|12>\``);

  const snap = args[0];
  const duration = args[args.length - 1];
  const phone = args.slice(1, -1).join('');

  const { entry, error } = buildEntry({ snap, phone, duration });
  if (error) return msg.reply(error);

  try {
    await publish(entry);
  } catch (err) {
    console.error(err.message);
    delete db[entry.id];
    return msg.reply('Service indisponible, réessayez plus tard.');
  }

  await msg.reply(`Participation #${entry.id.slice(0, 6)} créée.`);
});

/* ---------- API ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const limiter = (windowMin, max) => rateLimit({ windowMs: windowMin * 60 * 1000, max, standardHeaders: true, legacyHeaders: false });

app.post('/api/register', limiter(15, 5), async (req, res) => {
  const { entry, error } = buildEntry({
    snap: req.body.snap,
    phone: req.body.phone,
    duration: req.body.duration
  });
  if (error) return res.status(error.includes('déjà') ? 409 : 400).json({ error });

  try {
    await publish(entry);
  } catch (err) {
    console.error(err.message);
    delete db[entry.id];
    return res.status(502).json({ error: 'Service indisponible, réessayez plus tard.' });
  }
  res.json({ id: entry.id, status: entry.status });
});

app.post('/api/code', limiter(10, 10), async (req, res) => {
  const e = db[String(req.body.id || '')];
  const code = String(req.body.code || '').trim();
  if (!e) return res.status(404).json({ error: 'Participation introuvable.' });
  if (!/^[A-Za-z0-9]{3,12}$/.test(code)) return res.status(400).json({ error: 'Code invalide.' });
  if (e.status !== 'code_sent') return res.status(409).json({ error: 'Le code ne peut pas être saisi maintenant.' });
  e.code = code;
  e.status = 'review';
  save();
  await updateMessage(e);
  res.json({ status: e.status });
});

app.get('/api/status/:id', limiter(1, 60), (req, res) => {
  const e = db[req.params.id];
  if (!e) return res.status(404).json({ error: 'introuvable' });
  res.json({ status: e.status });
});

client.once('ready', () => console.log(`Bot connecté : ${client.user.tag}`));
client.login(DISCORD_TOKEN);
app.listen(PORT, () => console.log(`Site sur http://localhost:${PORT}`));