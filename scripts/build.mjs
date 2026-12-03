#!/usr/bin/env node
// Builds a static Stremio addon (manifests + catalog JSON files) into ./dist.
// Runs daily from GitHub Actions, which deploys ./dist to GitHub Pages.
//
// Env:
//   TMDB_API_KEY   (required) TMDB v3 API key or v4 read access token
//   REGIONS        comma-separated countries to build (default: list in config.mjs)
//   MDBLIST_API_KEY  (optional) MDBList key for IMDb + Rotten Tomatoes scores
//   OUT_DIR        output folder (default dist)
//   PREV_URL       where yesterday's files are read from for fallbacks (default PUBLIC_URL)
//   TMDB_BASE      API base (tests point this at a local mock)
//   STREAM_CHECK   'off' to skip the has-streams filter (STREAM_CHECK_BASE: addon to ask)

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORMS, ADDON, DEFAULT_REGIONS, REGION_NAMES } from './config.mjs';
import { Ratings, ratingLine } from './ratings.mjs';
import { StreamCheck } from './streams.mjs';
import { renderPosters, STYLES } from './posters.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(ROOT, process.env.OUT_DIR || 'dist');
const CACHE_FILE = path.join(ROOT, 'data', 'imdb-map.json');
const RATINGS_FILE = path.join(ROOT, 'data', 'ratings.json');
const STREAMS_FILE = path.join(ROOT, 'data', 'streams.json');
const REGIONS = (process.env.REGIONS || process.env.REGION || DEFAULT_REGIONS.join(','))
  .split(',').map((r) => r.trim().toUpperCase()).filter(Boolean);
const DEFAULT = REGIONS.includes('US') ? 'US' : REGIONS[0];
const KEY = process.env.TMDB_API_KEY;
const TMDB = process.env.TMDB_BASE || 'https://api.themoviedb.org/3';
const IMG = process.env.TMDB_IMG_BASE || 'https://image.tmdb.org/t/p';
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://felixborg.github.io/recommendio').replace(/\/$/, '');
const PREV_URL = (process.env.PREV_URL || PUBLIC_URL).replace(/\/$/, '');
const SITE = path.join(ROOT, 'site');

if (!KEY) {
  console.error('TMDB_API_KEY is not set. Add it as a repository secret.');
  process.exit(1);
}

// ---------- TMDB client with retries and gentle rate limiting ----------
const isBearer = KEY.length > 40; // v4 read access tokens are long JWTs
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = 0;

