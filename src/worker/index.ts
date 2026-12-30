import { createFreebuffAuth, isSameOriginRequest, type FreebuffAuth, type FreebuffUser } from '@freebuff/auth';
import type { AppState } from '../lib/types';
import type { Env, ExecutionContext } from './env';
import {
  ActionError,
  addDeskChannel,
  applyManagementSignal,
  approveSignal,
  buildState,
  cancelPositionManual,
  closePositionManual,
  disableLive,
  editPositionManual,
  enableLive,
  ignoreSignal,
  ingestSimulatedPosts,
  resetPaperAccount,
  setPaperBalance,
  runAiReviewForSignal,
  removeDeskChannel,
  runBackgroundSync,
  runSync,
  setDeskChannelEnabled,
  updateSettings,
  addDeskTerminal,
  removeDeskTerminal,
  setDeskTerminalEnabled,
  testDeskTerminal,
  addDeskTool,
  removeDeskTool,
  setDeskToolEnabled,
  testDeskTool,
  botsAction,
  handleTerminalWebhookRequest,
  bumpAnalytics,
  createBackup,
  getLatestBackup,
  authConfigured,
  buildMemberState,
  countMemberAction,
  joinDesk,
  leaveDesk,
  loadMember,
  memberApply,
  memberCancelOrder,
  memberClose,
  memberEdit,
  memberFollow,
  memberIgnore,
  memberReset,
  setMemberBalance,
  signupStatus,
  updateMemberSettings,
  updatePeople,
  disableMemberLive,
  enableMemberLive,
  openManualTrade,
  removeUserAiKey,
  removeUserExchangeKeys,
  saveUserAiKey,
  saveUserExchangeKeys,
  agentOn,
  askAgent,
  clearChat,
  loadChat,
  listAutomations,
  createAutomation,
  updateAutomation,
  deleteAutomation,
  listAgentRuns,
  runAutomationNow,
  runDueAutomations,
  updateAlerts,
  updateBoard,
  OWNER_ID,
} from './core';
import { addCustomModel, removeCustomModel } from './ai';
import { getExchangeInfo, venueLabel } from './exchange/registry';
import { ensureSchema, getJsonMeta, loadSettings, setMeta } from './db';
import {
  SESSION_COOKIE,
  clearSessionCookie,
  createSessionToken,
  parseCookies,
  sessionCookie,
  cronKeyConfigured,
  cronKeyMatches,
  timingSafeEqual,
  verifySessionToken,
} from './auth';
import { fetchTelegramImage, normalizeImageUrl } from './telegram';

// Replaced at build time by scripts/build-worker.mjs with the contents of dist/index.html.
// The HTML shell is not shipped as a static asset, so the asset layer cannot leak it at /.
declare const __INDEX_HTML__: string;

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });
}

/** "$2,500" or "$2,500.50" for messages. */
function balanceText(n: number): string {
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    throw new ActionError('Request body is not valid JSON');
  }
}

function isHttps(url: URL): boolean {
  return url.protocol === 'https:';
}

