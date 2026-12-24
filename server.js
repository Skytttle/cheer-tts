import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { App } from './src/app.js';
import { createWebServer } from './src/web.js';

const root = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 4747;
const address = `http://127.0.0.1:${port}`;

function openBrowser(url) {
  if (process.argv.includes('--no-open')) return;
  const [command, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

const app = new App({
  dataDir: process.env.DATA_DIR || join(root, 'data'),
  elevenBase: process.env.ELEVENLABS_BASE_URL,
  twitchUrl: process.env.TWITCH_WS_URL,
  port,
  overlayFile: port === 4747 ? join(root, 'obs-overlay.html') : '', // that file looks for the bot on 4747
});
const server = createWebServer(app, { publicDir: join(root, 'public') });

server.on('error', async (error) => {
  if (error.code !== 'EADDRINUSE') throw error;
  const other = await fetch(`${address}/api/ping`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => null);
  if (other?.app === 'cheer-tts') {
    console.log('Cheer TTS is already running. Opening the dashboard.');
    openBrowser(address);
    process.exit(0);
  }
  console.error(`Another program is using port ${port}. Close it, or set the PORT environment variable to a different number.`);
  process.exit(1);
});

// 127.0.0.1 keeps this reachable from this computer only.
server.listen(port, '127.0.0.1', () => {
  app.start();
  console.log(`
  Cheer TTS is running.

  Dashboard:    ${address}
  OBS overlay:  ${address}/overlay

  Keep this window open while you stream. Close it to stop.
`);
  openBrowser(address);
});
