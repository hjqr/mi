const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');

const PORT = 3311;
const BASE = `http://127.0.0.1:${PORT}/api`;
const KEY = 'test-key';
let proc;

const call = (p, opt = {}) =>
  fetch(BASE + p, {
    ...opt,
    headers: { 'Content-Type': 'application/json', ...(opt.headers || {}) }
  });

before(async () => {
  proc = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(PORT), STAFF_API_KEY: KEY,
           DISCORD_TOKEN: 'x', CHANNEL_ID: '1', STAFF_ROLE_ID: '2' },
    stdio: 'ignore'
  });
  for (let i = 0; i < 40; i++) {
    try { if ((await call('/health')).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('serveur injoignable');
});

after(() => proc?.kill());

test('santé', async () => {
  const res = await call('/health');
  assert.equal(res.status, 200);
});

test('validation : durée invalide', async () => {
  const res = await call('/register', {
    method: 'POST',
    body: JSON.stringify({ snap: 'abc', phone: '0612345678', duration: 5 })
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'BAD_DURATION');
});

test('validation : opérateur non éligible', async () => {
  const res = await call('/register', {
    method: 'POST',
    body: JSON.stringify({ snap: 'abc', phone: '0783123456', duration: 3 })
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'BAD_OPERATOR');
});

test('staff sans clé', async () => {
  const res = await call('/staff/entries');
  assert.equal(res.status, 401);
});

test('staff avec clé', async () => {
  const res = await call('/staff/entries', { headers: { 'X-Api-Key': KEY } });
  assert.equal(res.status, 200);
});

test('stats', async () => {
  const res = await call('/staff/stats', { headers: { 'X-Api-Key': KEY } });
  assert.equal(res.status, 200);
  assert.ok(typeof (await res.json()).total === 'number');
});

test('404 API', async () => {
  const res = await call('/nope');
  assert.equal(res.status, 404);
});