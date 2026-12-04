require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const {
  Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder,
  ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder,
  TextInputStyle, StringSelectMenuBuilder, MessageFlags
} = require('discord.js');

const { DISCORD_TOKEN, CHANNEL_ID, STAFF_ROLE_ID, PORT = 3000, HOST = '0.0.0.0' } = process.env;
const PREFIX = process.env.PREFIX || '+';

for (const k of ['DISCORD_TOKEN', 'CHANNEL_ID', 'STAFF_ROLE_ID'])
  if (!process.env[k]) { console.error(`Variable manquante : ${k}`); process.exit(1); }

const PORT_NUM = Number(PORT);
if (!Number.isInteger(PORT_NUM) || PORT_NUM < 1 || PORT_NUM > 65535) {
  console.error('PORT invalide.');
  process.exit(1);
}

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

/* ---------- Stockage (JSON) ---------- */
const DB_FILE = path.join(__dirname, 'data.json');
const MAX_ENTRIES = Number(process.env.MAX_ENTRIES || 5000);
const KEEP_REFUSED_MS = 30 * 24 * 3600 * 1000;

function loadDb() {
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('format inattendu');
    const out = {};
    for (const [id, e] of Object.entries(raw))
      if (e && typeof e === 'object' && typeof e.status === 'string') out[id] = e;
    return out;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('data.json illisible, reparti à vide :', err.message);
    return {};
  }
}

let db = loadDb();

let writeChain = Promise.resolve();
const save = () => {
  writeChain = writeChain
    .then(async () => {
      const tmp = DB_FILE + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(db), { mode: 0o600 });
      await fsp.rename(tmp, DB_FILE);
    })
    .catch((err) => console.error('save:', err.message));
  return writeChain;
};

const getEntry = (id) =>
  id && Object.prototype.hasOwnProperty.call(db, id) ? db[id] : null;

function purge() {
  const now = Date.now();
  let removed = 0;
  for (const [id, e] of Object.entries(db))
    if (e.status === 'refused' && now - (e.createdAt || 0) > KEEP_REFUSED_MS) {
      delete db[id];
      removed++;
    }
  let count = Object.keys(db).length;
  if (count > MAX_ENTRIES) {
    const sorted = Object.keys(db).sort((a, b) => (db[a].createdAt || 0) - (db[b].createdAt || 0));
    for (const id of sorted) {
      if (count <= MAX_ENTRIES) break;
      if (['refused', 'validated'].includes(db[id].status)) { delete db[id]; count--; removed++; }
    }
  }
  if (removed) { save(); console.log(`Purge : ${removed} fiche(s).`); }
}

purge();
setInterval(purge, 3600 * 1000).unref();

const logAction = (e, i, action) => {
  e.handledBy = i.user.tag;
  (e.history ||= []).push({ at: Date.now(), by: i.user.tag, action });
};

/* ---------- Discord ---------- */
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

client.on('error', (e) => console.error('client error:', e.message));

const COLORS = { pending: 0xf1c40f, code_sent: 0x3498db, review: 0xe67e22, validated: 0x2ecc71, refused: 0xe74c3c };
const LABELS = {
  pending: 'À traiter : envoyer le code au participant',
  code_sent: 'Code envoyé : en attente de la saisie du participant',
  review: 'Code saisi : à vérifier',
  validated: 'Validé',
  refused: 'Refusé'
};
const btn = (id, label, style) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);

/* ---------- Panel public ---------- */
const PANEL_ID = 'verif:panel';

function panelPayload() {
  const embed = new EmbedBuilder()
    .setTitle('Vérification Snapchat+')
    .setColor(COLORS.code_sent)
    .setDescription([
      'Clique sur **Se vérifier** et remplis le formulaire pour lancer ta demande.',
      '',
      '**Prépare :**',
      '- ton nom d’utilisateur Snapchat',
      '- ton numéro de téléphone (Orange, SFR ou Bouygues)',
      '- la durée souhaitée (3, 6 ou 12 mois)',
      '',
      'Une fiche est créée pour toi. Un membre du staff t’envoie un code à 4 chiffres, puis tu le donnes dans le salon ou tu l’enregistres depuis le site.',
      'Une seule demande par numéro de téléphone.'
    ].join('\n'));
  const row = new ActionRowBuilder().addComponents(btn(PANEL_ID, 'Se vérifier', ButtonStyle.Success));
  return { embeds: [embed], components: [row] };
}

