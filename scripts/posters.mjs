// Platform-styled Top 10 posters: the title's poster with a big outlined rank
// number and a label in the platform's colours. Only colours and shapes are
// used as cues; no logos or official artwork.
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const W = 342, H = 513;

// bg/bg2: label gradient, fg: label text, stroke: rank outline, frame: border
export const STYLES = {
  netflix:     { label: 'NETFLIX', bg: '#E50914', bg2: '#B20710', fg: '#FFFFFF', stroke: '#E50914', frame: '#141414' },
  prime:       { label: 'PRIME VIDEO', bg: '#00A8E1', bg2: '#1A98FF', fg: '#FFFFFF', stroke: '#00A8E1', frame: '#0F171E' },
  disney:      { label: 'DISNEY+', bg: '#0E2A8A', bg2: '#1F80E0', fg: '#FFFFFF', stroke: '#3BA8FF', frame: '#0A1336' },
  hbomax:      { label: 'HBO MAX', bg: '#002BE7', bg2: '#7A2BF5', fg: '#FFFFFF', stroke: '#5B4BFF', frame: '#05061A' },
  appletv:     { label: 'APPLE TV+', bg: '#F5F5F7', bg2: '#D2D2D7', fg: '#1D1D1F', stroke: '#F5F5F7', frame: '#000000' },
  hulu:        { label: 'HULU', bg: '#1CE783', bg2: '#12C46C', fg: '#0B0C0F', stroke: '#1CE783', frame: '#0B0C0F' },
  paramount:   { label: 'PARAMOUNT+', bg: '#0064FF', bg2: '#0047B3', fg: '#FFFFFF', stroke: '#2E86FF', frame: '#00163F' },
  peacock:     { label: 'PEACOCK', bg: '#000000', bg2: '#1A1A1A', fg: '#FFC600', stroke: '#FFC600', frame: '#000000' },
  skyshowtime: { label: 'SKYSHOWTIME', bg: '#6C2BD9', bg2: '#C2187A', fg: '#FFFFFF', stroke: '#B03BE0', frame: '#1A0B2E' },
  viaplay:     { label: 'VIAPLAY', bg: '#FF1F4B', bg2: '#C4002E', fg: '#FFFFFF', stroke: '#FF1F4B', frame: '#1C0610' },
  crunchyroll: { label: 'CRUNCHYROLL', bg: '#F47521', bg2: '#E0560F', fg: '#FFFFFF', stroke: '#F47521', frame: '#1A1A1A' },
  svtplay:     { label: 'SVT PLAY', bg: '#1EB16E', bg2: '#0F8A52', fg: '#FFFFFF', stroke: '#1EB16E', frame: '#0A1F15' },
  tv4play:     { label: 'TV4 PLAY', bg: '#E0001B', bg2: '#A80014', fg: '#FFFFFF', stroke: '#E0001B', frame: '#1A0003' },
  trending:    { label: 'TRENDING', bg: '#FF8A00', bg2: '#FF3D00', fg: '#FFFFFF', stroke: '#FF8A00', frame: '#1A0E00' },
};

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function overlaySvg(style, rank, kindLabel) {
  const s = STYLES[style] || STYLES.trending;
  const num = String(rank);
  const size = num.length > 1 ? 128 : 150;
  const label = style === 'trending' ? `TRENDING · #${num}` : `${s.label} · TOP 10`;
  const labelW = Math.min(W - 20, Math.round(label.length * 9.6 + 24));
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <defs>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#000" stop-opacity="0"/>
      <stop offset="1" stop-color="#000" stop-opacity="0.88"/>
    </linearGradient>
    <linearGradient id="pill" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="${s.bg}"/><stop offset="1" stop-color="${s.bg2}"/>
    </linearGradient>
    <linearGradient id="top" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#000" stop-opacity="0.55"/><stop offset="1" stop-color="#000" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${W}" height="70" fill="url(#top)"/>
  <rect x="0" y="${H - 170}" width="${W}" height="170" fill="url(#fade)"/>
  <rect x="2" y="2" width="${W - 4}" height="${H - 4}" fill="none" stroke="${s.frame}" stroke-width="4"/>
  <rect x="0" y="${H - 6}" width="${W}" height="6" fill="url(#pill)"/>
  <rect x="10" y="10" rx="5" ry="5" width="${labelW}" height="28" fill="url(#pill)"/>
  <text x="21" y="29.5" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-weight="700" font-size="13.5" letter-spacing="0.6" fill="${s.fg}">${esc(label)}</text>
  <text x="6" y="${H - 14}" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-weight="900" font-size="${size}" letter-spacing="-6"
        fill="#0b0b0b" fill-opacity="0.92" stroke="${s.stroke}" stroke-width="7" paint-order="stroke" stroke-linejoin="round">${num}</text>
</svg>`);
}

async function placeholder(style) {
  const s = STYLES[style] || STYLES.trending;
  return sharp({ create: { width: W, height: H, channels: 3, background: s.frame } }).jpeg().toBuffer();
}

// jobs: [{ file, src, style, rank, kind }] ; fetchBuffer(url) -> Buffer
export async function renderPosters(jobs, fetchBuffer, concurrency = 8) {
  let i = 0, ok = 0, failed = 0;
  const srcCache = new Map();
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (i < jobs.length) {
      const j = jobs[i++];
      try {
        let buf = srcCache.get(j.src);
        if (!buf) {
          buf = j.src ? await fetchBuffer(j.src).catch(() => null) : null;
          if (!buf) buf = await placeholder(j.style);
          srcCache.set(j.src, buf);
        }
        const out = await sharp(buf).resize(W, H, { fit: 'cover' })
          .composite([{ input: overlaySvg(j.style, j.rank, j.kind), top: 0, left: 0 }])
          .jpeg({ quality: 80, mozjpeg: true }).toBuffer();
        await fs.mkdir(path.dirname(j.file), { recursive: true });
        await fs.writeFile(j.file, out);
        ok++;
      } catch (e) {
        failed++;
        console.warn(`poster ${path.basename(j.file)} failed: ${e.message}`);
      }
    }
  }));
  return { ok, failed };
}