/** Local development hosts may run without OWNER_TOKEN. Deployed hosts must fail closed. */
function isLocalRequest(request: Request): boolean {
  try {
    const host = new URL(request.url).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** Accepts the dashboard session cookie or the x-owner-token header (for scripts). */
async function isAuthed(request: Request, env: Env): Promise<boolean> {
  const ownerToken = env.OWNER_TOKEN;
  // Fail closed on a deployed site without a password. Localhost stays open for local use.
  if (!ownerToken) return isLocalRequest(request);
  const header = request.headers.get('x-owner-token') || '';
  if (header && timingSafeEqual(header, ownerToken)) return true;
  const cookie = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE];
  if (cookie && (await verifySessionToken(ownerToken, cookie))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Password login (sets an HttpOnly session cookie, valid 180 days with "remember me")
// ---------------------------------------------------------------------------

const LOGIN_MAX_FAILS = 6;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

interface LoginFail {
  count: number;
  first: number;
  until: number;
}

async function handleLogin(request: Request, env: Env, url: URL): Promise<Response> {
  const ownerToken = env.OWNER_TOKEN;
  if (!ownerToken) {
    if (isLocalRequest(request)) return json({ ok: true });
    return json({ error: 'OWNER_TOKEN is not set on this site. Add it in Sites → Secrets, then deploy again.' }, 503);
  }
  await ensureSchema(env.DB);
  const body = await readJson(request);
  const password = typeof body.password === 'string' ? body.password : '';
  const remember = body.remember !== false;
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const key = `login_fail:${await sha256Hex(ip)}`;
  const now = Date.now();
  const fail = await getJsonMeta<LoginFail>(env, key);
  if (fail && fail.until > now) {
    const mins = Math.max(1, Math.ceil((fail.until - now) / 60_000));
    return json({ error: `Too many wrong passwords. Try again in ${mins} minute${mins === 1 ? '' : 's'}.` }, 429);
  }
  if (password && timingSafeEqual(password, ownerToken)) {
    if (fail) await env.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(key).run();
    const token = await createSessionToken(ownerToken);
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(token, { remember, secure: isHttps(url) }) });
  }
  const next: LoginFail = fail && now - fail.first < LOGIN_WINDOW_MS ? { ...fail, count: fail.count + 1 } : { count: 1, first: now, until: 0 };
  if (next.count >= LOGIN_MAX_FAILS) next.until = now + LOGIN_WINDOW_MS;
  await setMeta(env, key, JSON.stringify(next));
  return json({ error: 'Wrong password' }, 401);
}

// ---------------------------------------------------------------------------
// Background sync endpoint for external schedulers (GitHub Actions, cron-job.org, Cloudflare cron...)
// Open only when CRON_KEY and/or CRON_KEY_2 is set. Send a key in the x-cron-key header or in the
// path: /api/cron/<key>. The second key lets a backup scheduler run independently of the first one.
// ---------------------------------------------------------------------------

async function handleCron(request: Request, env: Env, path: string): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'POST') return json({ error: 'not_found' }, 404);
  const keys = [env.CRON_KEY, env.CRON_KEY_2];
  if (!cronKeyConfigured(keys)) return json({ error: 'not_found' }, 404);
  const fromHeader = request.headers.get('x-cron-key') || '';
  const fromPath = path.startsWith('/api/cron/') ? path.slice('/api/cron/'.length) : '';
  const candidate = fromHeader || fromPath;
  if (!cronKeyMatches(candidate, keys)) return json({ error: 'invalid cron key' }, 401);
  const result = await runBackgroundSync(env);
  // Automations run after the sync. A problem here never fails the sync answer.
  const automations = await runDueAutomations(env).catch(() => ({ ran: 0, ok: 0 }));
  const ok = result.errors.length === 0;
  // A failing sync answers 503 so scheduler logs show the failure; the JSON still holds details.
  return json({ ok, result, automations }, ok ? 200 : 503);
}

// ---------------------------------------------------------------------------
// Telegram CDN image proxy (keeps the browser away from third-party hotlinks)
// ---------------------------------------------------------------------------

async function handleImage(url: URL): Promise<Response> {
  const normalized = normalizeImageUrl(url.searchParams.get('u') || '');
  if (!normalized) return json({ error: 'Only Telegram CDN image URLs are allowed' }, 400);
  try {
    const img = await fetchTelegramImage(normalized, 8 * 1024 * 1024);
    const body = new Uint8Array(img.bytes.length);
    body.set(img.bytes);
    return new Response(body.buffer, {
      status: 200,
      headers: {
        'content-type': img.mime,
        'content-length': String(img.bytes.length),
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      },
    });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : 'Image fetch failed' }, 502);
  }
}

// ---------------------------------------------------------------------------
// Members: people who signed in with Freebuff. This is a closed list of routes. Anything that is not
// here (Kraken, channels, terminals, AI models, backups, people) stays with the owner.
// ---------------------------------------------------------------------------