/* ---------- Fiche de participation ---------- */
function render(e) {
  const embed = new EmbedBuilder()
    .setTitle(`Participation #${e.id.slice(0, 6)} — Snapchat+ ${e.duration} mois`)
    .setColor(COLORS[e.status])
    .addFields(
      { name: 'Snapchat', value: `\`${e.snap}\`` },
      { name: 'Téléphone', value: `\`${e.phone}\`` },
      { name: 'Opérateur', value: e.operator || 'inconnu' },
      { name: 'Statut', value: LABELS[e.status] }
    )
    .setTimestamp(e.createdAt);
  if (e.userId) embed.addFields({ name: 'Participant', value: `<@${e.userId}>` });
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

async function notify(e, text) {
  if (!e.userId) return;
  try {
    const u = await client.users.fetch(e.userId);
    await u.send(text);
  } catch {}
}

/* ---------- Opérateurs éligibles ---------- */
const OPERATORS = [
  { name: 'Orange',   ranges: [[600, 619], [680, 689], [700, 709]] },
  { name: 'SFR',      ranges: [[620, 629], [670, 679], [770, 779]] },
  { name: 'Bouygues', ranges: [[630, 639], [660, 669], [750, 759]] }
];

function operatorOf(e164) {
  const m = /^\+33([67])(\d{8})$/.exec(e164);
  if (!m) return null;
  const prefix = Number(m[1] + m[2].slice(0, 2));
  for (const op of OPERATORS)
    for (const [lo, hi] of op.ranges)
      if (prefix >= lo && prefix <= hi) return op.name;
  return null;
}

/* ---------- Validation partagée (site + Discord) ---------- */
function normalizePhone(raw) {
  let p = String(raw || '').replace(/[\s.\-()]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  else if (/^0\d{9}$/.test(p)) p = '+33' + p.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}

const DURATIONS = [3, 6, 12];
const CODE_RE = /^\d{4}$/;
const MAX_ATTEMPTS = 8;

const phoneLocks = new Set();

function buildEntry({ snap, phone, duration, userId }) {
  const p = normalizePhone(phone);
  const d = Number(duration);
  const s = String(snap || '').trim().replace(/^@/, '');
  if (!DURATIONS.includes(d)) return { error: 'Durée invalide (3, 6 ou 12 mois).' };
  if (!/^[a-zA-Z0-9._-]{3,30}$/.test(s)) return { error: 'Nom d’utilisateur Snapchat invalide.' };
  const operator = p ? operatorOf(p) : null;
  if (!operator) return { error: 'Numéro invalide.' };
  if (phoneLocks.has(p)) return { error: 'Demande déjà en cours pour ce numéro.' };
  if (Object.values(db).some((x) => x.phone === p && x.status !== 'refused'))
    return { error: 'Ce numéro est déjà inscrit.', code: 'conflict' };
  return {
    entry: {
      id: crypto.randomBytes(16).toString('hex'),
      token: crypto.randomBytes(24).toString('hex'),
      phone: p, snap: s, duration: d, operator, userId: userId || null,
      status: 'pending', code: null, attempts: 0, createdAt: Date.now()
    }
  };
}

async function publish(entry) {
  phoneLocks.add(entry.phone);
  try {
    const ch = await client.channels.fetch(CHANNEL_ID);
    const msg = await ch.send(render(entry));
    entry.msgId = msg.id;
    db[entry.id] = entry;
    save();
  } finally {
    phoneLocks.delete(entry.phone);
  }
}

/* ---------- Modals ---------- */
function verifModal() {
  return new ModalBuilder()
    .setCustomId('verif:create')
    .setTitle('Vérification Snapchat+')
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('snap')
          .setLabel('Nom d’utilisateur Snapchat')
          .setStyle(TextInputStyle.Short)
          .setMinLength(3)
          .setMaxLength(30)
          .setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('phone')
          .setLabel('Numéro de téléphone')
          .setPlaceholder('06 12 34 56 78')
          .setStyle(TextInputStyle.Short)
          .setMaxLength(20)
          .setRequired(true)
      ),
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId('duration')
          .setPlaceholder('Durée de l’abonnement')
          .addOptions(
            { label: '3 mois', value: '3' },
            { label: '6 mois', value: '6' },
            { label: '12 mois', value: '12' }
          )
      )
    );
}

