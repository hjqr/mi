require('dotenv').config();
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const {
  Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder,
  ButtonBuilder, ButtonStyle
} = require('discord.js');

const { DISCORD_TOKEN, CHANNEL_ID, STAFF_ROLE_ID } = process.env;
const DB_FILE = path.join(__dirname, '..', 'data.json');
const MAX_ENTRIES = Number(process.env.MAX_ENTRIES || 5000);
const KEEP_CLOSED_MS = 30 * 24 * 3600 * 1000;
const STALE_MS = 48 * 3600 * 1000;

const OPEN = ['pending', 'code_sent', 'review'];
const CLOSED = ['refused', 'validated', 'cancelled'];
const isOpen = (s) => OPEN.includes(s);
const isClosed = (s) => CLOSED.includes(s);

/* ---------- Store ---------- */
function loadDb() {
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('format');
    const out = {};
    for (const [id, e] of Object.entries(raw))
      if (e && typeof e === 'object' && typeof e.status === 'string') out[id] = e;
    return out;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('data.json illisible :', err.message);
    return {};
  }
}

const db = loadDb();

let chain = Promise.resolve();
const save = () => {
  chain = chain
    .then(async () => {
      const tmp = DB_FILE + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(db), { mode: 0o600 });
      await fsp.rename(tmp, DB_FILE);
    })
    .catch((e) => console.error('save:', e.message));
  return chain;
};

const get = (id) => (id && Object.hasOwn(db, id) ? db[id] : null);
const all = () => Object.values(db);
const activeByPhone = (p) => all().find((x) => x.phone === p && isOpen(x.status)) || null;
const locks = new Set();

function purge() {
  const now = Date.now();
  let n = 0;
  for (const [id, e] of Object.entries(db)) {
    const age = now - (e.createdAt || 0);
    if (isClosed(e.status) && age > KEEP_CLOSED_MS) { delete db[id]; n++; }
    else if (isOpen(e.status) && age > STALE_MS) { e.status = 'refused'; e.reason = 'expiré'; n++; }
  }
  let count = Object.keys(db).length;
  if (count > MAX_ENTRIES) {
    for (const id of Object.keys(db).sort((a, b) => db[a].createdAt - db[b].createdAt)) {
      if (count <= MAX_ENTRIES) break;
      if (isClosed(db[id].status)) { delete db[id]; count--; n++; }
    }
  }
  if (n) { save(); console.log(`Purge : ${n}`); }
}

/* ---------- Validation ---------- */
const OPERATORS = [
  { name: 'Orange',   ranges: [[600, 619], [680, 689], [700, 709]] },
  { name: 'SFR',      ranges: [[620, 629], [670, 679], [770, 779]] },
  { name: 'Bouygues', ranges: [[630, 639], [660, 669], [750, 759]] }
];

const CODE_RE = /^\d{4}$/;
const SNAP_RE = /^[a-zA-Z0-9._-]{3,30}$/;
const DURATIONS = [3, 6, 12];
const MAX_ATTEMPTS = 8;

function normalizePhone(raw) {
  let p = String(raw || '').replace(/[\s.\-()]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  else if (/^0\d{9}$/.test(p)) p = '+33' + p.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}

function operatorOf(e164) {
  const m = /^\+33([67])(\d{8})$/.exec(e164);
  if (!m) return null;
  const prefix = Number(m[1] + m[2].slice(0, 2));
  for (const op of OPERATORS)
    for (const [lo, hi] of op.ranges)
      if (prefix >= lo && prefix <= hi) return op.name;
  return null;
}

function buildEntry({ snap, phone, duration, userId }) {
  const p = normalizePhone(phone);
  const d = Number(duration);
  const s = String(snap || '').trim().replace(/^@+/, '');
  if (!DURATIONS.includes(d)) return { code: 'BAD_DURATION', error: 'Durée invalide (3, 6 ou 12 mois).' };
  if (!SNAP_RE.test(s)) return { code: 'BAD_SNAP', error: 'Pseudo invalide (3 à 30 caractères, . _ - autorisés).' };
  if (!p) return { code: 'BAD_PHONE', error: 'Numéro de téléphone invalide.' };
  const operator = operatorOf(p);
  if (!operator) return { code: 'BAD_OPERATOR', error: 'Numéro non éligible. Orange, SFR ou Bouygues uniquement.' };

  return {
    phone: p,
    entry: {
      id: crypto.randomBytes(16).toString('hex'),
      token: crypto.randomBytes(24).toString('hex'),
      phone: p, snap: s, duration: d, operator,
      userId: userId || null, status: 'pending',
      code: null, attempts: 0, createdAt: Date.now()
    }
  };
}

const log = (e, actor, action) => {
  e.handledBy = actor;
  (e.history ||= []).push({ at: Date.now(), by: actor, action });
};

const publicView = (e) => ({
  id: e.id, token: e.token, status: e.status,
  snap: e.snap, duration: e.duration, phone: e.phone
});

/* ---------- Discord ---------- */
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});
client.on('error', (e) => console.error('client:', e.message));

