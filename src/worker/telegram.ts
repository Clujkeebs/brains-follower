// Reads the public Telegram channel preview page (https://t.me/s/<channel>).
// No login, no API key, no private/paid groups. Respects a minimum poll interval in core.ts.

export interface PreviewPost {
  messageId: number;
  text: string;
  postedAt: string;
  url: string;
  /** Set when the post replies to another post in the channel (used to link management notes to a trade). */
  replyToMessageId: number | null;
  /** Photo/video preview URLs hosted on Telegram's CDN, in post order. */
  images: string[];
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// Only Telegram's own media CDNs are accepted for display, proxying and AI image input.
const IMAGE_HOSTS = ['telesco.pe', 'telegram-cdn.org', 'cdn-telegram.org'];

export function decodeHtml(input: string): string {
  return input
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    // &amp; last and in one pass: an escaped entity (&amp;lt;) then decodes to the literal
    // text "&lt;" instead of a second decode round turning it into a real "<".
    .replace(/&amp;/gi, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Accept only https URLs on Telegram's media CDNs. Returns a normalized URL or null. */
export function normalizeImageUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.startsWith('//') ? `https:${raw}` : raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (!IMAGE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return null;
  return u.toString();
}

export function isAllowedTelegramImageUrl(raw: string): boolean {
  return normalizeImageUrl(raw) !== null;
}

function extractImageUrls(chunk: string): string[] {
  const urls: string[] = [];
  const tagRe = /<a\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(chunk))) {
    const tag = m[0];
    if (!/class="[^"]*tgme_widget_message_(?:photo_wrap|video_thumb)\b/.test(tag)) continue;
    const bg = tag.match(/background-image\s*:\s*url\(\s*['"]?([^'")]+)['"]?\s*\)/i);
    if (!bg) continue;
    const normalized = normalizeImageUrl(decodeHtml(bg[1]));
    if (normalized && !urls.includes(normalized)) urls.push(normalized);
  }
  return urls;
}

/** Parse the preview HTML into posts ordered oldest first. */
export function parsePreviewHtml(html: string, channel: string): PreviewPost[] {
  const posts: PreviewPost[] = [];
  const chunks = html.split(/<div class="tgme_widget_message_wrap\b/).slice(1);
  for (const chunk of chunks) {
    const idMatch = chunk.match(/data-post="([A-Za-z0-9_]+)\/(\d+)"/);
    if (!idMatch) continue;
    const messageId = Number(idMatch[2]);
    const timeMatch = chunk.match(/<time[^>]*datetime="([^"]+)"/);
    const postedAt = timeMatch ? timeMatch[1] : new Date().toISOString();
    // Telegram puts the replied-to snippet in a div with class "tgme_widget_message_text js-message_reply_text".
    // The post's own text (or photo caption) has the class "js-message_text". Prefer that one.
    const mainMatches = [...chunk.matchAll(/<div class="tgme_widget_message_text[^"]*\bjs-message_text\b[^"]*"[^>]*>([\s\S]*?)<\/div>/g)];
    // The fallback must never read the reply snippet (js-message_reply_text): a media-only
    // reply to a signal (a chart screenshot with no caption) would otherwise ingest the
    // replied-to signal's text as a brand-new post and auto-follow it a second time.
    const ownMatches = [...chunk.matchAll(/<div class="tgme_widget_message_text(?![^"]*\bjs-message_reply_text\b)[^"]*"[^>]*>([\s\S]*?)<\/div>/g)];
    const rawText = mainMatches.length > 0 ? mainMatches[mainMatches.length - 1][1] : ownMatches.length > 0 ? ownMatches[ownMatches.length - 1][1] : null;
    const images = extractImageUrls(chunk);
    if (rawText === null && images.length === 0) continue;
    const text = rawText === null ? '' : decodeHtml(rawText);
    if (!text && images.length === 0) continue;

    // Reply target: the anchor with class tgme_widget_message_reply points at t.me/<channel>/<id>.
    const replyTo = extractReplyTarget(chunk);
    posts.push({
      messageId,
      text,
      postedAt,
      url: `https://t.me/${channel}/${messageId}`,
      replyToMessageId: replyTo,
      images,
    });
  }
  posts.sort((a, b) => a.messageId - b.messageId);
  // Defensive dedupe by message id.
  const seen = new Set<number>();
  return posts.filter((p) => (seen.has(p.messageId) ? false : (seen.add(p.messageId), true)));
}