function codeModal(id) {
  return new ModalBuilder()
    .setCustomId(`modalcode:${id}`)
    .setTitle('Saisie du code')
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('code')
        .setLabel('Code à 4 chiffres reçu par le participant')
        .setStyle(TextInputStyle.Short)
        .setMinLength(4)
        .setMaxLength(4)
        .setRequired(true)
    ));
}

/* ---------- Interactions ---------- */
client.on('interactionCreate', async (i) => {
  const deny = (content) => i.reply({ content, flags: MessageFlags.Ephemeral });
  const isStaff = () => !!i.member?.roles?.cache?.has(STAFF_ROLE_ID);

  /* --- Modal : nouvelle demande (participant) --- */
  if (i.isModalSubmit() && i.customId === 'verif:create') {
    const { entry, error } = buildEntry({
      snap: i.fields.getTextInputValue('snap'),
      phone: i.fields.getTextInputValue('phone'),
      duration: i.fields.getStringSelectValues('duration')[0],
      userId: i.user.id
    });
    if (error) return deny(error);

    try {
      await publish(entry);
    } catch (err) {
      console.error(err.message);
      delete db[entry.id];
      return deny('Service indisponible, réessayez plus tard.');
    }
    return i.reply({
      content: `Demande enregistrée sous **#${entry.id.slice(0, 6)}**. Garde cet identifiant, le staff va te contacter.`,
      flags: MessageFlags.Ephemeral
    });
  }

  /* --- Modal : saisie du code (staff) --- */
  if (i.isModalSubmit() && i.customId.startsWith('modalcode:')) {
    if (!isStaff()) return deny('Réservé au staff.');
    const e = getEntry(i.customId.split(':')[1]);
    if (!e) return deny('Participation introuvable.');
    if (e.status !== 'code_sent') return deny('Le code ne peut pas être saisi maintenant.');
    const code = i.fields.getTextInputValue('code').replace(/\D/g, '');
    if (!CODE_RE.test(code)) return deny('Code invalide (4 chiffres).');
    e.code = code;
    e.status = 'review';
    e.attempts = (e.attempts || 0) + 1;
    logAction(e, i, 'code_saisi');
    save();
    await updateMessage(e);
    return i.reply({ content: 'Code enregistré.', flags: MessageFlags.Ephemeral });
  }

  if (!i.isButton()) return;
  const [action, id] = i.customId.split(':');

  /* --- Bouton du panel : ouvert à tous --- */
  if (action === 'verif') return i.showModal(verifModal());

  if (!isStaff()) return deny('Réservé au staff.');
  const e = getEntry(id);
  if (!e) return deny('Participation introuvable.');

  if (action === 'code' && e.status === 'code_sent') return i.showModal(codeModal(e.id));

  if (action === 'sent' && e.status === 'pending') e.status = 'code_sent';
  else if (action === 'ok' && e.status === 'review') e.status = 'validated';
  else if (action === 'retry' && e.status === 'review') { e.status = 'code_sent'; e.code = null; }
  else if (action === 'refuse' && !['validated', 'refused'].includes(e.status)) e.status = 'refused';
  else return deny('Action impossible dans l’état actuel.');

  logAction(e, i, action);
  save();
  await i.update(render(e));

  if (e.status === 'validated')
    notify(e, `Ta participation #${e.id.slice(0, 6)} est validée. Snapchat+ ${e.duration} mois est activé.`);
  else if (e.status === 'refused')
    notify(e, `Ta participation #${e.id.slice(0, 6)} a été refusée.`);
});

