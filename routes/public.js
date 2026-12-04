const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const c = require('../lib/core');

const r = express.Router();
const limit = (min, max) =>
  rateLimit({ windowMs: min * 60e3, max, standardHeaders: true, legacyHeaders: false });

const fail = (res, status, code, message) => res.status(status).json({ error: message, code });

const safeEq = (a, b) => {
  const h = (v) => crypto.createHash('sha256').update(String(v || '')).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};

function authed(req, res, next) {
  const e = c.get(String(req.body.id || req.params.id || ''));
  if (!e) return fail(res, 404, 'NOT_FOUND', 'Participation introuvable.');
  if (!e.token || !safeEq(req.body.token, e.token)) return fail(res, 403, 'BAD_TOKEN', 'Session invalide.');
  req.entry = e;
  next();
}

r.get('/health', (req, res) => res.json({
  ok: true, bot: c.client.isReady() ? 'ready' : 'connecting',
  entries: c.all().length, uptime: Math.round(process.uptime())
}));

/* Inscription — idempotente via Idempotency-Key */
r.post('/register', limit(15, 5), async (req, res) => {
  const key = req.get('idempotency-key');
  if (key) {
    const prev = c.all().find((x) => x.idemKey === key);
    if (prev) return res.status(200).json({ ...c.publicView(prev), replayed: true });
  }

  const built = c.buildEntry({
    snap: req.body.snap, phone: req.body.phone, duration: req.body.duration
  });
  if (built.error) return fail(res, 400, built.code, built.error);

  const { entry, phone } = built;
  const existing = c.activeByPhone(phone);
  if (existing)
    return res.status(409).json({
      error: 'Ce numéro est déjà inscrit.', code: 'ALREADY_REGISTERED',
      resumed: true, ...c.publicView(existing)
    });

  if (c.locks.has(phone)) return fail(res, 409, 'LOCKED', 'Demande déjà en cours pour ce numéro.');

  if (key) entry.idemKey = key;
  c.locks.add(phone);
  try {
    await c.publish(entry);
  } catch (err) {
    console.error(err.message);
    delete c.db[entry.id];
    return fail(res, 502, 'DISCORD_DOWN', 'Service indisponible, réessayez plus tard.');
  } finally {
    c.locks.delete(phone);
  }

  res.status(201).json(c.publicView(entry));
});

r.get('/session/:id', limit(1, 40), (req, res) => {
  const e = c.get(req.params.id);
  if (!e) return fail(res, 404, 'NOT_FOUND', 'Participation introuvable.');
  res.json({
    status: e.status, snap: e.snap, duration: e.duration, phone: e.phone,
    attempts: e.attempts || 0, createdAt: e.createdAt
  });
});

r.get('/status/:id', limit(1, 60), (req, res) => {
  const e = c.get(req.params.id);
  if (!e) return fail(res, 404, 'NOT_FOUND', 'introuvable');
  res.json({ status: e.status, attempts: e.attempts || 0 });
});

r.post('/code', limit(10, 12), authed, async (req, res) => {
  const e = req.entry;
  const code = String(req.body.code || '').replace(/\D/g, '');
  if (!c.CODE_RE.test(code)) return fail(res, 400, 'BAD_CODE', 'Code invalide (4 chiffres).');
  if (e.status !== 'code_sent')
    return fail(res, 409, 'BAD_STATE', 'Le code ne peut pas être saisi maintenant.');
  if ((e.attempts || 0) >= c.MAX_ATTEMPTS)
    return fail(res, 429, 'TOO_MANY', 'Trop de tentatives, contacte le staff.');

  e.code = code;
  e.status = 'review';
  e.attempts = (e.attempts || 0) + 1;
  c.log(e, 'site', 'code_saisi');
  await c.save();
  await c.syncMessage(e);
  res.json({ status: e.status });
});

const NUDGE_MS = 2 * 60e3;

r.post('/nudge', limit(10, 8), authed, async (req, res) => {
  const e = req.entry;
  if (!['pending', 'code_sent'].includes(e.status))
    return fail(res, 409, 'BAD_STATE', 'Rien à relancer dans cet état.');

  const now = Date.now();
  if (e.lastNudge && now - e.lastNudge < NUDGE_MS) {
    const wait = Math.ceil((NUDGE_MS - (now - e.lastNudge)) / 1000);
    return fail(res, 429, 'COOLDOWN', `Relance déjà envoyée, réessaie dans ${wait} s.`);
  }

  e.lastNudge = now;
  c.log(e, 'site', 'relance');
  await c.save();

  const mins = Math.max(1, Math.round((now - e.createdAt) / 60000));
  await c.channelNote(`⏳ <@&${c.STAFF_ROLE_ID}> — la participation **#${e.id.slice(0, 6)}** attend depuis ${mins} min.`);

  res.json({ ok: true });
});

r.post('/cancel', limit(10, 10), authed, async (req, res) => {
  const e = req.entry;
  if (c.isClosed(e.status)) return fail(res, 409, 'BAD_STATE', 'Demande déjà clôturée.');
  e.status = 'cancelled';
  e.code = null;
  c.log(e, 'site', 'annulation');
  await c.save();
  await c.syncMessage(e);
  res.json({ status: e.status });
});

module.exports = r;