'use strict';

const path = require('path');
const express = require('express');
const { makeApi } = require('./engine');

const app = express();
const engine = makeApi({ clock: () => Date.now() / 1000 });

const PORT = Number(process.env.PORT || process.env.OPSCORE_PORT || 3000);
const HOST = process.env.OPSCORE_HOST || '0.0.0.0';

app.use(express.json());

// Security headers (allow iframe embedding for AI Studio preview)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});

// Handle malformed JSON bodies cleanly
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'INVALID_JSON',
        message: 'Request body must be valid JSON.',
        details: {},
      },
    });
  }
  return next(err);
});

// Serve static assets & dashboard entry point
app.use('/static', express.static(path.join(__dirname, 'static')));
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// API router delegating to the OpsCore simulation engine
app.all('/api/*', async (req, res) => {
  try {
    const data = await engine(req.method, req.originalUrl, req.body);
    let status = 200;
    if (req.method === 'POST' && req.path === '/api/vehicles') status = 201;
    else if (req.method === 'POST' && (req.path === '/api/control/manual' || req.path === '/api/control/emergency')) {
      status = 202;
    }
    return res.status(status).json({ ok: true, data });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({
      ok: false,
      error: {
        code: err.code || 'INTERNAL_ERROR',
        message: err.message || 'Something went wrong on the server. Please try again.',
        details: err.details || {},
      },
    });
  }
});

// Fallback for non-API unknown routes
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`OpsCore simulator listening on http://${HOST}:${PORT}`);
});