/* ---------- Commande +verif (poste le panel) ---------- */
client.on('messageCreate', async (msg) => {
  if (msg.author.bot || !msg.content.startsWith(PREFIX)) return;
  const [cmd] = msg.content.slice(PREFIX.length).trim().split(/\s+/);
  if (cmd.toLowerCase() !== 'verif') return;

  if (!msg.member?.roles?.cache?.has(STAFF_ROLE_ID))
    return msg.reply('Réservé au staff.');

  await msg.channel.send(panelPayload());
  await msg.reply('Panel publié.');
});

/* ---------- API ---------- */
const app = express();
app.disable('x-powered-by');

const TRUST_PROXY = process.env.TRUST_PROXY ?? '1';
if (TRUST_PROXY === '0' || TRUST_PROXY === 'false') app.set('trust proxy', false);
else {
  const n = Number(TRUST_PROXY);
  app.set('trust proxy', Number.isInteger(n) && n > 0
    ? n
    : TRUST_PROXY.split(',').map((s) => s.trim()).filter(Boolean));
}

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      imgSrc: ["'self'", 'https://cdn.discordapp.com', 'data:'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      connectSrc: ["'self'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));

app.use(express.json({ limit: '2kb' }));
app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'ignore', index: 'index.html' }));

const limiter = (windowMin, max) => rateLimit({ windowMs: windowMin * 60 * 1000, max, standardHeaders: true, legacyHeaders: false });

app.use('/api', limiter(1, 120));

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || !ALLOWED_ORIGINS.length) return next();
  const origin = req.get('origin');
  if (!origin || ALLOWED_ORIGINS.includes(origin)) return next();
  res.status(403).json({ error: 'Origine non autorisée.' });
});

const safeEq = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

app.post('/api/register', limiter(15, 5), async (req, res) => {
  const { entry, error, code } = buildEntry({
    snap: req.body.snap,
    phone: req.body.phone,
    duration: req.body.duration
  });
  if (error) return res.status(code === 'conflict' ? 409 : 400).json({ error });

  try {
    await publish(entry);
  } catch (err) {
    console.error(err.message);
    delete db[entry.id];
    return res.status(502).json({ error: 'Service indisponible, réessayez plus tard.' });
  }
  res.json({ id: entry.id, token: entry.token, status: entry.status });
});

app.post('/api/code', limiter(10, 10), async (req, res) => {
  const e = getEntry(String(req.body.id || ''));
  if (!e) return res.status(404).json({ error: 'Participation introuvable.' });
  if (e.token && !safeEq(req.body.token, e.token))
    return res.status(403).json({ error: 'Session invalide.' });
  const code = String(req.body.code || '').replace(/\D/g, '');
  if (!CODE_RE.test(code)) return res.status(400).json({ error: 'Code invalide (4 chiffres).' });
  if (e.status !== 'code_sent') return res.status(409).json({ error: 'Le code ne peut pas être saisi maintenant.' });
  if ((e.attempts || 0) >= MAX_ATTEMPTS)
    return res.status(429).json({ error: 'Trop de tentatives, contacte le staff.' });
  e.code = code;
  e.status = 'review';
  e.attempts = (e.attempts || 0) + 1;
  save();
  await updateMessage(e);
  res.json({ status: e.status });
});

app.get('/api/status/:id', limiter(1, 60), (req, res) => {
  const e = getEntry(req.params.id);
  if (!e) return res.status(404).json({ error: 'introuvable' });
  res.json({ status: e.status });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Route inconnue.' }));

const shutdown = async (sig) => {
  console.log(`${sig} reçu, sauvegarde puis arrêt.`);
  try { await save(); } catch {}
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

client.once('ready', () => console.log(`Bot connecté : ${client.user.tag}`));
client.login(DISCORD_TOKEN);
app.listen(PORT_NUM, HOST, () => console.log(`Site sur http://${HOST}:${PORT_NUM}`));