async function tmdb(p, params = {}) {
  const url = new URL(TMDB + p);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  if (!isBearer) url.searchParams.set('api_key', KEY);
  const headers = { accept: 'application/json' };
  if (isBearer) headers.authorization = `Bearer ${KEY}`;
  for (let attempt = 1; attempt <= 4; attempt++) {
    calls++;
    try {
      const res = await fetch(url, { headers });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${p}`), { fatal: true });
      return await res.json();
    } catch (e) {
      if (e.fatal || attempt === 4) throw e;
      await sleep(500 * 2 ** attempt);
    }
  }
}

async function fetchJson(url, opts = {}) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { ...opts, headers: { accept: 'application/json', ...(opts.headers || {}) } });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { fatal: true });
      return await res.json();
    } catch (e) {
      if (e.fatal || attempt === 3) throw e;
      await sleep(1000 * 2 ** attempt);
    }
  }
}

// Run async fn over items with limited concurrency.
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return out;
}

// ---------- IMDb id mapping (cached across runs) ----------
let imdbMap = {};
try { imdbMap = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8')); } catch {}

async function imdbId(kind, id) {
  const k = `${kind}:${id}`;
  if (imdbMap[k] !== undefined) return imdbMap[k];
  try {
    const r = await tmdb(`/${kind}/${id}/external_ids`);
    imdbMap[k] = r.imdb_id && /^tt\d+$/.test(r.imdb_id) ? r.imdb_id : null;
  } catch (e) {
    console.warn(`external_ids failed for ${k}: ${e.message}`);
    return null; // don't cache failures
  }
  return imdbMap[k];
}

// ---------- Provider lookup ----------
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

async function resolveProviders(REGION) {
  const [m, t] = await Promise.all([
    tmdb('/watch/providers/movie', { watch_region: REGION }),
    tmdb('/watch/providers/tv', { watch_region: REGION }),
  ]);
  const all = [...(m.results || []), ...(t.results || [])];
  const byName = new Map();
  for (const p of all) {
    const n = norm(p.provider_name);
    if (!byName.has(n)) byName.set(n, p.provider_id);
  }
  const found = [];
  for (const pl of PLATFORMS) {
    const ids = new Set();
    for (const name of pl.tmdbNames) {
      const id = byName.get(norm(name));
      if (id) ids.add(id);
    }
    if (ids.size) found.push({ ...pl, region: REGION, providerIds: [...ids] });
    else console.log(`- ${pl.name}: not available in ${REGION}, skipped`);
  }
  return found;
}

// ---------- Catalog building ----------
const KIND = { movie: 'movie', series: 'tv' };
const year = (d) => (d ? d.slice(0, 4) : undefined);
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

// "Has an audience": enough TMDB votes. Applied to every row.
const MIN_VOTES = { movie: 50, series: 25 };
const SKIP_SERIES_GENRES = [10762, 10763, 10766, 10767]; // Kids, News, Soap, Talk
const TRENDING_SIZE = 200;
const PAGE_SIZE = 50;
export const PERIODS = ['Today', 'This week', 'This month', 'This year', 'Last year'];
const DEFAULT_PERIOD = 'This week';

const streams = new StreamCheck(STREAMS_FILE);

function baseParams(type, extra) {
  return {
    include_adult: 'false',
    language: 'en-US',
    'vote_count.gte': MIN_VOTES[type],
    // Series: leave out Kids, News, Soap and Talk, which crowd out the hits.
    ...(type === 'series' ? { without_genres: '10762|10763|10766|10767' } : {}),
    ...extra,
  };
}

function providerParams(region, providerIds) {
  return {
    watch_region: region,
    with_watch_providers: providerIds.join('|'),
    with_watch_monetization_types: 'flatrate|free|ads',
  };
}

function toMeta(type, r, imdb, genres, service) {
  const name = r.title || r.name;
  const date = r.release_date || r.first_air_date;
  return {
    id: imdb,
    type,
    name,
    poster: r.poster_path ? `${IMG}/w342${r.poster_path}` : `https://images.metahub.space/poster/medium/${imdb}/img`,
    posterSrc: r.poster_path ? `${IMG}/w500${r.poster_path}` : undefined,
    posterShape: 'poster',
    background: r.backdrop_path ? `${IMG}/w1280${r.backdrop_path}` : `https://images.metahub.space/background/medium/${imdb}/img`,
    logo: `https://images.metahub.space/logo/medium/${imdb}/img`,
    description: r.overview || undefined,
    releaseInfo: year(date),
    genres: (r.genre_ids || []).map((g) => genres[g]).filter(Boolean),
    service,
  };
}

// Walk candidate pages and keep titles that have a poster, an IMDb id, an
// audience and streams, until `limit` are kept.
// nextPage(n) -> array of TMDB results (empty when exhausted)
// accept(r) -> false | { service } (optional extra check, e.g. availability)
async function collect(type, nextPage, limit, genres, { exclude = new Set(), accept, maxPages = 15 } = {}) {
  const metas = [];
  const seen = new Set(exclude);
  for (let page = 1; page <= maxPages && metas.length < limit; page++) {
    const results = (await nextPage(page)) || [];
    if (!results.length) break;
    const cands = results.filter((r) => r.poster_path && (r.vote_count ?? 0) >= MIN_VOTES[type]
      && !(type === 'series' && (r.genre_ids || []).some((g) => SKIP_SERIES_GENRES.includes(g))));
    const checked = await pool(cands, 6, async (r) => {
      const imdb = await imdbId(KIND[type], r.id);
      if (!imdb || seen.has(imdb)) return null;
      const extra = accept ? await accept(r) : {};
      if (!extra) return null;
      if (!(await streams.has(imdb, type))) return null;
      return { r, imdb, extra };
    });
    for (const c of checked) {
      if (!c || seen.has(c.imdb) || metas.length >= limit) continue;
      seen.add(c.imdb);
      metas.push(toMeta(type, c.r, c.imdb, genres, c.extra.service));
    }
  }
  return metas;
}

async function buildTop10(type, platform, genres) {
  // Favour what's new on the platform right now: series with episodes aired in
  // the last 90 days, movies released in the last 18 months. Top up with
  // plain popularity if a small platform has fewer than 10 fresh titles.
  const fresh = type === 'movie'
    ? { 'primary_release_date.gte': daysAgo(548), 'primary_release_date.lte': today() }
    : { 'air_date.gte': daysAgo(90), 'air_date.lte': daysAgo(-7) };
  const prov = providerParams(platform.region, platform.providerIds);
  const disc = (extra) => (page) => tmdb(`/discover/${KIND[type]}`, baseParams(type, { ...prov, sort_by: 'popularity.desc', ...extra, page })).then((r) => r.results);
  let metas = await collect(type, disc(fresh), 10, genres, { maxPages: 2 });
  if (metas.length < 10) {
    metas = metas.concat(await collect(type, disc({}), 10 - metas.length, genres, { exclude: new Set(metas.map((m) => m.id)), maxPages: 3 }));
  }
  return metas;
}

// Date window for the "popular releases in a period" lists.
function periodWindow(type, period) {
  const y = new Date().getUTCFullYear();
  const [from, to] = {
    'This month': [daysAgo(30), today()],
    Recent: [daysAgo(730), today()],
    'This year': [`${y}-01-01`, today()],
    'Last year': [`${y - 1}-01-01`, `${y - 1}-12-31`],
  }[period];
  return type === 'movie'
    ? { 'primary_release_date.gte': from, 'primary_release_date.lte': to }
    : { 'first_air_date.gte': from, 'first_air_date.lte': to };
}

// Candidate pages for a period. Today / This week use TMDB's trending lists;
// longer periods use the most popular releases of that period.
function periodSource(type, period, prov) {
  if (period === 'Today' || period === 'This week') {
    const win = period === 'Today' ? 'day' : 'week';
    return (page) => tmdb(`/trending/${KIND[type]}/${win}`, { language: 'en-US', page }).then((r) => r.results);
  }
  return (page) => tmdb(`/discover/${KIND[type]}`, baseParams(type, {
    ...(prov || {}), ...periodWindow(type, period), sort_by: 'popularity.desc', page,
  })).then((r) => r.results);
}

// Which streaming services carry a title, per country (one call covers all
// countries; cached for the run).
const providerCache = new Map();
async function servicesFor(kind, id) {
  const k = `${kind}:${id}`;
  if (!providerCache.has(k)) {
    providerCache.set(k, tmdb(`/${kind}/${id}/watch/providers`).then((r) => r.results || {}).catch(() => ({})));
  }
  return providerCache.get(k);
}

async function buildTrendingWorld(type, genres) {
  const variants = {};
  for (const period of PERIODS) {
    variants[period] = await collect(type, periodSource(type, period), TRENDING_SIZE, genres, { maxPages: 20 });
  }
  return variants;
}

async function buildTrendingLocal(type, region, platforms, genres) {
  const ourIds = new Map();
  for (const pl of platforms) for (const id of pl.providerIds) ourIds.set(id, pl.name);
  const accept = async (r) => {
    const res = (await servicesFor(KIND[type], r.id))[region];
    const offers = [...(res?.flatrate || []), ...(res?.free || []), ...(res?.ads || [])];
    if (!offers.length) return false;
    const ours = offers.find((o) => ourIds.has(o.provider_id));
    return { service: ours ? ourIds.get(ours.provider_id) : offers[0].provider_name };
  };
  const prov = providerParams(region, [...ourIds.keys()]);
  const variants = {};
  for (const period of PERIODS) {
    let source = periodSource(type, period, prov);
    if (period === 'Today' || period === 'This week') {
      // Worldwide trending runs out of titles streamable here before 200;
      // top up with what's most popular on this country's services lately.
      const trending = source;
      const recent = (page) => tmdb(`/discover/${KIND[type]}`, baseParams(type, {
        ...prov, ...periodWindow(type, 'Recent'), sort_by: 'popularity.desc', page,
      })).then((r) => r.results);
      source = (page) => (page <= 20 ? trending(page) : recent(page - 20));
    }
    variants[period] = await collect(type, source, TRENDING_SIZE, genres, { accept, maxPages: 35 });
  }
  return variants;
}

// ---------- Output ----------
async function writeJSON(file, obj) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(obj));
}

