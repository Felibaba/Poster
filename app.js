// ─────────────────────────────────────────────────────────────────
// Marketing Poster Generator + Zernio Batch Scheduler — single-file version
// Search query in -> Pexels stock photo -> branded image -> upload to
// Zernio -> scheduled post. Generic promo poster: headline + copy + CTA.
//
// Setup:
//   npm install express node-fetch@2 sharp dotenv
//   Install ffmpeg on your system (brew install ffmpeg / apt install ffmpeg)
//     — required only for the /generate-video (TikTok) route
//   Create a .env file with:
//     PEXELS_API_KEY=your_pexels_key
//     ZERNIO_API_KEY=your_zernio_key
//     ZERNIO_DEFAULT_ACCOUNT_ID=your_zernio_account_id   (optional default)
//     ZERNIO_DEFAULT_PLATFORM=tiktok                      (optional default)
//   node app.js
//   Open http://localhost:3000
// ─────────────────────────────────────────────────────────────────

require('dotenv').config();
const express = require('express');
const fetch = require('node-fetch');
const sharp = require('sharp');
const { execFile } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '2mb' }));

const PORT = process.env.PORT || 3000;
const PEXELS_API_KEY = process.env.PEXELS_API_KEY;
const ZERNIO_API_KEY = process.env.ZERNIO_API_KEY;
const ZERNIO_BASE = 'https://zernio.com/api/v1';
const ZERNIO_DEFAULT_ACCOUNT_ID = process.env.ZERNIO_DEFAULT_ACCOUNT_ID || '';
const ZERNIO_DEFAULT_PLATFORM = process.env.ZERNIO_DEFAULT_PLATFORM || 'tiktok';

// TikTok is a special case in Zernio's API: it needs a `tiktokSettings` object
// at the TOP LEVEL of the post body (not inside platformSpecificData like every
// other platform), and two consent flags TikTok legally requires on every post.
// Hardcoded here rather than via .env — change these directly if your creator
// account's allowed privacy level differs (check with the tiktok/creator-info
// endpoint: GET /v1/accounts/{accountId}/tiktok/creator-info?mediaType=video).
const ZERNIO_TIKTOK_PRIVACY_LEVEL = 'PUBLIC_TO_EVERYONE';
const ZERNIO_TIKTOK_ALLOW_COMMENT = true;
const ZERNIO_TIKTOK_ALLOW_DUET = true;
const ZERNIO_TIKTOK_ALLOW_STITCH = true;

// Where the batch job queue is persisted, so pending jobs survive a restart.
// NOTE: on platforms with an ephemeral filesystem (e.g. Render free/starter
// tier), this file resets on redeploy — fine for jobs that'll fire within a
// day or two, but not a substitute for a real DB if you need long-lived queues.
const DATA_DIR = path.join(__dirname, 'data');
const QUEUE_FILE = path.join(DATA_DIR, 'batch-queue.json');

const PEXELS_BASE = 'https://api.pexels.com/v1';

// Horizontal/portrait layout — used for X posts (image)
const LAYOUT_POST = { width: 1080, height: 1350, photoHeight: 950 };

// Vertical layout — used for TikTok (9:16, feeds into the video step).
// Photo gets ~60% of the frame (1152px), text zone (hook/copy/CTA) gets ~40%
// (768px) — enough room for hook/copy/CTA to render at a readable size
// without shrinking the photo down to a thin strip.
const LAYOUT_VIDEO = { width: 1080, height: 1920, photoHeight: 1152 };

const JPEG_QUALITY = 82; // 0-100, lower = smaller file / faster upload, less sharp

// Curated accent palette — a random one is picked per poster for the stripe
// under the photo and the CTA button, so a batch doesn't look monotonous.
// Background stays black and hook/copy text always stays white regardless.
const ACCENT_PALETTE = [
  '#E63946', // red
  '#F4A261', // orange
  '#2A9D8F', // teal
  '#457B9D', // blue
  '#8338EC', // purple
  '#FF006E', // pink
  '#06D6A0', // mint
  '#FFD60A', // yellow
  '#EF476F', // rose
  '#118AB2'  // ocean blue
];

// Cycles through the palette in order (not random) so colors are guaranteed
// not to repeat until the whole palette has been used once — e.g. posters
// 1-10 each get a different color, poster 11 starts the palette over.
let paletteIndex = 0;
function nextAccentColor() {
  const color = ACCENT_PALETTE[paletteIndex % ACCENT_PALETTE.length];
  paletteIndex++;
  return color;
}

// Hashtag pool for Instagram first comments. Edit this list to fit your
// niche — these are intentionally generic starting defaults.
const HASHTAG_POOL = [
  '#fyp', '#trending', '#viral', '#explore', '#discover',
  '#growth', '#tipsandtricks', '#lifehack', '#dailytips', '#worthit',
  '#mustsee', '#gamechanger', '#smallbusiness', '#creator', '#newpost'
];

// Cycles through HASHTAG_POOL the same way nextAccentColor cycles the color
// palette — picks the next `count` tags in rotating order (wrapping around)
// so a batch doesn't repeat the same set every time, and returns them as a
// single space-joined string ready to drop into a first comment.
let hashtagIndex = 0;
function nextHashtagSet(count = 5) {
  const tags = [];
  for (let i = 0; i < count; i++) {
    tags.push(HASHTAG_POOL[hashtagIndex % HASHTAG_POOL.length]);
    hashtagIndex++;
  }
  return tags.join(' ');
}

// Resolves a firstComment field into its final text. Supports a
// `{hashtags}` token that gets replaced with the next rotating set of
// hashtags from HASHTAG_POOL — e.g. "Shop the link in bio! {hashtags}"
// becomes "Shop the link in bio! #fyp #trending #viral #explore #discover".
// Plain text with no token is used exactly as written. Empty/blank input
// means no first comment gets posted.
function resolveFirstComment(firstComment) {
  if (!firstComment || !firstComment.trim()) return '';
  if (firstComment.includes('{hashtags}')) {
    return firstComment.replace('{hashtags}', nextHashtagSet(5)).trim();
  }
  return firstComment.trim();
}

// orientation: 'portrait' (default, matches LAYOUT_POST/LAYOUT_VIDEO crop),
// 'landscape', or 'square'. size: pulls the 'large' rendition — big enough
// to crop into either layout without visible upscaling.
async function searchPexelsPhoto(query, apiKey, { orientation = 'portrait' } = {}) {
  if (!apiKey) throw new Error('Missing PEXELS_API_KEY');
  if (!query) throw new Error('Missing search query');

  const url = `${PEXELS_BASE}/search?query=${encodeURIComponent(query)}&per_page=10&orientation=${orientation}`;
  const res = await fetch(url, { headers: { Authorization: apiKey } });
  if (!res.ok) throw new Error(`Pexels search failed: ${res.status}`);

  const data = await res.json();
  const photo = data.photos && data.photos[0];
  if (!photo) throw new Error(`No Pexels results for "${query}"`);

  return {
    id: photo.id,
    photographer: photo.photographer,
    photoUrl: photo.src.large2x || photo.src.large || photo.src.original,
    sourcePageUrl: photo.url // Pexels requires attribution — keep this around
  };
}

