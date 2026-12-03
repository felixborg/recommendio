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

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORMS, ADDON, DEFAULT_REGIONS, REGION_NAMES } from './config.mjs';
import { Ratings, SORTS, sortMetas, ratingLine } from './ratings.mjs';
import { renderPosters, STYLES } from './posters.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(ROOT, process.env.OUT_DIR || 'dist');
const CACHE_FILE = path.join(ROOT, 'data', 'imdb-map.json');
const RATINGS_FILE = path.join(ROOT, 'data', 'ratings.json');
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

function discoverParams(type, platform, extra) {
  const REGION = platform.region;
  return {
    watch_region: REGION,
    with_watch_providers: platform.providerIds.join('|'),
    with_watch_monetization_types: 'flatrate|free|ads',
    include_adult: 'false',
    language: 'en-US',
    // Series: leave out Kids, News, Soap and Talk, which crowd out the hits.
    ...(type === 'series' ? { without_genres: '10762|10763|10766|10767' } : {}),
    ...extra,
  };
}

async function discover(type, params, pages) {
  const out = [];
  for (let page = 1; page <= pages; page++) {
    const r = await tmdb(`/discover/${KIND[type]}`, { ...params, page });
    out.push(...(r.results || []));
    if (page >= (r.total_pages || 1)) break;
  }
  return out;
}

function toMeta(type, r, imdb, genres) {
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
    imdbRating: r.vote_average ? r.vote_average.toFixed(1) : undefined,
  };
}

async function toMetas(type, results, limit, genres, exclude = new Set()) {
  const seen = new Set();
  const picked = [];
  for (const r of results) {
    if (picked.length >= limit * 1.5 + exclude.size) break;
    if (!r.poster_path) continue;
    picked.push(r);
  }
  const ids = await pool(picked, 6, (r) => imdbId(KIND[type], r.id));
  const metas = [];
  picked.forEach((r, i) => {
    const imdb = ids[i];
    if (!imdb || seen.has(imdb) || exclude.has(imdb) || metas.length >= limit) return;
    seen.add(imdb);
    metas.push(toMeta(type, r, imdb, genres));
  });
  return metas;
}

const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

async function buildTop10(type, platform, genres) {
  // Favour what's new on the platform right now: series with episodes aired in
  // the last 90 days, movies released in the last 18 months. Top up with
  // plain popularity if a small platform has fewer than 10 fresh titles.
  const fresh = type === 'movie'
    ? { 'primary_release_date.gte': daysAgo(548), 'primary_release_date.lte': daysAgo(0) }
    : { 'air_date.gte': daysAgo(90), 'air_date.lte': daysAgo(-7) };
  const base = { sort_by: 'popularity.desc', 'vote_count.gte': type === 'movie' ? 20 : 5 };
  const recent = await discover(type, discoverParams(type, platform, { ...base, ...fresh }), 1);
  let metas = await toMetas(type, recent, 10, genres);
  if (metas.length < 10) {
    const any = await discover(type, discoverParams(type, platform, base), 2);
    const more = await toMetas(type, any, 10 - metas.length, genres, new Set(metas.map((m) => m.id)));
    metas = metas.concat(more);
  }
  return metas;
}

