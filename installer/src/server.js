// A small local web server. It listens on 127.0.0.1 only, and every API call
// must carry the one-time token printed in the URL, so other websites open in
// the same browser cannot drive it.

import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import * as aws from './aws.js';

const PAGE = fileURLToPath(new URL('../public/index.html', import.meta.url));
const FONT = fileURLToPath(new URL('../public/fonts/jetbrains-mono.woff2', import.meta.url));

export function createServer({ token = randomBytes(24).toString('base64url'), api = aws } = {}) {
  const tokenBuf = Buffer.from(token);
  let port = 0;

  const send = (res, code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

  const okHost = (req) => {
    const h = req.headers.host || '';
    return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
  };
  const okToken = (req) => {
    const t = Buffer.from(String(req.headers['x-mat-token'] || ''));
    return t.length === tokenBuf.length && timingSafeEqual(t, tokenBuf);
  };

  const readJson = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(new Error('Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('Bad JSON')); }
    });
    req.on('error', reject);
  });

  const routes = {
    'GET /api/profiles': async () => api.listProfiles(),
    'POST /api/connect': async (b) => api.whoAmI(api.checkTarget(b)),
    'POST /api/preflight': async (b) => {
      const v = api.validate(b.params);
      return api.preflight(api.checkTarget(b), v.params.BedrockModel, `${v.params.InstanceClass}.${v.params.InstanceSize}`);
    },
    'POST /api/launch': async (b) => {
      const target = api.checkTarget(b);
      const v = api.validate(b.params);
      if (!v.ok) return { status: 400, body: { error: 'Some settings need fixing.', fields: v.errors } };
      const pre = await api.preflight(target, v.params.BedrockModel, `${v.params.InstanceClass}.${v.params.InstanceSize}`);
      if (!pre.ready) return { status: 409, body: { error: 'The account checks found a problem. Fix it and check again.', checks: pre.checks } };
      return api.launch(target, v.params, { keepOnFailure: Boolean(b.keepOnFailure) });
    },
    'POST /api/status': async (b) => api.status(api.checkTarget(b)),
    'POST /api/logs': async (b) => api.logs(api.checkTarget(b), typeof b.next === 'string' && b.next.length < 2048 ? b.next : null),
    'POST /api/models': async (b) => api.listModels(api.checkTarget(b)),
    'POST /api/alternatives': async (b) => api.alternatives(api.checkTarget(b), b.kind === 'builder' ? 'builder' : 'server', String(b.type || '')),
    'POST /api/decide': async (b) => api.decide(api.checkTarget(b), b.kind === 'builder' ? 'builder' : 'server', String(b.choice || '')),
    'POST /api/remove-builder': async (b) => api.removeBuilder(api.checkTarget(b)),
  };

  const server = http.createServer(async (req, res) => {
    if (!okHost(req)) return send(res, 421, { error: 'Wrong host' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, await readFile(PAGE, 'utf8'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/fonts/jetbrains-mono.woff2') {
      res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      return res.end(await readFile(FONT));
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(res, 404, { error: 'Not found' });
    if (!okToken(req)) return send(res, 403, { error: 'This page is out of date. Open the link the installer printed in your terminal.' });
    let body = {};
    try {
      if (req.method === 'POST') body = await readJson(req);
      const out = await route(body);
      if (out && out.status && out.body) return send(res, out.status, out.body);
      return send(res, 200, out);
    } catch (e) {
      return send(res, 400, { error: api.explain(e, body?.profile) });
    }
  });

  return {
    server,
    token,
    listen: (p = 0, host = '127.0.0.1') => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, host, () => {
        port = server.address().port;
        resolve({ port, url: `http://127.0.0.1:${port}/#t=${token}` });
      });
    }),
    close: () => new Promise((r) => server.close(r)),
  };
}