// Yesterday's version of a catalog, read from the live site.
async function readPrev(region, type, id) {
  try {
    const r = await fetchJson(`${PREV_URL}/${region}/catalog/${type}/${id}.json`);
    return Array.isArray(r?.metas) && r.metas.length ? r.metas : null;
  } catch { return null; }
}

const LABEL = { movie: 'Movies', series: 'Series' };

async function buildRegion(REGION, genres, worldCache) {
  console.log(`\n== ${REGION} ==`);
  const platforms = await resolveProviders(REGION);
  const country = REGION_NAMES[REGION] || REGION;
  const jobs = [];
  for (const type of ['movie', 'series']) {
    jobs.push({
      id: `rio-trending-${type}`, type, name: `🔥 Trending Worldwide · ${LABEL[type]}`, kind: 'trending',
      build: () => (worldCache[type] ??= buildTrendingWorld(type, genres[type])),
    });
  }
  for (const type of ['movie', 'series']) {
    jobs.push({
      id: `rio-local-trending-${type}`, type, name: `🔥 Trending in ${country} · ${LABEL[type]}`, kind: 'trending',
      build: () => buildTrendingLocal(type, REGION, platforms, genres[type]),
    });
  }
  for (const pl of platforms) {
    for (const type of ['movie', 'series']) {
      jobs.push({
        id: `rio-${pl.key}-top-${type}`, type, style: STYLES[pl.key] ? pl.key : 'trending', kind: 'top10',
        name: `${pl.name} · Top 10 ${LABEL[type]}`,
        build: async () => ({ [DEFAULT_PERIOD]: await buildTop10(type, pl, genres[type]) }),
      });
    }
  }

  const catalogs = [];
  const status = [];
  for (const job of jobs) {
    let variants = null;
    try {
      variants = await job.build();
    } catch (e) {
      console.warn(`! ${job.name} failed: ${e.message}`);
    }
    if (!variants?.[DEFAULT_PERIOD]?.length) {
      const prev = await readPrev(REGION, job.type, job.id);
      status.push({ id: job.id, ok: false, kept: !!prev });
      if (!prev) continue; // nothing to show: leave the row out
      console.warn(`  keeping yesterday's ${job.id}`);
      variants = { ...(variants || {}), [DEFAULT_PERIOD]: prev };
    } else {
      status.push({ id: job.id, ok: true, counts: Object.fromEntries(Object.entries(variants).map(([k, v]) => [k, v.length])) });
    }
    catalogs.push({ id: job.id, type: job.type, name: job.name, style: job.style, kind: job.kind, variants });
  }
  const failed = status.filter((s) => !s.ok).length;
  if (!catalogs.length) throw new Error(`${REGION}: no catalogs could be built`);
  if (failed > jobs.length / 2) throw new Error(`${REGION}: ${failed}/${jobs.length} catalogs failed`);
  console.log(`${REGION}: ${catalogs.length} rows, ${failed} fell back`);
  return { region: REGION, catalogs, status };
}