let authCache: { key: string; auth: FreebuffAuth } | null = null;

function authFor(env: Env): FreebuffAuth | null {
  if (!authConfigured(env)) return null;
  const key = `${env.FREEBUFF_CLIENT_ID} ${env.APP_ORIGIN} ${env.FREEBUFF_ISSUER ?? ''}`;
  if (authCache?.key !== key) {
    authCache = { key, auth: createFreebuffAuth({ clientId: env.FREEBUFF_CLIENT_ID as string, baseUrl: env.APP_ORIGIN as string, issuer: env.FREEBUFF_ISSUER || undefined, scopes: ['openid', 'profile'] }) };
  }
  return authCache.auth;
}

/** Chat with the desk agent. `userId` and `state` decide whose desk it can see. */
async function handleAgent(request: Request, env: Env, method: string, userId: string, state: () => Promise<AppState>): Promise<Response> {
  if (method === 'GET') return json(await loadChat(env, userId));
  if (method !== 'POST') return json({ error: 'not_found' }, 404);
  const body = await readJson(request);
  if (body.action === 'clear') {
    await clearChat(env, userId);
    return json({ ok: true });
  }
  return json(await askAgent(env, userId, body, state));
}

/** Automations of one desk. `userId` decides whose automations are listed or changed. */
async function handleAutomations(request: Request, env: Env, method: string, userId: string, state: () => Promise<AppState>): Promise<Response> {
  if (method === 'GET') return json({ automations: await listAutomations(env, userId), runs: await listAgentRuns(env, userId) });
  if (method !== 'POST') return json({ error: 'not_found' }, 404);
  const body = await readJson(request);
  const action = String(body.action || '');
  const id = Number(body.id);
  const answer = async (extra: Record<string, unknown> = {}) =>
    json({ ok: true, ...extra, automations: await listAutomations(env, userId), runs: await listAgentRuns(env, userId), state: await state() });
  if (action === 'create') {
    const saved = await createAutomation(env, userId, body);
    return answer({ message: `Automation "${saved.name}" added` });
  }
  if (action === 'update') {
    const saved = await updateAutomation(env, userId, id, body);
    return answer({ message: `Automation "${saved.name}" saved` });
  }
  if (action === 'delete') {
    await deleteAutomation(env, userId, id);
    return answer({ message: 'Automation deleted' });
  }
  if (action === 'run') {
    const run = await runAutomationNow(env, userId, id, { manual: true });
    const ok = run.status !== 'error';
    const message = run.status === 'error' ? `Automation failed: ${run.summary}` : run.status === 'skipped' ? run.summary : `${run.title}: ${run.summary}`;
    return answer({ ok, message });
  }
  return json({ error: 'Send {"action":"create"|"update"|"delete"|"run", ...}' }, 400);
}

