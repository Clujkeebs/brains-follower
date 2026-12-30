import { describe, expect, it, vi } from 'vitest';
import { fetchMessageEmbed, normalizeImageUrl, parseEmbedHtml, parsePreviewHtml } from '../src/worker/telegram';

// Markup mirrors the real t.me/s/brainssignals preview page (reply snippet + own text/caption).
const HTML = `
<div class="tgme_widget_message_wrap js-widget_message_wrap">
  <div class="tgme_widget_message js-widget_message" data-post="brainssignals/14885">
    <div class="tgme_widget_message_text js-message_text" dir="auto"><a href="?q=%23BTC">#BTC</a><br/><br/>long cmp<br/><br/>Sl 43687<br/>Tp 48379<br/><br/>Apply risk management</div>
  </div>
</div>
<div class="tgme_widget_message_wrap js-widget_message_wrap">
  <div class="tgme_widget_message js-widget_message" data-post="brainssignals/14906">
    <a class="tgme_widget_message_reply" href="https://t.me/brainssignals/14885#14885">
      <div class="tgme_widget_message_author"><span class="tgme_widget_message_author_name">Brains Signals</span></div>
      <div class="tgme_widget_message_text js-message_reply_text" dir="auto">#BTC  long cmp  Sl 43687 Tp 48379  Apply risk management</div>
    </a>
    <div class="tgme_widget_message_text js-message_text" dir="auto">Fully TP smashed&#128513;&#128184;&#128640;&#128640;</div>
    <div class="tgme_widget_message_footer"><time datetime="2026-12-22T22:06:47+00:00">22:06</time></div>
  </div>
</div>
<div class="tgme_widget_message_wrap js-widget_message_wrap">
  <div class="tgme_widget_message js-widget_message" data-post="brainssignals/14907">
    <a class="tgme_widget_message_reply" href="https://t.me/brainssignals/14885#14885">
      <div class="tgme_widget_message_text js-message_reply_text" dir="auto">#BTC long cmp Sl 99 Tp 200</div>
    </a>
    <div class="tgme_widget_message_text js-message_text" dir="auto">Close 50% on this &amp; relax<br/>Kindly break even</div>
    <div class="tgme_widget_message_footer"><time datetime="2026-12-23T01:00:00+00:00">01:00</time></div>
  </div>
</div>
`;

describe('parsePreviewHtml', () => {
  it('reads the post own text, not the replied-to snippet', () => {
    const posts = parsePreviewHtml(HTML, 'brainssignals');
    expect(posts.map((p) => p.messageId)).toEqual([14885, 14906, 14907]);
    expect(posts[0].text).toBe('#BTC\n\nlong cmp\n\nSl 43687\nTp 48379\n\nApply risk management');
    expect(posts[0].replyToMessageId).toBeNull();
    expect(posts[1].text).toBe('Fully TP smashed😁💸🚀🚀');
    expect(posts[1].replyToMessageId).toBe(14885);
    expect(posts[1].postedAt).toBe('2026-12-22T22:06:47+00:00');
    expect(posts[1].url).toBe('https://t.me/brainssignals/14906');
    expect(posts[2].text).toBe('Close 50% on this & relax\nKindly break even');
    expect(posts[2].replyToMessageId).toBe(14885);
    expect(posts[0].images).toEqual([]);
  });
});

// Markup mirrors a photo post, an album post and an image-only post.
const IMAGE_HTML = `
<div class="tgme_widget_message_wrap js-widget_message_wrap">
  <div class="tgme_widget_message js-widget_message" data-post="brainssignals/14895">
    <a class="tgme_widget_message_photo_wrap 5859484635258098666 1364267579_460002282" href="https://t.me/brainssignals/14895" style="width:800px;background-image:url('https://cdn4.telesco.pe/file/firstPhoto.jpg')">
      <div class="tgme_widget_message_photo" style="padding-top:90.375%"></div>
    </a>
    <div class="tgme_widget_message_text js-message_text" dir="auto">Moving🥳🚀</div>
    <i class="emoji" style="background-image:url('//telegram.org/img/emoji/40/F09F9A80.png')"></i>
  </div>
</div>
<div class="tgme_widget_message_wrap js-widget_message_wrap">
  <div class="tgme_widget_message js-widget_message" data-post="brainssignals/14901">
    <div class="tgme_widget_message_grouped_wrap js-message_grouped_wrap">
      <a class="tgme_widget_message_photo_wrap grouped_media_wrap blured js-message_photo" style="left:0px;top:0px;width:160px;height:299px;background-image:url('https://cdn4.telesco.pe/file/albumOne.jpg')" href="https://t.me/brainssignals/14901"></a>
      <a class="tgme_widget_message_photo_wrap grouped_media_wrap js-message_photo" style="background-image:url('https://cdn4.telesco.pe/file/albumTwo.jpg')" href="https://t.me/brainssignals/14901"></a>
    </div>
    <div class="tgme_widget_message_text js-message_text" dir="auto">Godly candle🚀</div>
  </div>
</div>
<div class="tgme_widget_message_wrap js-widget_message_wrap">
  <div class="tgme_widget_message js-widget_message" data-post="brainssignals/14950">
    <a class="tgme_widget_message_photo_wrap" href="https://t.me/brainssignals/14950" style="background-image:url('https://cdn1.telegram-cdn.org/file/onlyImage.jpg')"></a>
  </div>
</div>
<div class="tgme_widget_message_wrap js-widget_message_wrap">
  <div class="tgme_widget_message js-widget_message" data-post="brainssignals/14951">
    <a class="tgme_widget_message_photo_wrap" href="https://t.me/brainssignals/14951" style="background-image:url('https://evil.example/file/x.jpg')"></a>
  </div>
</div>
`;

