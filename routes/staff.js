const express = require('express');
const crypto = require('crypto');
const c = require('../lib/core');

const r = express.Router();
const fail = (res, s, code, msg) => res.status(s).json({ error: msg, code });

r.use((req, res, next) => {
  const given = req.get('x-api-key') || '';
  const expected = process.env.STAFF_API_KEY || '';
  if (!expected) return fail(res, 503, 'NO_KEY', 'STAFF_API_KEY non configurée.');
  const h = (v) => crypto.createHash('sha256').update(v).digest();
  if (!crypto.timingSafeEqual(h(given), h(expected)))
    return fail(res, 401, 'UNAUTHORIZED', 'Clé API invalide.');
  next();
});

const view = (e) => {
  const { token, ...rest } = e;
  return rest;
};

r.get('/entries', (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const status = req.query.status;
  const q = (req.query.q || '').toLowerCase().trim();
  const before = Number(req.query.before) || Infinity;

  let rows = c.all().filter((e) => e.createdAt < before);
  if (status) rows = rows.filter((e) => e.status === status);
  if (q) rows = rows.filter((e) =>
    e.id.startsWith(q) || e.snap.toLowerCase().includes(q) || e.phone.includes(q));

  rows.sort((a, b) => b.createdAt - a.createdAt);
  const page = rows.slice(0, limit);
  const next = rows.length > limit ? page[page.length - 1].createdAt : null;

  res.json({ items: page.map(view), next });
});

r.get('/entries/:id', (req, res) => {
  const e = c.get(req.params.id);
  if (!e) return fail(res, 404, 'NOT_FOUND', 'Participation introuvable.');
  res.json(view(e));
});

r.get('/stats', (req, res) => {
  const out = { total: 0, byStatus: {}, last24h: 0 };
  const since = Date.now() - 864e5;
  for (const e of c.all()) {
    out.total++;
    out.byStatus[e.status] = (out.byStatus[e.status] || 0) + 1;
    if (e.createdAt > since) out.last24h++;
  }
  res.json(out);
});

r.get('/export.csv', (req, res) => {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['id', 'createdAt', 'status', 'snap', 'phone', 'operator', 'duration', 'attempts']];
  for (const e of c.all().sort((a, b) => a.createdAt - b.createdAt))
    rows.push([e.id, new Date(e.createdAt).toISOString(), e.status, e.snap, e.phone,
               e.operator, e.duration, e.attempts || 0]);
  res.type('text/csv').set('Content-Disposition', 'attachment; filename="participations.csv"');
  res.send(rows.map((row) => row.map(esc).join(',')).join('\n'));
});

async function transition(req, res, from, to, extra) {
  const e = c.get(req.params.id);
  if (!e) return fail(res, 404, 'NOT_FOUND', 'Participation introuvable.');
  if (!from.includes(e.status))
    return fail(res, 409, 'BAD_STATE', `Transition impossible depuis « ${e.status} ».`);
  extra?.(e);
  e.status = to;
  c.log(e, 'api', to);
  await c.save();
  await c.syncMessage(e);
  res.json({ status: e.status });
}

r.post('/entries/:id/send-code', (req, res) =>
  transition(req, res, ['pending'], 'code_sent', (e) => c.dm(e, `Un code t’a été envoyé pour #${e.id.slice(0, 6)}.`)));

r.post('/entries/:id/validate', (req, res) =>
  transition(req, res, ['review'], 'validated', (e) => c.dm(e, `Participation #${e.id.slice(0, 6)} validée. Snapchat+ ${e.duration} mois activé.`)));

r.post('/entries/:id/retry', (req, res) =>
  transition(req, res, ['review'], 'code_sent', (e) => { e.code = null; }));

r.post('/entries/:id/refuse', (req, res) =>
  transition(req, res, ['pending', 'code_sent', 'review'], 'refused', (e) => c.dm(e, `Participation #${e.id.slice(0, 6)} refusée.`)));

r.delete('/entries/:id', async (req, res) => {
  const e = c.get(req.params.id);
  if (!e) return fail(res, 404, 'NOT_FOUND', 'Participation introuvable.');
  delete c.db[e.id];
  await c.save();
  res.status(204).end();
});

module.exports = r;