function extractReplyTarget(chunk: string): number | null {
  const at = chunk.indexOf('tgme_widget_message_reply');
  if (at < 0) return null;
  // Look at the reply anchor only (it is short), not at the whole post.
  const window = chunk.slice(Math.max(0, at - 160), at + 700);
  const m = window.match(/class="[^"]*tgme_widget_message_reply[^"]*"[^>]*href="[^"]*?\/(\d+)(?:[#?][^"]*)?"/) ||
    window.match(/href="[^"]*?\/(\d+)(?:[#?][^"]*)?"[^>]*class="[^"]*tgme_widget_message_reply/);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isFinite(id) ? id : null;
}

export async function fetchPreview(channel: string, before?: number | null): Promise<PreviewPost[]> {
  const safeChannel = channel.replace(/[^A-Za-z0-9_]/g, '');
  const beforeId = before === undefined || before === null ? null : Math.floor(Number(before));
  const query = beforeId !== null && Number.isFinite(beforeId) && beforeId > 0 ? `?before=${beforeId}` : '';
  const res = await fetch(`https://t.me/s/${safeChannel}${query}`, {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
    cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`Telegram preview returned HTTP ${res.status}`);
  const html = await res.text();
  const posts = parsePreviewHtml(html, safeChannel);
  if (posts.length === 0 && !/tgme_channel_info|tgme_widget_message/.test(html)) {
    throw new Error('Telegram preview page did not look like a channel page (rate limit or blocked?)');
  }
  return posts;
}

export interface EmbedPost {
  exists: boolean;
  text: string | null;
}

/** Parse one post embed page (https://t.me/<channel>/<id>?embed=1). Null = the page is not clear. */
export function parseEmbedHtml(html: string, messageId: number): EmbedPost | null {
  if (/Post not found|tgme_widget_message_error/i.test(html)) return { exists: false, text: null };
  const ids = [...html.matchAll(/data-post="[A-Za-z0-9_]+\/(\d+)"/g)].map((m) => Number(m[1]));
  if (!ids.includes(messageId)) return null;
  const main = [...html.matchAll(/<div class="tgme_widget_message_text[^"]*\bjs-message_text\b[^"]*"[^>]*>([\s\S]*?)<\/div>/g)];
  return { exists: true, text: main.length > 0 ? decodeHtml(main[main.length - 1][1]) : null };
}

/** Ask Telegram whether one post still exists. Throws when Telegram gives no clear answer. */
export async function fetchMessageEmbed(channel: string, messageId: number): Promise<EmbedPost> {
  const safeChannel = channel.replace(/[^A-Za-z0-9_]/g, '');
  const id = Math.floor(Number(messageId));
  if (!safeChannel || !Number.isFinite(id) || id <= 0) throw new Error('Bad channel or message id');
  const res = await fetch(`https://t.me/${safeChannel}/${id}?embed=1&mode=tme`, {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
    cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`Telegram embed returned HTTP ${res.status}`);
  const parsed = parseEmbedHtml(await res.text(), id);
  if (!parsed) throw new Error('Telegram embed page did not look like a post');
  return parsed;
}

export interface FetchedImage {
  bytes: Uint8Array;
  mime: string;
}

/** Fetch an image from Telegram's CDN. Only allowlisted https hosts are accepted. */
export async function fetchTelegramImage(raw: string, maxBytes = 6_000_000): Promise<FetchedImage> {
  const url = normalizeImageUrl(raw);
  if (!url) throw new Error('Image URL is not a Telegram CDN URL');
  const res = await fetch(url, {
    headers: { 'user-agent': UA, referer: 'https://t.me/', accept: 'image/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`Telegram image returned HTTP ${res.status}`);
  const mime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!mime.startsWith('image/')) throw new Error('Telegram image response is not an image');
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > maxBytes) throw new Error('Telegram image is too large');
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length === 0) throw new Error('Telegram image is empty');
  if (bytes.length > maxBytes) throw new Error('Telegram image is too large');
  return { bytes, mime };
}