describe('parsePreviewHtml - images', () => {
  it('extracts Telegram CDN photos, including albums, and ignores emoji backgrounds', () => {
    const posts = parsePreviewHtml(IMAGE_HTML, 'brainssignals');
    expect(posts.map((p) => p.messageId)).toEqual([14895, 14901, 14950]);
    expect(posts[0].images).toEqual(['https://cdn4.telesco.pe/file/firstPhoto.jpg']);
    expect(posts[0].text).toBe('Moving🥳🚀');
    expect(posts[1].images).toEqual([
      'https://cdn4.telesco.pe/file/albumOne.jpg',
      'https://cdn4.telesco.pe/file/albumTwo.jpg',
    ]);
  });

  it('keeps image-only posts and drops posts with no text and no allowed image', () => {
    const posts = parsePreviewHtml(IMAGE_HTML, 'brainssignals');
    expect(posts[2].text).toBe('');
    expect(posts[2].images).toEqual(['https://cdn1.telegram-cdn.org/file/onlyImage.jpg']);
    expect(posts.find((p) => p.messageId === 14951)).toBeUndefined();
  });

  it('only normalizes https Telegram CDN image URLs', () => {
    expect(normalizeImageUrl('https://cdn4.telesco.pe/file/a.jpg')).toBe('https://cdn4.telesco.pe/file/a.jpg');
    expect(normalizeImageUrl('//cdn1.telegram-cdn.org/file/a.jpg')).toBe('https://cdn1.telegram-cdn.org/file/a.jpg');
    expect(normalizeImageUrl('http://cdn4.telesco.pe/file/a.jpg')).toBeNull();
    expect(normalizeImageUrl('https://cdn4.telesco.pe.evil.example/file/a.jpg')).toBeNull();
    expect(normalizeImageUrl('https://evil.example/file/a.jpg')).toBeNull();
    expect(normalizeImageUrl('not a url')).toBeNull();
  });
});

describe('parseEmbedHtml', () => {
  it('reads an existing post embed', () => {
    const html = `<div class="tgme_widget_message js-widget_message" data-post="brainssignals/14885"><div class="tgme_widget_message_text js-message_text" dir="auto">long &amp; strong</div></div>`;
    expect(parseEmbedHtml(html, 14885)).toEqual({ exists: true, text: 'long & strong' });
  });

  it('detects Telegram Post not found', () => {
    const html = `<div class="tgme_widget_message text_not_supported_wrap err_message js-widget_message"><div class="tgme_widget_message_error">Post not found</div></div>`;
    expect(parseEmbedHtml(html, 999999)).toEqual({ exists: false, text: null });
  });

  it('returns null when the page is not clear', () => {
    expect(parseEmbedHtml('<html><body>rate limited</body></html>', 5)).toBeNull();
    expect(parseEmbedHtml('<div data-post="brainssignals/6"></div>', 5)).toBeNull();
  });
});

describe('fetchMessageEmbed', () => {
  it('asks the post embed page with a clean channel handle', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        calls.push(input instanceof URL ? input.toString() : String(input));
        return new Response('<div class="tgme_widget_message" data-post="brainssignals/7"><div class="tgme_widget_message_text js-message_text">hi</div></div>', { status: 200 });
      }),
    );
    try {
      const res = await fetchMessageEmbed('@brainssignals', 7);
      expect(res).toEqual({ exists: true, text: 'hi' });
      expect(calls).toEqual(['https://t.me/brainssignals/7?embed=1&mode=tme']);
      await expect(fetchMessageEmbed('brainssignals', 0)).rejects.toThrow('Bad channel or message id');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('media-only replies never ingest the replied-to signal (duplicate-trade guard)', () => {
  it('a media-only reply stores an image-only post, not the replied-to signal text', () => {
    const html = `<div class="tgme_widget_message_wrap js-widget_message_wrap">
  <div class="tgme_widget_message js-widget_message" data-post="brainssignals/15000">
    <a class="tgme_widget_message_reply" href="https://t.me/brainssignals/14885#14885">
      <div class="tgme_widget_message_text js-message_reply_text" dir="auto">#BTC long cmp Sl 43687 Tp 48379</div>
    </a>
    <a class="tgme_widget_message_photo_wrap" href="https://cdn4.telesco.pe/file/charts.jpg" style="width: 100%; background-image: url('https://cdn4.telesco.pe/file/charts.jpg');"></a>
    <div class="tgme_widget_message_footer"><time datetime="2026-12-24T10:00:00+00:00">10:00</time></div>
  </div>
</div>`;
    const posts = parsePreviewHtml(html, 'brainssignals');
    // Whatever is stored, the replied-to signal text must never become this post's text.
    for (const p of posts) {
      expect(p.text).not.toContain('#BTC long');
      expect(p.text).not.toContain('43687');
    }
    const media = posts.find((p) => p.messageId === 15000);
    if (media) {
      expect(media.replyToMessageId).toBe(14885);
      expect(media.text).toBe('');
    }
  });
});