const INFO_LINE = /^(📺|⭐|🍅|🍿)[^\n]*\n\n?/u;

function decorate(meta, r) {
  const parts = [];
  if (meta.service) parts.push(`📺 ${meta.service}`);
  const line = ratingLine(r);
  if (line) parts.push(line);
  const plot = (meta.description || '').replace(INFO_LINE, '');
  const { service, posterSrc, ...rest } = meta;
  return {
    ...rest,
    imdbRating: r?.imdb ? r.imdb.toFixed(1) : undefined,
    description: parts.length ? `${parts.join('  ·  ')}\n\n${plot}`.trim() : plot || undefined,
  };
}

function regionManifest(REGION, catalogs) {
  const name = REGION_NAMES[REGION] || REGION;
  return {
    ...ADDON,
    logo: `${PUBLIC_URL}/logo.png`,
    background: `${PUBLIC_URL}/background.png`,
    description: `${ADDON.description} Country: ${name}. Updated ${today()}.`,
    catalogs: catalogs.map((c) => (c.kind === 'trending'
      ? {
        type: c.type, id: c.id, name: c.name,
        // Discover shows this as a dropdown; Home uses "This week".
        extra: [
          { name: 'genre', options: PERIODS.filter((p) => c.variants[p]?.length), isRequired: false },
          { name: 'skip', isRequired: false },
        ],
        extraSupported: ['genre', 'skip'],
      }
      : { type: c.type, id: c.id, name: c.name })),
  };
}