// ── Image generation helpers ────────────────────────────────────
function escapeXml(str = '') {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wrapText(text, maxCharsPerLine) {
  const words = text.split(' ');
  const lines = [];
  let current = '';
  for (const word of words) {
    if ((current + ' ' + word).trim().length > maxCharsPerLine) {
      lines.push(current.trim());
      current = word;
    } else {
      current += ' ' + word;
    }
  }
  if (current.trim()) lines.push(current.trim());
  return lines;
}

// Shrink-to-fit for a text block: starts at `startFontSize` and steps down
// (never below `minFontSize`) until the wrapped text's total height fits
// inside `maxHeight`. Text is NEVER truncated/sliced — if it still doesn't
// fit at the minimum font size, it renders at the minimum size as-is rather
// than dropping any words. `weightFactor` approximates average character
// width as a fraction of font size (bold text is wider per character than
// regular weight), used to estimate how many characters fit per line.
function fitTextBlock(text, { maxWidth, maxHeight, startFontSize, minFontSize, weightFactor, lineHeightRatio = 1.22, step = 2 }) {
  let fontSize = startFontSize;
  let lines = [];
  let lineHeight = 0;

  while (fontSize >= minFontSize) {
    const maxCharsPerLine = Math.max(4, Math.floor(maxWidth / (fontSize * weightFactor)));
    lines = wrapText(text || '', maxCharsPerLine);
    lineHeight = fontSize * lineHeightRatio;
    const totalHeight = lines.length * lineHeight;
    if (totalHeight <= maxHeight || fontSize === minFontSize) break;
    fontSize -= step;
  }

  return { fontSize, lines, lineHeight, totalHeight: lines.length * lineHeight };
}

// hook = headline, copy = supporting line, cta = button text (e.g. "Shop Now",
// "Learn More", "Grab Yours"). Replaces the movie app's title/hook/rating/genres.
//
// Layout is a tight stack, not independently-centered zones: hook, copy, and
// CTA are each sized to their ACTUAL content height (not a fixed zone), then
// placed one after another with a small fixed gap (GAP_HOOK_COPY /
// GAP_COPY_CTA) between them. The whole stack is then centered as one group
// within the text area. This keeps copy/CTA close to the hook for
// readability while still making overlap impossible by construction — each
// block's Y position is derived from the actual bottom edge of the block
// above it plus the gap, never from a shared fixed zone boundary.
const GAP_HOOK_COPY = 22;  // px between bottom of hook and top of copy
const GAP_COPY_CTA = 30;   // px between bottom of copy and top of CTA button

function buildOverlaySvg({ hook, copy, cta, layout }) {
  const { width, height, photoHeight } = layout;
  const textHeight = height - photoHeight;
  const accentColor = nextAccentColor();
  const usableWidth = width - 160; // 80px padding each side so text never crowds the edges
  const ctaHeight = 64;

  // Fit hook/copy against generous caps (not hard zone boundaries) — real
  // constraint is the total stack fitting textHeight, checked below.
  const hookFit = fitTextBlock(hook, {
    maxWidth: usableWidth,
    maxHeight: textHeight * 0.55,
    startFontSize: 58,
    minFontSize: 30,
    weightFactor: 0.58 // bold
  });
  const copyFit = fitTextBlock(copy, {
    maxWidth: usableWidth,
    maxHeight: textHeight * 0.3,
    startFontSize: 32,
    minFontSize: 18,
    weightFactor: 0.5 // regular
  });

  // CTA rendered as a pill/button so it reads as clickable/actionable even
  // though it's a static image. Button width scales to the text at a base
  // font size; if that would make the button wider than the canvas allows,
  // the font shrinks instead of the button overflowing.
  let ctaFontSize = 30;
  let ctaText = escapeXml(cta || 'Learn More');
  let ctaWidth = Math.max(240, ctaText.length * (ctaFontSize * 0.62) + 80);
  const maxCtaWidth = width - 160;
  if (ctaWidth > maxCtaWidth) {
    ctaFontSize = Math.max(18, Math.floor(ctaFontSize * (maxCtaWidth / ctaWidth)));
    ctaWidth = maxCtaWidth;
  }

  // Total height of the stack as actually rendered. If this overflows the
  // available text area (rare — only with very long hook+copy at min font
  // size), shrink the two gaps first before anything else, since losing a
  // few px of whitespace is preferable to losing font size or overlapping.
  let stackHeight = hookFit.totalHeight + GAP_HOOK_COPY + copyFit.totalHeight + GAP_COPY_CTA + ctaHeight;
  let gapHookCopy = GAP_HOOK_COPY;
  let gapCopyCta = GAP_COPY_CTA;
  if (stackHeight > textHeight) {
    const overflow = stackHeight - textHeight;
    const shrink = Math.min(overflow / 2, GAP_HOOK_COPY - 8, GAP_COPY_CTA - 8);
    if (shrink > 0) {
      gapHookCopy -= shrink;
      gapCopyCta -= shrink;
      stackHeight -= shrink * 2;
    }
  }

  // Anchor the stack near the TOP of the text zone (close under the photo/
  // accent bar) instead of centering it in the full 40% zone — that's what
  // was creating the gap between the image and the hook. TOP_PADDING is the
  // breathing room right under the accent stripe. If the stack is tall
  // enough that top-anchoring would push it past the bottom of the frame,
  // clamp to the lowest position where it still fits fully (acts like
  // bottom-aligned in that edge case, never overflows).
  const TOP_PADDING = 40;
  const lowestFittingTop = photoHeight + Math.max(0, textHeight - stackHeight);
  const stackTop = Math.min(photoHeight + TOP_PADDING, lowestFittingTop);

  const hookBlockTop = stackTop;
  const hookStartY = hookBlockTop + hookFit.fontSize * 0.85;

  const copyBlockTop = hookBlockTop + hookFit.totalHeight + gapHookCopy;
  const copyStartY = copyBlockTop + copyFit.fontSize * 0.85;

  const ctaY = copyBlockTop + copyFit.totalHeight + gapCopyCta;

  const hookTspans = hookFit.lines
    .map((line, i) => `<tspan x="50%" dy="${i === 0 ? 0 : hookFit.lineHeight}">${escapeXml(line)}</tspan>`)
    .join('');
  const copyTspans = copyFit.lines
    .map((line, i) => `<tspan x="50%" dy="${i === 0 ? 0 : copyFit.lineHeight}">${escapeXml(line)}</tspan>`)
    .join('');

  const ctaX = (width - ctaWidth) / 2;

  return `
  <svg width="${width}" height="${height}">
    <defs>
      <style>
        .hook { font-weight: 800; font-family: sans-serif; fill: #ffffff; }
        .copy { font-weight: 700; font-family: sans-serif; fill: #ffffff; }
        .cta { font-weight: 800; font-family: sans-serif; fill: #ffffff; }
      </style>
    </defs>

    <rect x="0" y="${photoHeight}" width="${width}" height="${textHeight}" fill="#0d0d0d"/>
    <rect x="0" y="${photoHeight}" width="${width}" height="6" fill="${accentColor}"/>

    <text x="50%" y="${hookStartY}" text-anchor="middle" class="hook" style="font-size:${hookFit.fontSize}px">${hookTspans}</text>
    <text x="50%" y="${copyStartY}" text-anchor="middle" class="copy" style="font-size:${copyFit.fontSize}px">${copyTspans}</text>

    <rect x="${ctaX}" y="${ctaY}" width="${ctaWidth}" height="${ctaHeight}" rx="32" fill="${accentColor}"/>
    <text x="50%" y="${ctaY + ctaHeight / 2 + ctaFontSize * 0.35}" text-anchor="middle" class="cta" style="font-size:${ctaFontSize}px">${ctaText}</text>
  </svg>`;
}

async function generatePosterImage({ photoUrl, hook, copy, cta, layout = LAYOUT_POST }) {
  const photoRes = await fetch(photoUrl);
  if (!photoRes.ok) throw new Error(`Failed to download photo: ${photoRes.status}`);
  const photoBuffer = Buffer.from(await photoRes.arrayBuffer());

  const photoResized = await sharp(photoBuffer)
    .resize(layout.width, layout.photoHeight, { fit: 'cover' })
    .toBuffer();

  const overlaySvg = buildOverlaySvg({ hook, copy, cta, layout });

  return sharp({
    create: {
      width: layout.width,
      height: layout.height,
      channels: 3,
      background: '#0d0d0d'
    }
  })
    .composite([
      { input: photoResized, top: 0, left: 0 },
      { input: Buffer.from(overlaySvg), top: 0, left: 0 }
    ])
    // JPEG instead of PNG: photographic content compresses far smaller
    // (usually 5-10x less data) with barely any visible quality loss
    // at this quality level, which is what actually cuts load time.
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
    .toBuffer();
}

// ── Video generation (ffmpeg, for TikTok) ──────────
// Takes a still JPEG buffer and turns it into a short vertical MP4:
// the frame is completely static (no Ken Burns zoom/pan) — the same
// full-resolution image the whole clip, silent (no audio track — add
// music after upload inside TikTok to stay in their sound library and
// avoid copyright flags on unlicensed tracks).
async function imageToVideo(imageBuffer, { width, height }, seconds = 3) {
  const tmpDir = os.tmpdir();
  const id = crypto.randomUUID();
  const inputPath = path.join(tmpDir, `${id}.jpg`);
  const outputPath = path.join(tmpDir, `${id}.mp4`);

  await fs.writeFile(inputPath, imageBuffer);

  // Full 1080x1920 output ran over the host's memory limit, so this stays
  // at 360x640 (same as before) — but unlike before, there's no zoompan
  // filter running per-frame (which was the main memory/CPU hog), the
  // scale uses lanczos for a cleaner downscale, and the encode settings
  // are a step up from ultrafast/crf30 without being heavy enough to
  // trip the limit again.
  const outWidth = 360;
  const outHeight = 640;
  const fps = 30; // TikTok rejects uploads outside 23-60 FPS — 30 is the safe standard

  const args = [
    '-y',
    '-loop', '1',
    '-i', inputPath,
    '-t', String(seconds),
    '-vf', `scale=${outWidth}:${outHeight}:flags=lanczos,format=yuv420p`,
    '-r', String(fps),
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '23',
    '-threads', '1',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    outputPath
  ];

  try {
    await new Promise((resolve, reject) => {
      execFile(
        'ffmpeg', args,
        { timeout: 25000, maxBuffer: 1024 * 1024 * 10 },
        (err, stdout, stderr) => {
          if (err) return reject(new Error(`ffmpeg failed: ${stderr || err.message}`));
          resolve();
        }
      );
    });
    return await fs.readFile(outputPath);
  } finally {
    await fs.unlink(inputPath).catch(() => {});
    await fs.unlink(outputPath).catch(() => {});
  }
}

// ── Zernio helpers ──────────────────────────────────────────────
// 1) ask Zernio for a presigned upload URL + the public URL it'll live at
// 2) PUT the buffer straight to that presigned URL
// 3) return the public URL so it can go into a post's mediaItems
async function uploadToZernio(buffer, filename, contentType) {
  if (!ZERNIO_API_KEY) throw new Error('Missing ZERNIO_API_KEY');

  const presignRes = await fetch(`${ZERNIO_BASE}/media/presign`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ZERNIO_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ filename, contentType })
  });
  if (!presignRes.ok) {
    throw new Error(`Zernio presign failed: ${presignRes.status} ${await presignRes.text()}`);
  }
  const { uploadUrl, publicUrl } = await presignRes.json();
  if (!uploadUrl || !publicUrl) throw new Error('Zernio presign response missing uploadUrl/publicUrl');

  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: buffer
  });
  if (!putRes.ok) throw new Error(`Zernio media PUT failed: ${putRes.status}`);

  return publicUrl;
}

