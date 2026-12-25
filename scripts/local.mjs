#!/usr/bin/env node
// Run the whole SignalDesk on this computer: dashboard, worker, database, backups, automations and
// the scheduler that keeps them moving.
//
//   npm run local            build if needed, then start
//   npm run local -- --build rebuild first
//   npm run local -- --reset start with an empty local database (asks nothing; deletes local data)
//
// What it does:
//  1. Makes sure the site and worker are built (site/worker.js and dist/assets/).
//  2. Creates or reads .dev.vars (git-ignored): a local dashboard password and a scheduler key.
//  3. Starts `wrangler dev` with wrangler.local.jsonc (local SQLite D1 + local R2 folder).
//  4. Waits for /api/health, then calls /api/cron every 60 seconds so background sync, alerts,
//     daily backups and due automations run just like they do on a server.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const flags = new Set(process.argv.slice(2));
const PORT = Number(process.env.PORT || 8787);
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${PORT}`;
const DEV_VARS = join(root, '.dev.vars');
const LOCAL_STATE = join(root, '.wrangler', 'state');
const WRANGLER = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const TICK_MS = 60_000;
const FIRST_TICK_MS = 4_000;

if (flags.has('--help') || flags.has('-h')) {
  console.log(`Usage: npm run local [-- --build] [-- --reset]

  --build   rebuild the dashboard and worker first (npm run build)
  --reset   delete the local database and files before starting (.wrangler/state)
  PORT=8788 set another port (default 8787)