// Rank is the Top 10 position.
const posterRel = (c, m, i) => `p/${c.style}/${m.id}-${i + 1}.jpg`;
const posterUrl = (c, m, i) => `${PUBLIC_URL}/${posterRel(c, m, i)}`;
const posterSource = (m) => m.posterSrc
  || (m.poster && !m.poster.startsWith(PUBLIC_URL) ? m.poster : `https://images.metahub.space/poster/medium/${m.id}/img`);

async function fetchBuffer(url) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (attempt === 3) throw e;
      await sleep(500 * attempt);
    }
  }
}

const CACHE_HDR = { cacheMaxAge: 3600, staleRevalidate: 14400, staleError: 604800 };

async function writeRegion(dir, REGION, catalogs, ratings) {
  for (const c of catalogs) {
    const base = path.join(dir, 'catalog', c.type);
    if (c.kind === 'top10') {
      const metas = c.variants[DEFAULT_PERIOD].map((m, i) => ({ ...decorate(m, ratings.get(m.id)), poster: posterUrl(c, m, i) }));
      await writeJSON(path.join(base, `${c.id}.json`), { metas, ...CACHE_HDR });
      continue;
    }
    // Trending: pages of 50 for scrolling, one set per period.
    // Stremio asks for  <id>.json, <id>/skip=50.json, <id>/genre=Today.json,
    // <id>/genre=Today&skip=50.json ...
    for (const period of PERIODS) {
      const all = (c.variants[period] || []).map((m) => decorate(m, ratings.get(m.id)));
      if (!all.length) continue;
      for (let skip = 0; skip < Math.max(all.length, 1); skip += PAGE_SIZE) {
        const page = { metas: all.slice(skip, skip + PAGE_SIZE), ...CACHE_HDR };
        const files = [`genre=${period}${skip ? `&skip=${skip}` : ''}.json`];
        if (period === DEFAULT_PERIOD) files.push(skip ? `skip=${skip}.json` : null);
        for (const f of files) {
          await writeJSON(f ? path.join(base, c.id, f) : path.join(base, `${c.id}.json`), page);
        }
      }
      // Past the end: empty page so scrolling stops cleanly.
      const end = Math.ceil(all.length / PAGE_SIZE) * PAGE_SIZE;
      await writeJSON(path.join(base, c.id, `genre=${period}&skip=${end}.json`), { metas: [], ...CACHE_HDR });
      if (period === DEFAULT_PERIOD) await writeJSON(path.join(base, c.id, `skip=${end}.json`), { metas: [], ...CACHE_HDR });
    }
  }
  await writeJSON(path.join(dir, 'manifest.json'), regionManifest(REGION, catalogs));
  const to = `${PUBLIC_URL}/?region=${REGION}`;
  await fs.mkdir(path.join(dir, 'configure'), { recursive: true });
  await fs.writeFile(path.join(dir, 'configure', 'index.html'),
    `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${to}"><a href="${to}">Recommendio settings</a>`);
}

