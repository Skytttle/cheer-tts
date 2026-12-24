// The local web server behind the dashboard and the OBS overlay.

import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import { extname, join } from 'node:path';
import { UserError } from './app.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};
const PAGES = { '/': 'dashboard.html', '/overlay': 'overlay.html' };
const csp = (more = '') => `default-src 'self'; style-src 'self' 'unsafe-inline'${more}; img-src 'self' data:${more}; font-src 'self' data:${more}; frame-ancestors 'self'`;
const HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': csp(),
};
// The streamer's own CSS may use web fonts and pictures, so only the overlay may load them.
const OVERLAY_HEADERS = { 'content-security-policy': csp(' https:') };
const MAX_JSON = 256 * 1024;
const MAX_FILE = 10 * 1024 * 1024;

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    request.on('end', () =>
      size > limit ? reject(new UserError(`That file is too big. The limit is ${Math.round(limit / 1024 / 1024)} MB.`)) : resolve(Buffer.concat(chunks)),
    );
    request.on('error', reject);
  });
}

function sendJson(response, status, body) {
  response.writeHead(status, { ...HEADERS, 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function sendFile(response, file, headers = {}) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return sendJson(response, 404, { error: 'Not found' });
  response.writeHead(200, {
    ...HEADERS,
    ...headers,
    'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
    'content-length': info.size,
    'cache-control': 'no-cache',
  });
  createReadStream(file).pipe(response);
}

/** Changes whenever the pages do, so tabs and OBS sources left open during an update know to reload. */
function versionOf(folder) {
  const hash = createHash('sha256');
  for (const name of readdirSync(folder).sort()) hash.update(name).update(readFileSync(join(folder, name)));
  return hash.digest('hex').slice(0, 12);
}

export function createWebServer(app, { publicDir }) {
  app.pageVersion = versionOf(publicDir);

  async function handle(request, response) {
    // Only answer to our own address, and only take commands from our own pages. Without this,
    // any website open in the streamer's browser could control the bot.
    const host = request.headers.host ?? '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return sendJson(response, 403, { error: 'Forbidden' });
    const { origin } = request.headers;
    if (request.method !== 'GET' && origin && origin !== `http://${host}`) return sendJson(response, 403, { error: 'Forbidden' });

    const url = new URL(request.url, `http://${host}`);
    const { pathname } = url;

    if (request.method === 'GET') {
      if (pathname === '/api/ping') return sendJson(response, 200, { app: 'cheer-tts' });
      if (pathname === '/api/events') return openEvents(request, response, url);
      if (pathname.startsWith('/audio/')) {
        const audio = app.audioFor(pathname.slice(7));
        if (!audio) return sendJson(response, 404, { error: 'Not found' });
        response.writeHead(200, { ...HEADERS, 'content-type': audio.toString('latin1', 0, 4) === 'RIFF' ? 'audio/wav' : 'audio/mpeg', 'content-length': audio.length, 'cache-control': 'no-store' });
        return response.end(audio);
      }
      const file = pathname.match(/^\/files\/([\w-]+\.(?:png|gif|webp|jpg|mp3|wav|ogg))$/);
      if (file) return sendFile(response, join(app.fileDir, file[1]));
      if (Object.hasOwn(PAGES, pathname)) return sendFile(response, join(publicDir, PAGES[pathname]), pathname === '/overlay' ? OVERLAY_HEADERS : {});
      if (/^\/[\w-]+\.(js|css|svg)$/.test(pathname)) return sendFile(response, join(publicDir, pathname.slice(1)));
      return sendJson(response, 404, { error: 'Not found' });
    }
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });

    if (pathname === '/api/upload') {
      // These types force browsers to ask permission first, which other sites won't get.
      if (!/^(image|audio)\//.test(request.headers['content-type'] ?? '')) return sendJson(response, 415, { error: 'Use an image or a sound file.' });
      const { searchParams } = url;
      const to = { sound: 'sound', voice: 'voice' }[searchParams.get('to')] ?? 'image';
      app.saveFile({ to, voiceId: Number(searchParams.get('voice')), ms: Number(searchParams.get('ms')) }, await readBody(request, MAX_FILE));
      return sendJson(response, 200, { ok: true });
    }
    if (!/^application\/json\b/.test(request.headers['content-type'] ?? '')) return sendJson(response, 415, { error: 'Expected JSON' });
    let body;
    try {
      body = JSON.parse(await readBody(request, MAX_JSON));
    } catch (error) {
      if (error instanceof UserError) throw error;
      return sendJson(response, 400, { error: 'Bad JSON' });
    }
    if (pathname === '/api/ready') app.setClientReady(body.clientId, Boolean(body.ready));
    else if (pathname === '/api/playback') app.playback(body.clientId, body);
    else if (pathname === '/api/action' && Object.hasOwn(app.actions, body.type)) await app.actions[body.type](body);
    else return sendJson(response, 404, { error: 'Not found' });
    return sendJson(response, 200, { ok: true });
  }

  function openEvents(request, response, url) {
    const id = url.searchParams.get('client') ?? '';
    const role = url.searchParams.get('role') === 'overlay' ? 'overlay' : 'dashboard';
    if (!/^[\w-]{8,64}$/.test(id)) return sendJson(response, 400, { error: 'Bad client' });
    response.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    const send = (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const heartbeat = setInterval(() => response.write(': hi\n\n'), 15_000);
    app.addClient(id, role, send);
    const mine = app.clients.get(id);
    response.on('close', () => {
      clearInterval(heartbeat);
      if (app.clients.get(id) === mine) app.removeClient(id); // ignore if the page already reconnected
    });
  }

  return http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (!(error instanceof UserError)) console.error(error);
      if (response.headersSent) return response.destroy();
      sendJson(response, error instanceof UserError ? 400 : 500, {
        error: error instanceof UserError ? error.message : 'Something went wrong. Check the Cheer TTS window for details.',
      });
    });
  });
}
