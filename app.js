const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const c = require('./lib/core');

const app = express();
app.disable('x-powered-by');
app.disable('etag');

const tp = process.env.TRUST_PROXY ?? '1';
if (tp === '0' || tp === 'false') app.set('trust proxy', false);
else {
  const n = Number(tp);
  app.set('trust proxy', Number.isInteger(n) && n > 0
    ? n
    : tp.split(',').map((s) => s.trim()).filter(Boolean));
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
      baseUri: ["'self'"],
      formAction: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'no-referrer' }
}));

app.use(express.json({ limit: '2kb' }));

app.use(express.static(path.join(__dirname, 'public'), {
  dotfiles: 'ignore',
  index: 'index.html',
  maxAge: '5m',
  setHeaders: (res, f) => { if (f.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); }
}));

app.use('/api', rateLimit({ windowMs: 60e3, max: 120, standardHeaders: true, legacyHeaders: false }));

const origins = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || !origins.length) return next();
  const o = req.get('origin');
  if (!o || origins.includes(o)) return next();
  res.status(403).json({ error: 'Origine non autorisée.', code: 'BAD_ORIGIN' });
});

app.use('/api/staff', require('./routes/staff'));
app.use('/api', require('./routes/public'));
app.use('/api', (req, res) => res.status(404).json({ error: 'Route inconnue.', code: 'NO_ROUTE' }));

app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large')
    return res.status(413).json({ error: 'Requête trop volumineuse.', code: 'TOO_LARGE' });
  if (err instanceof SyntaxError && 'body' in err)
    return res.status(400).json({ error: 'JSON invalide.', code: 'BAD_JSON' });
  console.error('api:', err.message);
  res.status(500).json({ error: 'Erreur interne.', code: 'INTERNAL' });
});

module.exports = app;