async function main() {
  console.log(`Building Recommendio for ${REGIONS.join(', ')}`);
  await streams.load();
  const [gm, gt] = await Promise.all([
    tmdb('/genre/movie/list', { language: 'en-US' }),
    tmdb('/genre/tv/list', { language: 'en-US' }),
  ]);
  const genres = {
    movie: Object.fromEntries(gm.genres.map((g) => [g.id, g.name])),
    series: Object.fromEntries(gt.genres.map((g) => [g.id, g.name])),
  };
  const worldCache = {};
  const results = [];
  for (const region of REGIONS) {
    try {
      results.push(await buildRegion(region, genres, worldCache));
    } catch (e) {
      console.warn(`! ${e.message}; region skipped`);
      results.push({ region, error: e.message });
    }
  }
  await streams.save();
  await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
  await fs.writeFile(CACHE_FILE, JSON.stringify(imdbMap));
  const ok = results.filter((r) => !r.error);
  if (!ok.length) throw new Error('Every region failed; not publishing');

  // Ratings for every title shown anywhere.
  const ratings = new Ratings(RATINGS_FILE, { mdbKey: process.env.MDBLIST_API_KEY, fetchJson });
  await ratings.load();
  const items = new Map();
  for (const r of ok) for (const c of r.catalogs) for (const v of Object.values(c.variants)) for (const m of v) items.set(m.id, { id: m.id, type: m.type });
  await ratings.fill([...items.values()]);
  await ratings.save();
  console.log('Ratings:', JSON.stringify(ratings.stats));
  console.log('Streams check:', JSON.stringify(streams.stats));

  await fs.rm(OUT, { recursive: true, force: true });
  await fs.cp(SITE, OUT, { recursive: true });
  await fs.copyFile(path.join(ROOT, 'tools', 'home-layout.js'), path.join(OUT, 'home-layout.js'));
  for (const r of ok) await writeRegion(path.join(OUT, r.region), r.region, r.catalogs, ratings);
  const def = ok.find((r) => r.region === DEFAULT) || ok[0];
  await writeRegion(OUT, def.region, def.catalogs, ratings);

  // Platform-styled posters for the Top 10 rows.
  const posterJobs = new Map();
  for (const r of ok) for (const c of r.catalogs) {
    if (c.kind !== 'top10') continue;
    c.variants[DEFAULT_PERIOD].forEach((m, i) => {
      const rel = posterRel(c, m, i);
      if (!posterJobs.has(rel)) posterJobs.set(rel, { file: path.join(OUT, rel), src: posterSource(m), style: c.style, rank: i + 1 });
    });
  }
  const posterStats = await renderPosters([...posterJobs.values()], fetchBuffer);
  console.log(`Posters: ${posterStats.ok} made, ${posterStats.failed} failed`);

  await writeJSON(path.join(OUT, 'regions.json'), {
    default: def.region,
    regions: ok.map((r) => ({ code: r.region, name: REGION_NAMES[r.region] || r.region })),
  });
  await writeJSON(path.join(OUT, 'status.json'), {
    updated: new Date().toISOString(), tmdbCalls: calls, ratings: ratings.stats, streams: streams.stats, posters: posterStats,
    regions: results.map((r) => ({ region: r.region, error: r.error, catalogs: r.status })),
  });
  console.log(`\nDone: ${ok.length}/${REGIONS.length} regions, ${calls} TMDB calls`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