async function handleMemberApi(request: Request, env: Env, url: URL, path: string, method: string, user: FreebuffUser): Promise<Response> {
  if (method !== 'GET' && !isSameOriginRequest(request, env.APP_ORIGIN as string)) return json({ error: 'This request came from another site' }, 403);

  if (path === '/api/join' && method === 'POST') await joinDesk(env, user, await readJson(request));
  const member = await loadMember(env, user.sub);
  if (!member) return json({ error: 'join', name: user.name ?? '', signup: await signupStatus(env) }, 403);
  const state = async () => buildMemberState(env, (await loadMember(env, user.sub)) ?? member);
  const done = async (extra: Record<string, unknown> = {}) => json({ ok: true, ...extra, state: await state() });

  if (path === '/api/join' && method === 'POST') return done();
  if (path === '/api/image' && method === 'GET') return handleImage(url);
  if ((path === '/api/state' && method === 'GET') || (path === '/api/sync' && method === 'POST')) {
    // Reads the channels only when a read is due. A member cannot force one.
    await runSync(env, { background: true }).catch(() => undefined);
    return path === '/api/state' ? json(await state()) : done();
  }
  if (path === '/api/agent') return handleAgent(request, env, method, member.user_id, state);
  if (path === '/api/automations') {
    if (method === 'POST') {
      // When the owner has switched the agent off, members cannot add, change or run automations.
      if (!(await agentOn(env, member.user_id))) throw new ActionError('The owner of this site has switched the agent off.', 403);
      // Automations are a normal member change; "Run now" counts as one too.
      await countMemberAction(env, member);
    }
    return handleAutomations(request, env, method, member.user_id, state);
  }
  if (method !== 'POST') return json({ error: 'not_found' }, 404);
  if (path === '/api/analytics/view') return json({ ok: true });

  const pos = path.match(/^\/api\/positions\/(\d+)\/(close|edit|cancel)$/);
  const sig = path.match(/^\/api\/signals\/(\d+)\/(follow|ignore|apply)$/);
  const memberPost = ['/api/settings', '/api/alerts', '/api/board', '/api/bots', '/api/paper/reset', '/api/paper/balance', '/api/account/delete', '/api/keys', '/api/trade', '/api/live/enable', '/api/live/disable'];
  if (!pos && !sig && !memberPost.includes(path)) return json({ error: 'not_found' }, 404);
  const body = await readJson(request);
  // Leaving is always possible, also after the daily limit.
  if (path !== '/api/account/delete') await countMemberAction(env, member);

  if (path === '/api/settings') await updateMemberSettings(env, member, body);
  else if (path === '/api/alerts') await updateAlerts(env, member.user_id, body);
  else if (path === '/api/board') await updateBoard(env, member.user_id, body);
  else if (path === '/api/bots') {
    const r = await botsAction(env, member.user_id, body);
    if (!r.ok) return json({ ok: false, error: r.message, message: r.message, state: await state() });
    return done({ message: r.message, ...(r.id !== undefined ? { id: r.id } : {}) });
  }
  else if (path === '/api/paper/reset') {
    if (body.confirm !== 'RESET') return json({ error: 'Type RESET to start over' }, 400);
    await memberReset(env, member);
  } else if (path === '/api/paper/balance') {
    // Changing the practice balance starts the practice account again with the chosen amount.
    const next = await setMemberBalance(env, member, body.amount, { reset: body.reset !== false });
    return done({ message: `Practice balance set to ${balanceText(next.starting_equity)}` });
  } else if (path === '/api/account/delete') {
    if (body.confirm !== 'DELETE') return json({ error: 'Type DELETE to remove your account' }, 400);
    await leaveDesk(env, member);
    return json({ ok: true });
  } else if (path === '/api/keys') {
    // Bring your own keys: the member's own AI key and their own exchange API key for the site's venue.
    // Secrets are encrypted before storage and never come back in the state.
    const action = String(body.action || '');
    const label = venueLabel(env);
    if (action === 'ai_save') {
      await saveUserAiKey(env, member.user_id, body);
      return done({ message: 'AI key saved. Your agent and automations will use it.' });
    } else if (action === 'ai_remove') {
      await removeUserAiKey(env, member.user_id);
      return done({ message: 'AI key removed.' });
    } else if (action === 'exchange_save') {
      await saveUserExchangeKeys(env, member.user_id, body);
      return done({ message: `${label} keys checked and saved. You can now turn on live trading and copy trades.` });
    } else if (action === 'exchange_remove') {
      await removeUserExchangeKeys(env, member.user_id);
      return done({ message: `${label} keys removed. Your desk is back on paper.` });
    }
    return json({ error: 'Send {"action":"ai_save"|"ai_remove"|"exchange_save"|"exchange_remove", ...}' }, 400);
  } else if (path === '/api/trade') {
    // Manual ticket: market or limit, long or short, paper or live with the member's own keys.
    const res = await openManualTrade(env, member.user_id, body);
    return done({ message: res.message, id: res.id });
  } else if (path === '/api/live/enable') {
    // Members turn live mode on with THEIR OWN keys; the owner's keys are never used.
    await enableMemberLive(env, member, body.confirmTradeOnly);
    return done({ message: `Live trading is on. Trades go to your own ${venueLabel(env)} account.` });
  } else if (path === '/api/live/disable') {
    await disableMemberLive(env, member);
    return done({ message: 'Back on paper. Open live positions are not changed.' });
  } else if (pos) {
    const id = Number(pos[1]);
    if (pos[2] === 'close') await memberClose(env, member, id, body.percent);
    else if (pos[2] === 'edit') await memberEdit(env, member, id, { stopLoss: body.stopLoss, takeProfits: body.takeProfits });
    else await memberCancelOrder(env, member, id);
  } else if (sig) {
    const id = Number(sig[1]);
    if (sig[2] === 'follow') await memberFollow(env, member, id);
    else if (sig[2] === 'ignore') await memberIgnore(env, member, id);
    else await memberApply(env, member, id, String(body.action || ''), body.percent);
  }
  return done();
}

