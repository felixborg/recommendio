// IMDb and Rotten Tomatoes scores for IMDb ids, cached across runs.
//
// Primary source: MDBList batch API (IMDb, RT critics "tomatoes", RT audience
// "popcorn"), 200 titles per request. Fallback for the IMDb rating only:
// Stremio's Cinemeta, which needs no key.

import fs from 'node:fs/promises';
import path from 'node:path';

const TTL_DAYS = 5;
const MDB = process.env.MDBLIST_BASE || 'https://api.mdblist.com';
const CINEMETA = process.env.CINEMETA_BASE || 'https://v3-cinemeta.strem.io';

const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(+v) ? null : +v);

export function parseMdbItem(item) {
  const out = { imdb: null, rtc: null, rta: null };
  for (const r of item?.ratings || []) {
    const src = String(r.source || '').toLowerCase();
    if (src === 'imdb') out.imdb = num(r.value);
    else if (src === 'tomatoes') out.rtc = num(r.value ?? r.score);
    else if (src === 'popcorn' || src === 'tomatoesaudience' || src === 'audience') out.rta = num(r.value ?? r.score);
  }
  if (out.imdb !== null && (out.imdb <= 0 || out.imdb > 10)) out.imdb = null;
  for (const k of ['rtc', 'rta']) if (out[k] !== null && (out[k] < 0 || out[k] > 100)) out[k] = null;
  return out;
}

export class Ratings {
  constructor(file, { mdbKey, fetchJson }) {
    this.file = file;
    this.mdbKey = mdbKey;
    this.fetchJson = fetchJson;
    this.cache = {};
    this.stats = { mdblist: 0, cinemeta: 0, mdbRequests: 0, errors: 0 };
  }

  async load() {
    try { this.cache = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch {}
  }

  async save() {
    // Drop entries not refreshed for 60 days to keep the file small.
    const cutoff = Date.now() - 60 * 864e5;
    for (const [k, v] of Object.entries(this.cache)) if (v.t < cutoff) delete this.cache[k];
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(this.cache));
  }

  get(id) {
    return this.cache[id] || null;
  }

  stale(id, wantMdb) {
    const c = this.cache[id];
    if (!c) return true;
    const age = Date.now() - c.t;
    // Titles MDBList didn't have yet are retried daily.
    if (wantMdb && c.src !== 'mdblist') return age > 20 * 3600e3;
    return age > TTL_DAYS * 864e5;
  }

  // items: [{ id: 'tt..', type: 'movie'|'series' }]
  async fill(items) {
    const want = new Map();
    for (const it of items) if (this.stale(it.id, !!this.mdbKey)) want.set(it.id, it.type);
    if (!want.size) return;
    console.log(`Ratings: refreshing ${want.size} titles`);

    if (this.mdbKey) {
      for (const type of ['movie', 'series']) {
        const ids = [...want].filter(([, t]) => t === type).map(([id]) => id);
        for (let i = 0; i < ids.length; i += 200) {
          const batch = ids.slice(i, i + 200);
          try {
            this.stats.mdbRequests++;
            const res = await this.fetchJson(
              `${MDB}/imdb/${type === 'movie' ? 'movie' : 'show'}?apikey=${encodeURIComponent(this.mdbKey)}`,
              { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: batch }) },
            );
            const list = Array.isArray(res) ? res : res?.items || res?.results || [];
            for (const item of list) {
              const id = item?.ids?.imdb || item?.imdb_id || item?.imdbid;
              if (!id || !want.has(id)) continue;
              const r = parseMdbItem(item);
              // Keep an older IMDb value if MDBList has none.
              if (r.imdb === null && this.cache[id]?.imdb) r.imdb = this.cache[id].imdb;
              this.cache[id] = { ...r, src: 'mdblist', t: Date.now() };
              this.stats.mdblist++;
              want.delete(id);
            }
          } catch (e) {
            this.stats.errors++;
            console.warn(`MDBList batch failed: ${e.message}`);
          }
        }
      }
    }

    // Whatever is left: IMDb rating from Cinemeta (no key needed).
    const rest = [...want];
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(6, rest.length) }, async () => {
      while (i < rest.length) {
        const [id, type] = rest[i++];
        try {
          const r = await this.fetchJson(`${CINEMETA}/meta/${type}/${id}.json`);
          const prev = this.cache[id] || {};
          this.cache[id] = {
            imdb: num(r?.meta?.imdbRating) ?? prev.imdb ?? null,
            rtc: prev.rtc ?? null,
            rta: prev.rta ?? null,
            src: prev.src === 'mdblist' ? 'mdblist' : 'cinemeta',
            t: Date.now(),
          };
          this.stats.cinemeta++;
        } catch (e) {
          this.stats.errors++;
        }
      }
    }));
  }
}