The first run writes a random dashboard password and scheduler key into .dev.vars.
Open the printed address and sign in with the printed password.`);
  process.exit(0);
}

const say = (msg = '') => console.log(msg);

if (!existsSync(WRANGLER)) {
  console.error('Dependencies are not installed yet. Run `npm install` first, then `npm run local` again.');
  process.exit(1);
}

// 1. Build when missing or asked. (The build moves dist/index.html into the worker file on purpose.)
const built = existsSync(join(root, 'site', 'worker.js')) && existsSync(join(root, 'dist', 'assets'));
if (flags.has('--build') || !built) {
  say(built ? 'Building the dashboard and worker…' : 'First run: building the dashboard and worker…');
  // Windows runs npm through npm.cmd; with a shell both platforms work.
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npm, ['run', 'build'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  if (res.status !== 0) {
    console.error('The build failed. Fix the error above, then run `npm run local` again.');
    process.exit(res.status || 1);
  }
}

// 2. Local secrets. Never printed anywhere except this terminal.
if (flags.has('--reset')) {
  rmSync(LOCAL_STATE, { recursive: true, force: true });
  say('Local data cleared (.wrangler/state). You start with an empty desk.');
}

function readVars(file) {
  const vars = {};
  if (!existsSync(file)) return vars;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    vars[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return vars;
}

const vars = readVars(DEV_VARS);
let changed = false;
let fresh = !existsSync(DEV_VARS);
if (!vars.OWNER_TOKEN) {
  vars.OWNER_TOKEN = randomBytes(9).toString('base64url');
  changed = true;
}
if (!vars.CRON_KEY) {
  vars.CRON_KEY = randomBytes(12).toString('base64url');
  changed = true;
}
if (changed) {
  const keep = existsSync(DEV_VARS)
    ? readFileSync(DEV_VARS, 'utf8')
        .split(/\r?\n/)
        .filter((l) => !/^\s*(OWNER_TOKEN|CRON_KEY)\s*=/.test(l))
        .join('\n')
        .replace(/\s+$/, '')
    : '';
  const header = '# Local secrets for `npm run local` (git-ignored, never commit).\n# Add other keys for local testing below, for example GEMINI_API_KEY=...\n';
  writeFileSync(DEV_VARS, `${header}OWNER_TOKEN=${vars.OWNER_TOKEN}\nCRON_KEY=${vars.CRON_KEY}\n${keep ? `\n${keep}\n` : ''}`, 'utf8');
  if (fresh) say('Created .dev.vars with a local dashboard password and scheduler key (git-ignored).');
}
const ownerToken = vars.OWNER_TOKEN;
const cronKey = vars.CRON_KEY;

// 3. Start wrangler dev.
say(`Starting SignalDesk on ${BASE} (local database, local files)…`);
const child = spawn(process.execPath, [WRANGLER, 'dev', '--config', 'wrangler.local.jsonc', '--port', String(PORT), '--ip', HOST], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
});

let stopping = false;
let timer = null;
let exited = false;
let ready = false;

const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  if (timer) clearInterval(timer);
  try {
    child.kill();
  } catch {
    // Already gone.
  }
  process.exit(code);
};
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

child.on('exit', (code) => {
  exited = true;
  if (stopping) return;
  if (!ready) console.error(`\nThe local server stopped before it was ready (exit ${code ?? '?'}). Is port ${PORT} already in use? Try: PORT=${PORT + 1} npm run local`);
  stop(code ?? 1);
});

async function waitForHealth() {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (exited) return false;
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

// 4. Scheduler: one cron call per minute. Same work as the deployed site's external scheduler.
let lastNote = '';
let ticks = 0;
let ticking = false;
async function tick() {
  // A slow run must not stack another cron call on top of it.
  if (stopping || ticking) return;
  ticking = true;
  ticks++;
  try {
    const res = await fetch(`${BASE}/api/cron`, {
      method: 'POST',
      headers: { 'x-cron-key': cronKey },
      signal: AbortSignal.timeout(110_000),
    });
    const data = await res.json().catch(() => null);
    const r = data && data.result;
    const bits = [];
    if (!data) bits.push(`HTTP ${res.status}`);
    else if (data.error) bits.push(`cron error: ${data.error}`);
    else {
      if (r) bits.push(r.polled ? `${r.newPosts} new item${r.newPosts === 1 ? '' : 's'}` : 'checks current');
      const auto = data.automations || {};
      if (auto.ran > 0) bits.push(`${auto.ran} automation${auto.ran === 1 ? '' : 's'} ran`);
      if (r && r.errors && r.errors.length) bits.push(`errors: ${r.errors.join(' | ')}`);
      if (data.ok === false && !(r && r.errors && r.errors.length)) bits.push('sync answered with errors');
    }
    const note = bits.join(' · ') || 'ok';
    if (note !== lastNote || ticks % 10 === 0) {
      say(`[schedule ${new Date().toLocaleTimeString()}] ${note}`);
      lastNote = note;
    }
  } catch (e) {
    if (!stopping) {
      const note = `could not reach ${BASE} (${e && e.name === 'TimeoutError' ? 'timeout' : 'is the server up?'}); will retry`;
      if (note !== lastNote) say(`[schedule] ${note}`);
      lastNote = note;
    }
  } finally {
    ticking = false;
  }
}

const ok = await waitForHealth();
if (!ok) {
  console.error(`SignalDesk did not answer on ${BASE} within 90 seconds.`);
  stop(1);
} else {
  ready = true;
  say('');
  say('────────────────────────────────────────────────────────────');
  say('  SignalDesk is running on this computer');
  say('');
  say(`  Open:       ${BASE}`);
  say(`  Password:   ${ownerToken}`);
  say('  Sign-in:    the page asks for this password (also stored in .dev.vars)');
  say('  Data:       .wrangler/state (local SQLite + local files; --reset starts clean)');
  say('  AI:         Settings → AI models. Add a local OpenAI-compatible server,');
  say('              for example Ollama at http://localhost:11434/v1 (no key needed).');
  say('  Scheduler:  this script calls /api/cron every minute, so background checks,');
  say('              price alerts, daily backups and due automations run here too.');
  say('  Stop:       Ctrl+C');
  say('────────────────────────────────────────────────────────────');
  say('');
  timer = setInterval(() => void tick(), TICK_MS);
  setTimeout(() => void tick(), FIRST_TICK_MS);
}