async function handleApi(request: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method.toUpperCase();
  try {
    if (path === '/api/health' && method === 'GET') return json({ ok: true });
    if (path === '/api/login' && method === 'POST') return await handleLogin(request, env, url);
    if (path === '/api/logout' && method === 'POST') return json({ ok: true }, 200, { 'set-cookie': clearSessionCookie(isHttps(url)) });
    if (path === '/api/cron' || path.startsWith('/api/cron/')) return await handleCron(request, env, path);

    // Public memecoin terminal webhook. Authenticated by the per-connection secret, not the
    // dashboard password, so a terminal or script can post calls without owner access.
    if (path === '/api/terminal/webhook') {
      if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      await ensureSchema(env.DB);
      return json(await handleTerminalWebhookRequest(env, request));
    }

    if (!(await isAuthed(request, env))) {
      const auth = authFor(env);
      const user = auth ? await auth.getUser(request) : null;
      if (auth) await ensureSchema(env.DB);
      if (user) return await handleMemberApi(request, env, url, path, method, user);
      return json({ error: 'locked', message: 'Sign in first', signup: auth ? await signupStatus(env) : 'off' }, 401);
    }

    await ensureSchema(env.DB);

    if (method === 'GET' && path === '/api/image') return await handleImage(url);
    if (method === 'GET' && path === '/api/state') {
      // Self-driving: every state read runs a sync when one is due (default poll interval 120s).
      await runSync(env);
      return json(await buildState(env));
    }
    if (method === 'GET' && path === '/api/backups/latest') {
      const backup = await getLatestBackup(env);
      const filename = backup.key.split('/').pop() || 'signaldeck-backup.json';
      return new Response(backup.body, {
        status: 200,
        headers: {
          ...JSON_HEADERS,
          'content-disposition': `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
        },
      });
    }
    if (path === '/api/agent') return await handleAgent(request, env, method, OWNER_ID, () => buildState(env));
    if (path === '/api/automations') return await handleAutomations(request, env, method, OWNER_ID, () => buildState(env));
    if (method !== 'POST') return json({ error: 'not_found' }, 404);

    // Writes in live mode need the password set, because live mode can move real funds.
    const tokenSet = !!env.OWNER_TOKEN;
    const settings = await loadSettings(env);
    if (settings.mode === 'live' && !tokenSet && path !== '/api/live/disable') {
      return json({ error: 'Live mode writes need the OWNER_TOKEN secret. Disable live mode or set the secret.' }, 403);
    }

    if (path === '/api/dev/ingest') {
      // Local test hook only. Not available unless DEV_SIMULATE=1 is set in the environment.
      if (env.DEV_SIMULATE !== '1') return json({ error: 'not_found' }, 404);
      const body = await readJson(request);
      const posts = Array.isArray(body.posts)
        ? (body.posts as Array<{ messageId: number; text: string; postedAt?: string; replyToMessageId?: number | null; images?: string[] }>)
        : [];
      if (posts.length === 0) return json({ error: 'Send {"posts":[{messageId, text, replyToMessageId?, images?}]}' }, 400);
      const result = await ingestSimulatedPosts(env, posts);
      return json({ ok: true, result, state: await buildState(env) });
    }
    if (path === '/api/sync') {
      const result = await runSync(env, { force: true });
      return json({ ok: true, result, state: await buildState(env) });
    }
    if (path === '/api/background/run') {
      // Owner-triggered background check from the dashboard. Same work as /api/cron, without a scheduler key.
      const result = await runBackgroundSync(env);
      const automations = await runDueAutomations(env).catch(() => ({ ran: 0, ok: 0 }));
      const ok = result.errors.length === 0;
      const base = ok
        ? result.polled
          ? `Background sync ok: ${result.newPosts} new item${result.newPosts === 1 ? '' : 's'}`
          : 'Background sync ok: checks are already current'
        : `Background sync finished with errors: ${result.errors.join(' | ')}`;
      const message = automations.ran > 0 ? `${base}. Automations ran: ${automations.ran}` : base;
      return json({ ok, result, automations, message, state: await buildState(env) });
    }
    if (path === '/api/settings') {
      const body = await readJson(request);
      await updateSettings(env, body);
      return json({ ok: true, state: await buildState(env) });
    }
    if (path === '/api/channels') {
      const body = await readJson(request);
      const action = String(body.action || '');
      if (action === 'add') await addDeskChannel(env, body);
      else if (action === 'remove') await removeDeskChannel(env, body.handle);
      else if (action === 'toggle') await setDeskChannelEnabled(env, body.handle, body.enabled);
      else return json({ error: 'Send {"action":"add"|"remove"|"toggle", handle, name?, enabled?}' }, 400);
      return json({ ok: true, state: await buildState(env) });
    }
    if (path === '/api/ai/models') {
      const body = await readJson(request);
      const action = String(body.action || '');
      if (action === 'add') await addCustomModel(env, body);
      else if (action === 'remove') await removeCustomModel(env, body.name);
      else return json({ error: 'Send {"action":"add"|"remove", name, baseUrl, model, keyEnv?, vision?}' }, 400);
      return json({ ok: true, state: await buildState(env) });
    }
    if (path === '/api/terminals') {
      const body = await readJson(request);
      const action = String(body.action || '');
      if (action === 'add') {
        const input = body.terminal && typeof body.terminal === 'object' && !Array.isArray(body.terminal) ? (body.terminal as Record<string, unknown>) : body;
        await addDeskTerminal(env, input);
      } else if (action === 'remove') await removeDeskTerminal(env, body.id);
      else if (action === 'toggle') await setDeskTerminalEnabled(env, body.id, body.enabled);
      else if (action === 'test') {
        const test = await testDeskTerminal(env, body.id);
        return json({ ...test, state: await buildState(env) });
      } else return json({ error: 'Send {"action":"add"|"remove"|"toggle"|"test", ...}' }, 400);
      return json({ ok: true, state: await buildState(env) });
    }
    if (path === '/api/tools') {
      const body = await readJson(request);
      const action = String(body.action || '');
      if (action === 'add') {
        const input = body.tool && typeof body.tool === 'object' && !Array.isArray(body.tool) ? (body.tool as Record<string, unknown>) : body;
        const r = await addDeskTool(env, input);
        return json({ ok: true, message: r.message, id: r.tool.id, state: await buildState(env) });
      } else if (action === 'remove') await removeDeskTool(env, body.id);
      else if (action === 'toggle') await setDeskToolEnabled(env, body.id, body.enabled);
      else if (action === 'test') {
        const test = await testDeskTool(env, body.id);
        return json({ ...test, state: await buildState(env) });
      } else return json({ error: 'Send {"action":"add"|"remove"|"toggle"|"test", ...}' }, 400);
      return json({ ok: true, state: await buildState(env) });
    }
    if (path === '/api/bots') {
      const r = await botsAction(env, OWNER_ID, await readJson(request));
      if (!r.ok) return json({ ok: false, error: r.message, message: r.message, state: await buildState(env) });
      return json({ ok: true, message: r.message, ...(r.id !== undefined ? { id: r.id } : {}), state: await buildState(env) });
    }
    if (path === '/api/alerts') {
      await updateAlerts(env, OWNER_ID, await readJson(request));
      return json({ ok: true, state: await buildState(env) });
    }
    if (path === '/api/people') {
      await updatePeople(env, await readJson(request));
      return json({ ok: true, state: await buildState(env) });
    }
    if (path === '/api/analytics/view') {
      // One counter write per dashboard page load. No IP, cookie or user agent is stored.
      await bumpAnalytics(env, { page_views: 1 });
      return json({ ok: true });
    }
    if (path === '/api/backups') {
      const action = String((await readJson(request)).action || 'create');
      if (action !== 'create') return json({ error: 'Send {"action":"create"}' }, 400);
      const backup = await createBackup(env, 'manual');
      const kb = Math.max(0.1, Math.round((backup.bytes / 1024) * 10) / 10);
      return json({ ok: true, backup, message: `Backup saved (${kb} KB) to private R2 storage`, state: await buildState(env) });
    }
    if (path === '/api/keys') {
      // The owner desk brings its keys from the site secrets and Settings → AI models.
      const info = getExchangeInfo(env);
      const keyEnvs = info.ownerKeyEnv.length > 0 ? info.ownerKeyEnv.join(' and ') : 'exchange keys';
      throw new ActionError(
        `The owner desk takes its keys from the site secrets (${info.name}: ${keyEnvs}; AI: Settings → AI models or *_API_KEY secrets). Settings → My keys is for members.`,
        400,
      );
    }
    if (path === '/api/trade') {
      // Manual ticket for the owner desk (paper or live with the site Kraken keys).
      const res = await openManualTrade(env, OWNER_ID, await readJson(request));
      return json({ ok: true, message: res.message, id: res.id, state: await buildState(env) });
    }
    if (path === '/api/live/enable') {
      if (!tokenSet) {
        return json({ error: 'Set the OWNER_TOKEN secret in Sites first. It protects live mode from the public.' }, 403);
      }
      const body = await readJson(request);
      const next = await enableLive(env, body.confirmTradeOnly);
      ctx.waitUntil(runSync(env, { force: true }).catch(() => undefined));
      return json({ ok: true, mode: next.mode, state: await buildState(env) });
    }
    if (path === '/api/live/disable') {
      await disableLive(env);
      return json({ ok: true, state: await buildState(env) });
    }
    if (path === '/api/paper/reset') {
      const body = await readJson(request);
      if (body.confirm !== 'RESET') return json({ error: 'Send {"confirm":"RESET"} to reset the paper account' }, 400);
      if (settings.mode === 'live') return json({ error: 'Switch back to paper mode before resetting the paper account' }, 400);
      await resetPaperAccount(env);
      return json({ ok: true, state: await buildState(env) });
    }
    if (path === '/api/paper/balance') {
      const body = await readJson(request);
      const next = await setPaperBalance(env, body.amount, { reset: body.reset !== false });
      return json({ ok: true, message: `Practice balance set to ${balanceText(next.starting_equity)}`, state: await buildState(env) });
    }

    const aiMatch = path.match(/^\/api\/signals\/(\d+)\/ai-review$/);
    if (aiMatch) {
      const review = await runAiReviewForSignal(env, Number(aiMatch[1]));
      return json({ ok: true, review, state: await buildState(env) });
    }

    const posMatch = path.match(/^\/api\/positions\/(\d+)\/(close|edit|cancel)$/);
    if (posMatch) {
      const id = Number(posMatch[1]);
      const action = posMatch[2];
      const body = await readJson(request);
      if (action === 'close') {
        await closePositionManual(env, id, Number(body.percent ?? 100), typeof body.reason === 'string' ? body.reason : 'manual');
      } else if (action === 'edit') {
        // Accept both stop_loss/stopLoss and take_profits/takeProfits (the rest of the API is snake_case).
        const stopLoss = body.stopLoss !== undefined ? body.stopLoss : body.stop_loss;
        const takeProfits = body.takeProfits !== undefined ? body.takeProfits : body.take_profits;
        await editPositionManual(env, id, { stopLoss, takeProfits });
      } else {
        await cancelPositionManual(env, id);
      }
      return json({ ok: true, state: await buildState(env) });
    }

    const sigAction = path.match(/^\/api\/signals\/(\d+)\/(follow|ignore|apply)$/);
    if (sigAction) {
      const id = Number(sigAction[1]);
      const body = await readJson(request);
      if (sigAction[2] === 'follow') await approveSignal(env, id);
      else if (sigAction[2] === 'ignore') await ignoreSignal(env, id);
      else await applyManagementSignal(env, id, String(body.action || ''), body.percent);
      return json({ ok: true, state: await buildState(env) });
    }

    return json({ error: 'not_found' }, 404);
  } catch (e) {
    await bumpAnalytics(env, { api_errors: 1 }).catch(() => undefined);
    if (e instanceof ActionError) return json({ error: e.message }, e.status);
    const msg = e instanceof Error ? e.message : String(e);
    return json({ error: `Server error: ${msg}` }, 500);
  }
}

// ---------------------------------------------------------------------------
// Static assets + dashboard page
// ---------------------------------------------------------------------------

const HTML_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow, noarchive',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'strict-transport-security': 'max-age=31536000',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  // The site host adds the Cloudflare Web Analytics beacon (a module script pinned by SRI) to
  // served pages. Allow only that script host and its report endpoint so pages load with no
  // browser console errors.
  'content-security-policy':
    "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://cloudflareinsights.com; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
};

function decoy(): Response {
  return new Response('Not Found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
  });
}

function serveIndex(head: boolean): Response {
  const headers = { ...HTML_HEADERS, 'content-type': 'text/html; charset=utf-8' };
  return new Response(head ? null : __INDEX_HTML__, { status: 200, headers });
}

async function handleStatic(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return decoy();
  const head = request.method === 'HEAD';

  // The built JS/CSS files are public; they contain no data or secrets.
  if (/^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname)) {
    if (!env.ASSETS) return decoy();
    const res = await env.ASSETS.fetch(request);
    // Pass 304 Not Modified through: browsers send If-None-Match on reload and expect 304.
    return res.ok || res.status === 304 ? res : decoy();
  }

  const secretPath = (env.SECRET_PATH || '').trim().replace(/^\/+|\/+$/g, '');
  if (!secretPath) {
    // Local development without a secret path: serve the dashboard at the root.
    return serveIndex(head);
  }

  const gate = `/s/${secretPath}`;
  if (url.pathname === gate || url.pathname === `${gate}/` || url.pathname === `${gate}/index.html`) {
    return serveIndex(head);
  }
  // The page holds no data: it shows the lock screen until the password is entered. So the plain
  // address may serve it when a password is set. Without one, only the secret path works.
  if (url.pathname === '/' && env.OWNER_TOKEN) {
    return serveIndex(head);
  }
  return decoy();
}

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    try {
      return await handleApi(request, env, url, ctx);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return json({ error: `Server error: ${msg}` }, 500);
    }
  }
  try {
    return await handleStatic(request, env, url);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return new Response(`Server error: ${msg}`, { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const auth = authFor(env);
    // Serves /auth/freebuff/* and keeps member sessions fresh. Owner login and the scheduler do not use it.
    return auth ? auth.wrap(handle)(request, env, ctx) : handle(request, env, ctx);
  },

  // Cloudflare Cron Trigger handler (wrangler `triggers.crons`). Freebuff Sites has no timer of its
  // own, so deployed sites there use an external scheduler that calls POST/GET /api/cron, plus the
  // dashboard's own checks while a tab is open.
  async scheduled(_controller: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await runBackgroundSync(env).catch(() => undefined);
        await runDueAutomations(env).catch(() => undefined);
      })(),
    );
  },
};