const COLORS = {
  pending: 0xf1c40f, code_sent: 0x3498db, review: 0xe67e22,
  validated: 0x2ecc71, refused: 0xe74c3c, cancelled: 0x95a5a6
};
const LABELS = {
  pending: 'À traiter : envoyer le code',
  code_sent: 'Code envoyé : attente du participant',
  review: 'Code saisi : à vérifier',
  validated: 'Validé',
  refused: 'Refusé',
  cancelled: 'Annulé par le participant'
};

const btn = (id, label, style) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);

function render(e) {
  const embed = new EmbedBuilder()
    .setTitle(`Participation #${e.id.slice(0, 6)} — Snapchat+ ${e.duration} mois`)
    .setColor(COLORS[e.status] ?? 0x95a5a6)
    .addFields(
      { name: 'Snapchat', value: `\`${e.snap}\`` },
      { name: 'Téléphone', value: `\`${e.phone}\`` },
      { name: 'Opérateur', value: e.operator || 'inconnu' },
      { name: 'Statut', value: LABELS[e.status] ?? e.status }
    )
    .setTimestamp(e.createdAt);
  if (e.userId) embed.addFields({ name: 'Participant', value: `<@${e.userId}>` });
  if (e.code) embed.addFields({ name: 'Code saisi', value: `\`${e.code}\`` });
  if (e.attempts) embed.addFields({ name: 'Tentatives', value: String(e.attempts), inline: true });

  const row = new ActionRowBuilder();
  if (e.status === 'pending')
    row.addComponents(btn(`sent:${e.id}`, 'Code envoyé', ButtonStyle.Primary), btn(`refuse:${e.id}`, 'Refuser', ButtonStyle.Danger));
  else if (e.status === 'code_sent')
    row.addComponents(btn(`code:${e.id}`, 'Saisir le code', ButtonStyle.Primary), btn(`refuse:${e.id}`, 'Refuser', ButtonStyle.Danger));
  else if (e.status === 'review')
    row.addComponents(
      btn(`ok:${e.id}`, 'Valider', ButtonStyle.Success),
      btn(`retry:${e.id}`, 'Mauvais code', ButtonStyle.Secondary),
      btn(`refuse:${e.id}`, 'Refuser', ButtonStyle.Danger)
    );
  return { embeds: [embed], components: row.components.length ? [row] : [] };
}

async function publish(entry) {
  const ch = await client.channels.fetch(CHANNEL_ID);
  const msg = await ch.send(render(entry));
  entry.msgId = msg.id;
  db[entry.id] = entry;
  await save();
}

async function syncMessage(e) {
  if (!e.msgId || !client.isReady()) return;
  try {
    const ch = await client.channels.fetch(CHANNEL_ID);
    const msg = await ch.messages.fetch(e.msgId);
    await msg.edit(render(e));
  } catch (err) { console.error('sync:', err.message); }
}

async function dm(e, text) {
  if (!e.userId || !client.isReady()) return;
  try {
    const u = await client.users.fetch(e.userId);
    await u.send(text);
  } catch {}
}

async function channelNote(text) {
  if (!client.isReady()) return;
  try {
    const ch = await client.channels.fetch(CHANNEL_ID);
    await ch.send(text);
  } catch (err) { console.error('note:', err.message); }
}

module.exports = {
  db, get, all, save, purge, locks, activeByPhone, isOpen, isClosed,
  buildEntry, normalizePhone, operatorOf, log, publicView,
  CODE_RE, SNAP_RE, DURATIONS, MAX_ATTEMPTS,
  client, render, publish, syncMessage, dm, channelNote, LABELS, COLORS, btn,
  DISCORD_TOKEN, CHANNEL_ID, STAFF_ROLE_ID
};