// Creates a post (immediate or scheduled) once media is already uploaded.
// `platformTargets` is an array of { platform, accountId } — this is how
// the SAME uploaded media gets posted to multiple platforms (e.g. TikTok
// + Instagram) in a single Zernio post, instead of one post per platform.
// `firstComment`, if set, is applied to the Instagram target only — Zernio
// auto-posts it as a comment on that platform's post right after it goes
// live (Instagram-specific; other platforms ignore it).
async function createZernioPost({ content, mediaUrl, mediaType, platformTargets, scheduledFor, timezone, firstComment }) {
  if (!ZERNIO_API_KEY) throw new Error('Missing ZERNIO_API_KEY');
  if (!Array.isArray(platformTargets) || !platformTargets.length) {
    throw new Error('Missing platformTargets — need at least one { platform, accountId }');
  }
  for (const t of platformTargets) {
    if (!t.accountId) throw new Error(`Missing Zernio accountId for platform "${t.platform}"`);
  }

  const body = {
    content,
    mediaItems: mediaUrl ? [{ url: mediaUrl, type: mediaType }] : [],
    platforms: platformTargets.map(({ platform, accountId }) => {
      const entry = { platform, accountId };

      if (platform === 'instagram') {
        const instagramData = {};

        // Video posts need shareToFeed to also land in the main feed —
        // without it a video-type post only goes out as a Reel. Feed
        // IMAGE posts don't need this as long as the aspect ratio is
        // within Instagram's 0.8–1.91 range, which LAYOUT_POST
        // (1080x1350, exactly 4:5 = 0.8) already satisfies.
        if (mediaType === 'video') instagramData.shareToFeed = true;

        if (firstComment) instagramData.firstComment = firstComment;

        if (Object.keys(instagramData).length) entry.platformSpecificData = instagramData;
      }

      return entry;
    })
  };
  if (scheduledFor) {
    body.scheduledFor = scheduledFor;
    body.timezone = timezone || 'UTC';
  } else {
    body.publishNow = true;
  }

  // TikTok is a special case: settings go at the TOP LEVEL as `tiktokSettings`,
  // not inside platforms[].platformSpecificData like other platforms — and
  // content_preview_confirmed / express_consent_given are hard requirements,
  // TikTok rejects the post without them. This applies once per post
  // regardless of how many other platforms are also targeted.
  if (platformTargets.some(t => t.platform === 'tiktok')) {
    body.tiktokSettings = {
      privacy_level: ZERNIO_TIKTOK_PRIVACY_LEVEL,
      allow_comment: ZERNIO_TIKTOK_ALLOW_COMMENT,
      content_preview_confirmed: true,
      express_consent_given: true
    };
    if (mediaType === 'video') {
      body.tiktokSettings.allow_duet = ZERNIO_TIKTOK_ALLOW_DUET;
      body.tiktokSettings.allow_stitch = ZERNIO_TIKTOK_ALLOW_STITCH;
    } else if (mediaType === 'image') {
      // TikTok treats non-video posts as a photo carousel and needs to be told so.
      body.tiktokSettings.media_type = 'photo';
    }
  }

  const res = await fetch(`${ZERNIO_BASE}/posts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ZERNIO_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`Zernio post creation failed: ${res.status} ${await res.text()}`);

  const data = await res.json();
  return data.post || data;
}

// Builds the Zernio caption text. IMPORTANT: this is intentionally NOT
// `hook + copy`. The hook already appears baked into the poster/video as
// on-screen text (see buildOverlaySvg) — repeating it here duplicated the
// same line twice in the caption. The caption should only carry NEW
// information: the copy plus the CTA, e.g.:
//   "Telegram messages get read in minutes, not buried in a promo tab.
//
//    Link in bio"
// If `copy` itself happens to restate the hook, that's a batch-content
// issue, not this function's job to fix — write copy as a distinct
// supporting line when drafting your Query | Hook | Copy | CTA batches.
// No hashtags — captions are copy + CTA only.
//
// TikTok photo/slideshow posts use the ENTIRE caption as the literal
// slideshow title, hard-capped by TikTok at 90 characters — post it any
// longer and Zernio 400s with TIKTOK_PHOTO_TITLE_TOO_LONG. Video posts have
// no such cap (2,200 chars). This function is the single place captions get
// assembled, so it's also the single place that enforces the limit — pass
// mediaKind through and it's structurally impossible for a photo caption to
// ever exceed 90 chars again, no matter how long copy/cta happen to be.
const TIKTOK_PHOTO_CAPTION_LIMIT = 90;

function truncateAtWordBoundary(text, maxLength) {
  if (text.length <= maxLength) return text;
  const sliced = text.slice(0, maxLength - 1); // reserve 1 char for the ellipsis
  const lastSpace = sliced.lastIndexOf(' ');
  const trimmed = lastSpace > 0 ? sliced.slice(0, lastSpace) : sliced;
  return trimmed.trim() + '…';
}

function buildCaption({ copy, cta, mediaKind, platformTargets = [] }) {
  const parts = [];
  if (copy && copy.trim()) parts.push(copy.trim());
  if (cta && cta.trim()) parts.push(cta.trim());

  const isPhoto = mediaKind !== 'video'; // treat missing/unknown mediaKind as photo — the stricter, safer default
  const caption = parts.join(isPhoto ? ' — ' : '\n\n');

  // The 90-char cap is a TikTok-photo-only rule (TikTok uses the whole
  // caption as the slideshow title). Only enforce it when TikTok is
  // actually one of the targets on this post — Instagram has no such
  // limit (2,200 chars), so an Instagram-only or TikTok-video post
  // shouldn't get needlessly truncated.
  const needsTiktokCap = isPhoto && platformTargets.some(t => t.platform === 'tiktok');

  if (needsTiktokCap && caption.length > TIKTOK_PHOTO_CAPTION_LIMIT) {
    return truncateAtWordBoundary(caption, TIKTOK_PHOTO_CAPTION_LIMIT);
  }
  return caption;
}

// Generates the poster (image or short video), uploads it to Zernio, and
// schedules the post at `scheduledFor` (ISO string, paired with `timezone`).
// mediaKind: 'image' (default, X/portrait layout) or 'video' (TikTok, 9:16 static clip)
async function generateAndSchedule({
  query, hook, copy, cta, orientation,
  platformTargets, scheduledFor, timezone,
  mediaKind = 'image', videoSeconds = 3, firstComment
}) {
  const photo = await searchPexelsPhoto(query, PEXELS_API_KEY, { orientation });
  const layout = mediaKind === 'video' ? LAYOUT_VIDEO : LAYOUT_POST;

  const imageBuffer = await generatePosterImage({
    photoUrl: photo.photoUrl,
    hook,
    copy,
    cta,
    layout
  });

  const safeSlug = (hook || query).replace(/\s+/g, '_').slice(0, 40);
  let publicUrl, zernioMediaType, contentType, buffer;

  if (mediaKind === 'video') {
    const duration = Math.min(Math.max(parseInt(videoSeconds, 10) || 3, 3), 10); // clamp 3-10s (TikTok's API minimum is 3s; 10s is a safe ceiling)
    buffer = await imageToVideo(imageBuffer, layout, duration);
    contentType = 'video/mp4';
    zernioMediaType = 'video';
    publicUrl = await uploadToZernio(buffer, `${safeSlug}_${Date.now()}.mp4`, contentType);
  } else {
    buffer = imageBuffer;
    contentType = 'image/jpeg';
    zernioMediaType = 'image';
    publicUrl = await uploadToZernio(buffer, `${safeSlug}_${Date.now()}.jpg`, contentType);
  }

  const post = await createZernioPost({
    content: buildCaption({ copy, cta, mediaKind, platformTargets }),
    mediaUrl: publicUrl,
    mediaType: zernioMediaType,
    platformTargets,
    scheduledFor,
    timezone,
    firstComment: resolveFirstComment(firstComment)
  });

  return {
    hook,
    photographer: photo.photographer,
    mediaKind,
    publicUrl,
    scheduledFor,
    platforms: platformTargets.map(t => t.platform),
    postId: post._id || post.id || null,
    status: post.status || null
  };
}

// ── Batch job queue ──────────────────────────────────────────────
// Jobs are enqueued instantly by /schedule-batch (no generation happens
// yet). A background ticker wakes up every 30s and generates+uploads+
// schedules only the jobs whose `generateAt` time has arrived — so a
// 20-item batch spreads its Pexels/ffmpeg/Zernio work across the whole
// window instead of doing it all in one blocking request.
let queue = [];
let isProcessingQueue = false;

async function loadQueue() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const raw = await fs.readFile(QUEUE_FILE, 'utf8');
    queue = JSON.parse(raw);
  } catch {
    queue = [];
  }
}

async function saveQueue() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(QUEUE_FILE, JSON.stringify(queue, null, 2));
}

async function processDueJobs() {
  if (isProcessingQueue) return; // avoid overlapping ticks
  isProcessingQueue = true;
  try {
    const now = Date.now();
    const due = queue.filter(j => j.status === 'pending' && new Date(j.generateAt).getTime() <= now);

    // Sequential on purpose: one job's ffmpeg render at a time keeps
    // memory/CPU predictable on small hosting tiers.
    for (const job of due) {
      job.status = 'processing';
      await saveQueue();

      try {
        const result = await generateAndSchedule({
          query: job.query,
          hook: job.hook,
          copy: job.copy,
          cta: job.cta,
          orientation: job.orientation,
          platformTargets: job.platforms,
          scheduledFor: job.scheduledFor,
          timezone: job.timezone,
          mediaKind: job.mediaKind,
          videoSeconds: job.videoSeconds,
          firstComment: job.firstComment
        });
        job.status = 'done';
        job.result = result;
      } catch (err) {
        job.status = 'failed';
        job.error = err.message;
      }
      await saveQueue();
    }
  } finally {
    isProcessingQueue = false;
  }
}

// ── Routes ───────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.send(`
    <html>
      <head>
        <style>
          body {
            font-family: 'Segoe UI', sans-serif;
            max-width: 560px;
            margin: 40px auto;
            padding: 0 20px;
            background: linear-gradient(160deg, #0b1220 0%, #142033 100%);
            color: #e6edf7;
            min-height: 100vh;
          }
          h2 {
            color: #ffffff;
            border-bottom: 2px solid #2563eb;
            padding-bottom: 10px;
          }
          h3 { color: #93c5fd; margin-top: 40px; }
          label {
            display: block;
            margin-top: 16px;
            margin-bottom: 6px;
            font-size: 14px;
            font-weight: 600;
            color: #93c5fd;
          }
          input, textarea, select {
            width: 100%;
            padding: 10px 12px;
            box-sizing: border-box;
            background: #1a2740;
            border: 1px solid #2d4066;
            border-radius: 8px;
            color: #e6edf7;
            font-size: 15px;
          }
          input::placeholder, textarea::placeholder { color: #6b84ab; }
          input:focus, textarea:focus, select:focus {
            outline: none;
            border-color: #3b82f6;
            box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.25);
          }
          button {
            margin-top: 24px;
            width: 100%;
            padding: 12px 20px;
            background: #2563eb;
            color: #ffffff;
            border: none;
            border-radius: 8px;
            font-size: 16px;
            font-weight: 600;
            cursor: pointer;
            transition: background 0.15s ease;
          }
          button:hover { background: #1d4ed8; }
          .row { display: flex; gap: 12px; }
          .row > div { flex: 1; }
          .hint { font-size: 12px; color: #6b84ab; margin-top: 4px; }

          .stat-pills { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0; }
          .pill {
            font-size: 12px; font-weight: 600; padding: 5px 10px; border-radius: 999px;
            background: #1a2740; border: 1px solid #2d4066; color: #e6edf7;
          }
          .pill.done { color: #4ade80; border-color: #22582f; }
          .pill.failed { color: #f87171; border-color: #5c2323; }
          .pill.pending, .pill.processing { color: #fbbf24; border-color: #5c4a1f; }

          #jobsFilters { display: flex; gap: 8px; margin-top: 12px; }
          #jobsFilters select { flex: 1; }

          table#jobsTable {
            width: 100%;
            border-collapse: collapse;
            margin-top: 10px;
            font-size: 12px;
          }
          table#jobsTable th, table#jobsTable td {
            text-align: left;
            padding: 7px 8px;
            border-bottom: 1px solid #2d4066;
            vertical-align: top;
          }
          table#jobsTable th {
            color: #93c5fd;
            font-weight: 600;
            position: sticky;
            top: 0;
            background: #101c30;
          }
          .status-badge {
            display: inline-block; padding: 2px 8px; border-radius: 6px;
            font-size: 11px; font-weight: 700; text-transform: uppercase;
          }
          .status-badge.done { background: #143820; color: #4ade80; }
          .status-badge.failed { background: #3a1616; color: #f87171; }
          .status-badge.pending, .status-badge.processing { background: #3a2f0f; color: #fbbf24; }
          .error-text { color: #f87171; font-size: 11px; }
          #jobsTableWrap { max-height: 420px; overflow-y: auto; border: 1px solid #2d4066; border-radius: 8px; }
        </style>
      </head>
      <body>
        <h2>Marketing Poster Generator</h2>
        <form action="/generate" method="GET" target="_blank">
          <label>Pexels search query</label>
          <input name="query" placeholder="coffee shop morning" required/>

          <label>Hook / headline</label>
          <input name="hook" placeholder="Your mornings just got better" required/>

          <label>Copy (supporting line — must add NEW info, not restate the hook)</label>
          <textarea name="copy" rows="2" placeholder="Fresh roasted, delivered to your door."></textarea>

          <label>CTA button text</label>
          <input name="cta" placeholder="Shop Now" value="Learn More"/>

          <label>Orientation</label>
          <select name="orientation">
            <option value="portrait">Portrait</option>
            <option value="landscape">Landscape</option>
            <option value="square">Square</option>
          </select>

          <label>Video duration (sec, 3-10 — only applies to "Generate Video")</label>
          <input name="seconds" type="number" min="3" max="10" value="3"/>

          <button type="submit" formaction="/generate">Generate Image (X)</button>
          <button type="submit" formaction="/generate-video" style="margin-top:10px; background:#1e3a8a;">Generate Video (TikTok)</button>
        </form>

        <h3>Batch Schedule to Zernio</h3>
        <p class="hint">One poster per line, format: <strong>Query | Hook | Copy | CTA | FirstComment</strong></p>
        <p class="hint">Caption posted to Zernio = Copy + CTA only, no hashtags. The Hook is baked into the image/video as on-screen text and is never repeated in the caption.</p>
        <p class="hint">FirstComment is optional and Instagram-only (auto-posted right after the post goes live). Leave it blank to skip, or use <strong>{hashtags}</strong> anywhere in it to drop in a rotating set of hashtags from the pool, e.g. "Link in bio! {hashtags}".</p>
        <textarea id="batchList" rows="8" placeholder="coffee shop morning | Your mornings just got better | Fresh roasted, delivered. | Shop Now | Link in bio! {hashtags}
skincare routine | Glow starts here | Clinically tested, dermatologist approved. | Try It Free | {hashtags}"></textarea>

        <label>Media type</label>
        <select id="batchMediaKind">
          <option value="image">Image (X)</option>
          <option value="video">Video (TikTok)</option>
        </select>

        <div class="row">
          <div>
            <label>Interval (minutes apart)</label>
            <input id="batchInterval" type="number" min="1" value="10"/>
          </div>
          <div id="batchVideoSecondsWrap" style="display:none;">
            <label>Video length (sec, 3-10)</label>
            <input id="batchVideoSeconds" type="number" min="3" max="10" value="3"/>
          </div>
        </div>

        <label>Start time</label>
        <input id="batchStart" type="datetime-local"/>

        <label>Generate each post this many minutes before its slot</label>
        <input id="batchLeadMinutes" type="number" min="1" value="5"/>
        <p class="hint">Media isn't rendered upfront — each item is generated and uploaded shortly before it's due, spreading the work out over the whole run.</p>

        <label>Post to</label>
        <p class="hint">Fill in an account ID for each platform you want this batch posted to — same generated media goes to all of them in one Zernio post. Leave a field blank to skip that platform.</p>
        <div class="row">
          <div>
            <label>TikTok account ID</label>
            <input id="batchTiktokAccountId" placeholder="acc_xyz789"/>
          </div>
          <div>
            <label>Instagram account ID</label>
            <input id="batchInstagramAccountId" placeholder="acc_abc123"/>
          </div>
        </div>
        <p class="hint">Remembered in this browser after you type them once.</p>

        <button id="batchSubmit">Schedule Batch</button>
        <p class="hint" id="batchProgress"></p>

        <h3>Analytics — All Posts</h3>
        <p class="hint">Every job ever queued, pulled from the server so it survives a page reload.</p>
        <div class="stat-pills" id="statPills"></div>

        <div id="jobsFilters">
          <select id="filterStatus">
            <option value="">All statuses</option>
            <option value="done">Done</option>
            <option value="failed">Failed</option>
            <option value="processing">Processing</option>
            <option value="pending">Pending</option>
          </select>
          <select id="filterPlatform">
            <option value="">All platforms</option>
            <option value="tiktok">TikTok</option>
            <option value="instagram">Instagram</option>
            <option value="twitter">X / Twitter</option>
          </select>
          <button id="refreshJobs" style="margin-top:0; width:auto; padding:8px 14px;">Refresh</button>
        </div>

        <div id="jobsTableWrap">
          <table id="jobsTable">
            <thead>
              <tr>
                <th>Status</th><th>Hook</th><th>Media</th><th>Platform</th>
                <th>Slot time</th><th>Detail</th>
              </tr>
            </thead>
            <tbody id="jobsTableBody"></tbody>
          </table>
        </div>

        <script>
          const btn = document.getElementById('batchSubmit');
          const progressEl = document.getElementById('batchProgress');
          const mediaKindSel = document.getElementById('batchMediaKind');
          const videoSecondsWrap = document.getElementById('batchVideoSecondsWrap');
          const statPillsEl = document.getElementById('statPills');
          const jobsBodyEl = document.getElementById('jobsTableBody');
          const filterStatusEl = document.getElementById('filterStatus');
          const filterPlatformEl = document.getElementById('filterPlatform');
          const refreshBtn = document.getElementById('refreshJobs');
          const tiktokAccountIdEl = document.getElementById('batchTiktokAccountId');
          const instagramAccountIdEl = document.getElementById('batchInstagramAccountId');

          // Remember each platform's account ID in this browser so they don't
          // need to be retyped every visit.
          const savedTiktokAccountId = localStorage.getItem('zernioTiktokAccountId') || '${ZERNIO_DEFAULT_PLATFORM === 'tiktok' ? ZERNIO_DEFAULT_ACCOUNT_ID : ''}';
          const savedInstagramAccountId = localStorage.getItem('zernioInstagramAccountId') || '${ZERNIO_DEFAULT_PLATFORM === 'instagram' ? ZERNIO_DEFAULT_ACCOUNT_ID : ''}';
          if (savedTiktokAccountId) tiktokAccountIdEl.value = savedTiktokAccountId;
          if (savedInstagramAccountId) instagramAccountIdEl.value = savedInstagramAccountId;

          tiktokAccountIdEl.addEventListener('input', () => {
            localStorage.setItem('zernioTiktokAccountId', tiktokAccountIdEl.value.trim());
          });
          instagramAccountIdEl.addEventListener('input', () => {
            localStorage.setItem('zernioInstagramAccountId', instagramAccountIdEl.value.trim());
          });

          let pollTimer = null;
          let autoRefreshTimer = null;

          mediaKindSel.addEventListener('change', () => {
            videoSecondsWrap.style.display = mediaKindSel.value === 'video' ? 'block' : 'none';
          });

          function escapeHtml(str) {
            return String(str || '').replace(/[&<>"']/g, c => (
              { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
            ));
          }

          // Pulls the full analytics feed from the server (survives reloads,
          // since it's read straight from the persisted job queue on disk).
          async function loadAnalytics() {
            const params = new URLSearchParams();
            if (filterStatusEl.value) params.set('status', filterStatusEl.value);
            if (filterPlatformEl.value) params.set('platform', filterPlatformEl.value);
            params.set('limit', '200');

            try {
              const res = await fetch('/jobs?' + params.toString());
              const data = await res.json();
              renderAnalytics(data);
            } catch (err) {
              jobsBodyEl.innerHTML = '<tr><td colspan="6">Failed to load: ' + escapeHtml(err.message) + '</td></tr>';
            }
          }

          function renderAnalytics(data) {
            const s = data.summary;
            statPillsEl.innerHTML =
              '<span class="pill">' + s.total + ' total</span>' +
              '<span class="pill done">' + s.done + ' done</span>' +
              '<span class="pill failed">' + s.failed + ' failed</span>' +
              '<span class="pill processing">' + s.processing + ' processing</span>' +
              '<span class="pill pending">' + s.pending + ' pending</span>';

            if (!data.jobs.length) {
              jobsBodyEl.innerHTML = '<tr><td colspan="6">No posts queued yet.</td></tr>';
              return;
            }

            jobsBodyEl.innerHTML = data.jobs.map(j => {
              const detail = j.status === 'failed'
                ? '<span class="error-text">' + escapeHtml(j.error || 'unknown error') + '</span>'
                : j.status === 'done'
                  ? (j.publicUrl ? '<a href="' + escapeHtml(j.publicUrl) + '" target="_blank" style="color:#93c5fd;">media</a>' : 'posted')
                  : 'generates ' + escapeHtml((j.generateAt || '').replace('T', ' ').slice(0, 16));

              return '<tr>' +
                '<td><span class="status-badge ' + j.status + '">' + j.status + '</span></td>' +
                '<td>' + escapeHtml(j.hook) + '</td>' +
                '<td>' + escapeHtml(j.mediaKind) + '</td>' +
                '<td>' + escapeHtml((j.platforms || []).join(', ')) + '</td>' +
                '<td>' + escapeHtml((j.scheduledFor || '').replace('T', ' ').slice(0, 16)) + '</td>' +
                '<td>' + detail + '</td>' +
                '</tr>';
            }).join('');
          }

          filterStatusEl.addEventListener('change', loadAnalytics);
          filterPlatformEl.addEventListener('change', loadAnalytics);
          refreshBtn.addEventListener('click', loadAnalytics);

          async function pollBatch(batchId) {
            try {
              const res = await fetch('/batch-status/' + batchId);
              const data = await res.json();
              loadAnalytics();

              if (data.pending === 0 && data.processing === 0) {
                progressEl.textContent = 'Batch complete.';
                clearInterval(pollTimer);
                pollTimer = null;
              }
            } catch (err) {
              progressEl.textContent = 'Status check failed: ' + err.message;
            }
          }

          btn.addEventListener('click', async () => {
            const lines = document.getElementById('batchList').value
              .split('\\n')
              .map(l => l.trim())
              .filter(Boolean);

            const items = lines.map(line => {
              const parts = line.split('|').map(p => p.trim());
              return {
                query: parts[0] || '',
                hook: parts[1] || '',
                copy: parts[2] || '',
                cta: parts[3] || 'Learn More',
                firstComment: parts[4] || ''
              };
            }).filter(i => i.query && i.hook);

            if (!items.length) {
              progressEl.textContent = 'No valid lines found. Use: Query | Hook | Copy | CTA | FirstComment';
              return;
            }

            const startVal = document.getElementById('batchStart').value;
            if (!startVal) {
              progressEl.textContent = 'Pick a start time.';
              return;
            }

            const mediaKind = mediaKindSel.value;

            const platforms = [];
            const tiktokId = tiktokAccountIdEl.value.trim();
            const instagramId = instagramAccountIdEl.value.trim();
            if (tiktokId) platforms.push({ platform: 'tiktok', accountId: tiktokId });
            if (instagramId) platforms.push({ platform: 'instagram', accountId: instagramId });

            if (!platforms.length) {
              progressEl.textContent = 'Enter at least one account ID (TikTok and/or Instagram).';
              return;
            }

            const payload = {
              items,
              mediaKind,
              videoSeconds: parseInt(document.getElementById('batchVideoSeconds').value, 10) || 3,
              intervalMinutes: parseInt(document.getElementById('batchInterval').value, 10) || 10,
              leadMinutes: parseInt(document.getElementById('batchLeadMinutes').value, 10) || 5,
              startTime: new Date(startVal).toISOString(),
              platforms
            };

            btn.disabled = true;
            btn.textContent = 'Queuing ' + items.length + ' posts...';
            progressEl.textContent = 'Queuing...';
            if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }

            try {
              const res = await fetch('/schedule-batch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
              });
              const data = await res.json();

              if (!res.ok) {
                progressEl.textContent = 'Error: ' + (data.error || 'unknown error');
                return;
              }

              progressEl.textContent = 'Queued. Generating each post shortly before its slot — see the Analytics table below for live status.';
              loadAnalytics();
              pollBatch(data.batchId);
              pollTimer = setInterval(() => pollBatch(data.batchId), 5000);
            } catch (err) {
              progressEl.textContent = 'Error: ' + err.message;
            } finally {
              btn.disabled = false;
              btn.textContent = 'Schedule Batch';
            }
          });

          // Load history immediately on page open, and keep it fresh in the
          // background in case jobs are firing from a previous session/reload.
          loadAnalytics();
          autoRefreshTimer = setInterval(loadAnalytics, 15000);
        </script>
      </body>
    </html>
  `);
});

app.get('/generate', async (req, res) => {
  try {
    const { query, hook, copy, cta, orientation } = req.query;
    if (!query) return res.status(400).json({ error: 'query param is required — this is your Pexels search term' });
    if (!hook) return res.status(400).json({ error: 'hook query param is required — write your own headline' });

    const photo = await searchPexelsPhoto(query, PEXELS_API_KEY, { orientation });

    const imageBuffer = await generatePosterImage({
      photoUrl: photo.photoUrl,
      hook,
      copy,
      cta,
      layout: LAYOUT_POST
    });

    res.set('Content-Type', 'image/jpeg');
    res.set('Content-Disposition', `inline; filename="${hook.replace(/\s+/g, '_').slice(0, 40)}.jpg"`);
    res.send(imageBuffer);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// TikTok-ready short video: same pipeline, vertical 9:16 layout,
// held completely still for the clip's duration (no zoom/pan).
app.get('/generate-video', async (req, res) => {
  try {
    const { query, hook, copy, cta, orientation, seconds } = req.query;
    if (!query) return res.status(400).json({ error: 'query param is required — this is your Pexels search term' });
    if (!hook) return res.status(400).json({ error: 'hook query param is required — write your own headline' });

    const photo = await searchPexelsPhoto(query, PEXELS_API_KEY, { orientation });

    const imageBuffer = await generatePosterImage({
      photoUrl: photo.photoUrl,
      hook,
      copy,
      cta,
      layout: LAYOUT_VIDEO
    });

    const duration = Math.min(Math.max(parseInt(seconds, 10) || 3, 2), 10);
    const videoBuffer = await imageToVideo(imageBuffer, LAYOUT_VIDEO, duration);

    res.set('Content-Type', 'video/mp4');
    res.set('Content-Disposition', `inline; filename="${hook.replace(/\s+/g, '_').slice(0, 40)}.mp4"`);
    res.send(videoBuffer);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Batch schedule: takes a list of { query, hook, copy, cta } items and
// enqueues one job per item. Each job only generates its poster/video,
// uploads it to Zernio, and creates the scheduled post once `generateAt`
// arrives — by default `leadMinutes` before its `scheduledFor` slot —
// instead of doing all the heavy work upfront. Returns immediately with
// a batchId to poll.
//
// Body:
// {
//   items: [{ query, hook, copy, cta, firstComment?, orientation?, mediaKind? }, ...],
//   mediaKind: "image" | "video",     // default media kind, "image" if omitted
//   videoSeconds: 3,                  // static clip length, 3-10s, video only
//   intervalMinutes: 10,              // spacing between each post's scheduledFor
//   leadMinutes: 5,                   // how long before scheduledFor to generate+upload
//   startTime: "2026-08-14T18:00:00.000Z",
//   platforms: [{ platform: "tiktok", accountId: "acc_xyz789" }, { platform: "instagram", accountId: "acc_abc123" }],
//   timezone: "America/New_York"      // optional, defaults to UTC
// }
// Every item in the batch posts to ALL platforms listed in `platforms` —
// the same generated image/video is uploaded once and referenced in a
// single Zernio post that targets every platform at once.
app.post('/schedule-batch', async (req, res) => {
  try {
    const {
      items, intervalMinutes, startTime,
      platforms, timezone,
      mediaKind, videoSeconds, leadMinutes
    } = req.body || {};

    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ error: 'items must be a non-empty array of { query, hook }' });
    }
    if (!startTime) return res.status(400).json({ error: 'startTime is required (ISO datetime)' });
    if (!Array.isArray(platforms) || !platforms.length) {
      return res.status(400).json({ error: 'platforms is required — an array of { platform, accountId }' });
    }

    // Zernio's platform field is a lowercase-only enum — normalize so a form
    // typo like "Tiktok" or "TIKTOK " doesn't fail every job in the batch.
    const ZERNIO_PLATFORMS = [
      'tiktok', 'instagram', 'facebook', 'youtube', 'linkedin', 'twitter',
      'threads', 'pinterest', 'reddit', 'bluesky', 'googlebusiness',
      'telegram', 'snapchat', 'whatsapp', 'discord', 'slack'
    ];
    const normalizedTargets = [];
    for (const t of platforms) {
      const normalizedPlatform = String(t.platform || '').trim().toLowerCase();
      if (!ZERNIO_PLATFORMS.includes(normalizedPlatform)) {
        return res.status(400).json({
          error: `platform "${t.platform}" is not valid — must be one of: ${ZERNIO_PLATFORMS.join(', ')}`
        });
      }
      if (!t.accountId || !String(t.accountId).trim()) {
        return res.status(400).json({ error: `accountId is required for platform "${normalizedPlatform}"` });
      }
      normalizedTargets.push({ platform: normalizedPlatform, accountId: String(t.accountId).trim() });
    }

    const defaultMediaKind = mediaKind === 'video' ? 'video' : 'image';
    const spacingMs = Math.max(parseInt(intervalMinutes, 10) || 10, 1) * 60 * 1000;
    const leadMs = Math.max(parseInt(leadMinutes, 10) || 5, 1) * 60 * 1000;
    const startMs = new Date(startTime).getTime();
    if (Number.isNaN(startMs)) return res.status(400).json({ error: 'startTime is not a valid date' });

    const batchId = crypto.randomUUID();
    const now = Date.now();

    const newJobs = items.map(item => {
      const idx = items.indexOf(item);
      const scheduledForMs = startMs + idx * spacingMs;
      const scheduledForIso = new Date(scheduledForMs).toISOString().slice(0, 19);

      // If the slot is sooner than the requested lead time, generate right away
      // instead of computing a generateAt time in the past.
      const generateAtMs = Math.max(scheduledForMs - leadMs, now);
      const itemMediaKind = item.mediaKind === 'video' || item.mediaKind === 'image'
        ? item.mediaKind
        : defaultMediaKind;

      const hasRequiredFields = Boolean(item.query && item.hook);

      return {
        id: crypto.randomUUID(),
        batchId,
        createdAt: new Date(now).toISOString(),
        query: item.query || '',
        hook: item.hook || '',
        copy: item.copy || '',
        cta: item.cta || 'Learn More',
        firstComment: item.firstComment || '',
        orientation: item.orientation || 'portrait',
        mediaKind: itemMediaKind,
        videoSeconds,
        platforms: normalizedTargets,
        timezone,
        scheduledFor: scheduledForIso,
        generateAt: new Date(generateAtMs).toISOString(),
        status: hasRequiredFields ? 'pending' : 'failed',
        error: hasRequiredFields ? null : 'Each item needs a query and hook',
        result: null
      };
    });

    queue.push(...newJobs);
    await saveQueue();

    // Kick off a check right away in case some jobs are already due
    // (e.g. leadMinutes longer than the gap to the first slot).
    processDueJobs();

    res.json({
      batchId,
      queued: newJobs.length,
      jobs: newJobs.map(j => ({
        id: j.id, hook: j.hook, mediaKind: j.mediaKind,
        scheduledFor: j.scheduledFor, generateAt: j.generateAt, status: j.status
      }))
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Poll this to see progress on a batch: how many jobs are pending
// (waiting for their generateAt time), processing, done, or failed.
app.get('/batch-status/:batchId', (req, res) => {
  const jobs = queue.filter(j => j.batchId === req.params.batchId);
  if (!jobs.length) return res.status(404).json({ error: 'Batch not found' });

  res.json({
    batchId: req.params.batchId,
    total: jobs.length,
    pending: jobs.filter(j => j.status === 'pending').length,
    processing: jobs.filter(j => j.status === 'processing').length,
    done: jobs.filter(j => j.status === 'done').length,
    failed: jobs.filter(j => j.status === 'failed').length,
    jobs: jobs.map(j => ({
      id: j.id, hook: j.hook, mediaKind: j.mediaKind, platforms: (j.platforms || []).map(t => t.platform),
      scheduledFor: j.scheduledFor, generateAt: j.generateAt,
      status: j.status, error: j.error, result: j.result
    }))
  });
});

// All past batch runs, newest first — this is what survives a page reload.
// The queue itself is persisted to disk, so this reflects everything ever
// submitted, not just what's in the current browser session.
app.get('/batches', (req, res) => {
  const byBatch = {};
  for (const j of queue) {
    if (!byBatch[j.batchId]) {
      byBatch[j.batchId] = {
        batchId: j.batchId,
        createdAt: j.createdAt,
        platforms: (j.platforms || []).map(t => t.platform),
        total: 0, pending: 0, processing: 0, done: 0, failed: 0
      };
    }
    const b = byBatch[j.batchId];
    b.total++;
    b[j.status]++;
  }
  const batches = Object.values(byBatch).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json({ batches });
});

// Flat, filterable feed of every job ever queued — the actual analytics view.
// Query params: ?status=done|failed|pending|processing, ?platform=tiktok, ?limit=100
app.get('/jobs', (req, res) => {
  const { status, platform, limit } = req.query;
  let jobs = [...queue];

  if (status) jobs = jobs.filter(j => j.status === status);
  if (platform) jobs = jobs.filter(j => (j.platforms || []).some(t => t.platform === platform));

  jobs.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  if (limit) jobs = jobs.slice(0, Math.max(parseInt(limit, 10) || 100, 1));

  const summary = {
    total: queue.length,
    pending: queue.filter(j => j.status === 'pending').length,
    processing: queue.filter(j => j.status === 'processing').length,
    done: queue.filter(j => j.status === 'done').length,
    failed: queue.filter(j => j.status === 'failed').length
  };

  res.json({
    summary,
    count: jobs.length,
    jobs: jobs.map(j => ({
      id: j.id, batchId: j.batchId, createdAt: j.createdAt,
      hook: j.hook, mediaKind: j.mediaKind, platforms: (j.platforms || []).map(t => t.platform),
      scheduledFor: j.scheduledFor, generateAt: j.generateAt,
      status: j.status, error: j.error,
      postId: j.result ? j.result.postId : null,
      publicUrl: j.result ? j.result.publicUrl : null
    }))
  });
});

loadQueue()
  .then(() => processDueJobs()) // in case any persisted jobs were already due at boot
  .then(() => {
    setInterval(processDueJobs, 30 * 1000); // check for due jobs every 30s
    app.listen(PORT, () => {
      console.log(`Marketing poster generator running at http://localhost:${PORT}`);
    });
  })
  .catch(err => {
    console.error('Failed to start:', err);
    process.exit(1);
  });