async function buildTrending(type, genres) {
  const r = await tmdb(`/trending/${KIND[type]}/day`, { language: 'en-US' });
  return toMetas(type, r.results || [], 20, genres);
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

async function buildRegion(REGION, genres, trendingCache) {
  console.log(`\n== ${REGION} ==`);
  const platforms = await resolveProviders(REGION);
  const jobs = [];
  for (const type of ['movie', 'series']) {
    jobs.push({
      id: `rio-trending-${type}`, type, name: '🔥 Trending Today', style: 'trending',
      build: () => (trendingCache[type] ??= buildTrending(type, genres[type])),
    });
  }
  for (const pl of platforms) {
    for (const type of ['movie', 'series']) {
      jobs.push({
        id: `rio-${pl.key}-top-${type}`, type, style: STYLES[pl.key] ? pl.key : 'trending',
        name: `${pl.name} · Top 10 ${type === 'movie' ? 'Movies' : 'Series'}`,
        build: () => buildTop10(type, pl, genres[type]),
      });
    }
  }

  const catalogs = [];
  const status = [];
  for (const job of jobs) {
    let metas = null;
    try {
      metas = await job.build();
    } catch (e) {
      console.warn(`! ${job.name} (${job.type}) failed: ${e.message}`);
    }
    if (!metas?.length) {
      const prev = await readPrev(REGION, job.type, job.id);
      status.push({ id: job.id, ok: false, kept: !!prev });
      if (!prev) continue; // nothing to show: leave the row out
      console.warn(`  keeping yesterday's ${job.id}`);
      metas = prev;
    } else {
      status.push({ id: job.id, ok: true, count: metas.length });
    }
    catalogs.push({ id: job.id, type: job.type, name: job.name, style: job.style, metas });
  }
  const failed = status.filter((s) => !s.ok).length;
  if (!catalogs.length) throw new Error(`${REGION}: no catalogs could be built`);
  if (failed > jobs.length / 2) throw new Error(`${REGION}: ${failed}/${jobs.length} catalogs failed`);
  console.log(`${REGION}: ${catalogs.length} rows, ${failed} fell back`);
  return { region: REGION, catalogs, status };
}

const RATING_LINE = /^(⭐|🍅|🍿)[^\n]*\n\n?/u;

function decorate(meta, r) {
  const line = ratingLine(r);
  const plot = (meta.description || '').replace(RATING_LINE, '');
  return {
    ...meta,
    imdbRating: r?.imdb ? r.imdb.toFixed(1) : undefined,
    description: line ? `${line}\n\n${plot}`.trim() : plot || undefined,
  };
}

function regionManifest(REGION, sort, catalogs) {
  const name = REGION_NAMES[REGION] || REGION;
  const sortLabel = SORTS.find((s) => s.key === sort).label;
  const options = SORTS.map((s) => s.label);
  return {
    ...ADDON,
    name: ADDON.name,
    logo: `${PUBLIC_URL}/logo.png`,
    background: `${PUBLIC_URL}/background.png`,
    description: `${ADDON.description} Country: ${name}. Rows sorted by: ${sortLabel}. Updated ${new Date().toISOString().slice(0, 10)}.`,
    catalogs: catalogs.map((c) => ({
      type: c.type, id: c.id, name: c.name,
      // Shown as a dropdown on Discover; the home row uses the default order.
      extra: [{ name: 'genre', options, isRequired: false }],
      extraSupported: ['genre'],
    })),
  };
}

// Rank is the Top 10 position (popularity order), whatever the sort.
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

async function writeVariant(dir, REGION, sort, catalogs, ratings) {
  const cache = { cacheMaxAge: 3600, staleRevalidate: 14400, staleError: 604800 };
  for (const c of catalogs) {
    const decorated = c.metas.map((m, i) => ({ ...decorate(m, ratings.get(m.id)), poster: posterUrl(c, m, i) }));
    const base = path.join(dir, 'catalog', c.type);
    await writeJSON(path.join(base, `${c.id}.json`), { metas: sortMetas(decorated, sort, ratings), ...cache });
    for (const s of SORTS) {
      await writeJSON(path.join(base, c.id, `genre=${s.label}.json`), { metas: sortMetas(decorated, s.key, ratings), ...cache });
    }
  }
  await writeJSON(path.join(dir, 'manifest.json'), regionManifest(REGION, sort, catalogs));
  const to = `${PUBLIC_URL}/configure.html?region=${REGION}&sort=${sort}`;
  await fs.mkdir(path.join(dir, 'configure'), { recursive: true });
  await fs.writeFile(path.join(dir, 'configure', 'index.html'),
    `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${to}"><a href="${to}">Configure Recommendio</a>`);
}

async function main() {
  console.log(`Building Recommendio for ${REGIONS.join(', ')}`);
  const [gm, gt] = await Promise.all([
    tmdb('/genre/movie/list', { language: 'en-US' }),
    tmdb('/genre/tv/list', { language: 'en-US' }),
  ]);
  const genres = {
    movie: Object.fromEntries(gm.genres.map((g) => [g.id, g.name])),
    series: Object.fromEntries(gt.genres.map((g) => [g.id, g.name])),
  };
  const trendingCache = {};
  const results = [];
  for (const region of REGIONS) {
    try {
      results.push(await buildRegion(region, genres, trendingCache));
    } catch (e) {
      console.warn(`! ${e.message}; region skipped`);
      results.push({ region, error: e.message });
    }
  }
  const ok = results.filter((r) => !r.error);
  if (!ok.length) throw new Error('Every region failed; not publishing');

  // Ratings for every title shown anywhere.
  const ratings = new Ratings(RATINGS_FILE, { mdbKey: process.env.MDBLIST_API_KEY, fetchJson });
  await ratings.load();
  const items = new Map();
  for (const r of ok) for (const c of r.catalogs) for (const m of c.metas) items.set(m.id, { id: m.id, type: m.type });
  await ratings.fill([...items.values()]);
  await ratings.save();
  console.log('Ratings:', JSON.stringify(ratings.stats));

  // Static site files, then one folder per country and sort order.
  await fs.rm(OUT, { recursive: true, force: true });
  await fs.cp(SITE, OUT, { recursive: true });
  await fs.copyFile(path.join(ROOT, 'tools', 'home-layout.js'), path.join(OUT, 'home-layout.js'));
  for (const r of ok) {
    for (const s of SORTS) {
      const dir = s.key === 'popular' ? path.join(OUT, r.region) : path.join(OUT, r.region, s.key);
      await writeVariant(dir, r.region, s.key, r.catalogs, ratings);
    }
  }
  const def = ok.find((r) => r.region === DEFAULT) || ok[0];
  await writeVariant(OUT, def.region, 'popular', def.catalogs, ratings);

  // Platform-styled posters, one per (platform, title, rank).
  const posterJobs = new Map();
  for (const r of ok) for (const c of r.catalogs) c.metas.forEach((m, i) => {
    const rel = posterRel(c, m, i);
    if (!posterJobs.has(rel)) posterJobs.set(rel, {
      file: path.join(OUT, rel), src: posterSource(m), style: c.style, rank: i + 1,
      kind: c.type === 'movie' ? 'MOVIES' : 'SERIES',
    });
  });
  const posterStats = await renderPosters([...posterJobs.values()], fetchBuffer);
  console.log(`Posters: ${posterStats.ok} made, ${posterStats.failed} failed`);

  await writeJSON(path.join(OUT, 'regions.json'), {
    default: def.region,
    regions: ok.map((r) => ({ code: r.region, name: REGION_NAMES[r.region] || r.region })),
    sorts: SORTS,
  });
  await writeJSON(path.join(OUT, 'status.json'), {
    updated: new Date().toISOString(), tmdbCalls: calls, ratings: ratings.stats, posters: posterStats,
    mdblist: !!process.env.MDBLIST_API_KEY,
    regions: results.map((r) => ({ region: r.region, error: r.error, catalogs: r.status })),
  });
  await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
  await fs.writeFile(CACHE_FILE, JSON.stringify(imdbMap));
  console.log(`\nDone: ${ok.length}/${REGIONS.length} regions, ${calls} TMDB calls`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