// ---------- Sorting ----------
export const SORTS = [
  { key: 'popular', label: 'Popular' },
  { key: 'imdb', label: 'IMDb rating' },
  { key: 'rt-critics', label: 'RT critics' },
  { key: 'rt-audience', label: 'RT audience' },
  { key: 'combined', label: 'Combined score' },
];

// All three on a 0-100 scale, averaged over the scores a title has.
// Titles with fewer scores are pulled slightly toward 60 so a single
// lucky score doesn't beat a title that rates well everywhere.
export function combined(r) {
  if (!r) return null;
  const vals = [r.imdb !== null && r.imdb !== undefined ? r.imdb * 10 : null, r.rtc, r.rta].filter((v) => v !== null && v !== undefined);
  if (!vals.length) return null;
  const prior = 60, weight = 0.5 * (3 - vals.length);
  return (vals.reduce((a, b) => a + b, 0) + prior * weight) / (vals.length + weight);
}

export function scoreFor(sortKey, r) {
  if (!r) return null;
  switch (sortKey) {
    case 'imdb': return r.imdb ?? null;
    case 'rt-critics': return r.rtc ?? null;
    case 'rt-audience': return r.rta ?? null;
    case 'combined': return combined(r);
    default: return null;
  }
}

// Stable sort, high to low; titles without the score keep their popularity
// order at the end.
export function sortMetas(metas, sortKey, ratings) {
  if (sortKey === 'popular') return metas;
  return metas
    .map((m, i) => ({ m, i, s: scoreFor(sortKey, ratings.get(m.id)) }))
    .sort((a, b) => (a.s === null) - (b.s === null) || (b.s ?? 0) - (a.s ?? 0) || a.i - b.i)
    .map((x) => x.m);
}

// Unicode "mathematical sans-serif bold" letters and digits, so the scores
// stand out in Stremio's plain-text description box.
export function bold(text) {
  return [...String(text)].map((ch) => {
    const c = ch.codePointAt(0);
    if (c >= 65 && c <= 90) return String.fromCodePoint(0x1d5d4 + c - 65);
    if (c >= 97 && c <= 122) return String.fromCodePoint(0x1d5ee + c - 97);
    if (c >= 48 && c <= 57) return String.fromCodePoint(0x1d7ec + c - 48);
    return ch;
  }).join('');
}

export const DIVIDER = '━━━━━━━━━━━━━━━━━━━━';

// e.g. "⭐ 𝗜𝗠𝗗𝗯 𝟳.𝟰   🍅 𝟵𝟯%   🍿 𝟴𝟱%   📺 𝗡𝗲𝘁𝗳𝗹𝗶𝘅"
export function infoLine(r, service) {
  const parts = [];
  if (r?.imdb) parts.push(`⭐ ${bold(`IMDb ${r.imdb.toFixed(1)}`)}`);
  if (r?.rtc !== null && r?.rtc !== undefined) parts.push(`🍅 ${bold(Math.round(r.rtc))}%`);
  if (r?.rta !== null && r?.rta !== undefined) parts.push(`🍿 ${bold(Math.round(r.rta))}%`);
  if (service) parts.push(`📺 ${bold(service)}`);
  return parts.join('   ');
}

export const ratingLine = (r) => infoLine(r);
