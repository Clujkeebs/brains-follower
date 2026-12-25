// Leaderboard of practice results. Members are on it only after they choose a public name.
// Trades are ranked in R (result divided by the amount risked), so the size of an account does
// not matter. The owner's results are never listed.

import type { Leaderboard } from '../../lib/types';
import type { Env } from '../env';
import { ActionError } from './common';

export async function loadBoard(env: Env, userId: string): Promise<Leaderboard> {
  const [mine, top] = await Promise.all([
    env.DB.prepare(`SELECT nick FROM leaderboard WHERE user_id = ?`).bind(userId).first<{ nick: string }>(),
    env.DB.prepare(
      `SELECT l.user_id, l.nick, COUNT(*) AS trades, SUM(p.realized_pnl > 0) AS wins, SUM(p.realized_pnl / p.risk_amount) AS total_r
       FROM leaderboard l
       JOIN members m ON m.user_id = l.user_id AND m.status = 'active'
       JOIN member_positions p ON p.user_id = l.user_id AND p.status = 'closed' AND p.risk_amount > 0
       GROUP BY l.user_id, l.nick ORDER BY total_r DESC, trades DESC LIMIT 20`,
    ).all<Record<string, unknown>>(),
  ]);
  return {
    nick: mine?.nick ?? null,
    // The user id stays on the server.
    rows: top.results.map((r) => ({ nick: String(r.nick), trades: Number(r.trades), wins: Number(r.wins), total_r: Number(r.total_r), you: r.user_id === userId })),
  };
}

export async function updateBoard(env: Env, userId: string, body: Record<string, unknown>): Promise<void> {
  if (body.action === 'leave') {
    await env.DB.prepare(`DELETE FROM leaderboard WHERE user_id = ?`).bind(userId).run();
    return;
  }
  const nick = typeof body.nick === 'string' ? body.nick.trim().replace(/\s+/g, ' ') : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{1,19}$/.test(nick)) throw new ActionError('Use 2 to 20 letters, numbers, spaces, - or _');
  if (/^(owner|admin|signaldesk|freebuff|support)$/i.test(nick)) throw new ActionError('That name is not available');
  const taken = await env.DB.prepare(`SELECT user_id FROM leaderboard WHERE nick = ? COLLATE NOCASE AND user_id <> ?`).bind(nick, userId).first();
  if (taken) throw new ActionError('That name is taken');
  await env.DB.prepare(`INSERT INTO leaderboard (user_id, nick) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET nick = excluded.nick`).bind(userId, nick).run();
}
