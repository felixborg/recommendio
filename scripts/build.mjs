#!/usr/bin/env node
// Builds a static Stremio addon (manifest + catalog JSON files) into ./docs.
// Runs daily from GitHub Actions; GitHub Pages serves ./docs over HTTPS.
//
// Env:
//   TMDB_API_KEY   (required) TMDB v3 API key or v4 read access token
//   REGIONS        comma-separated countries to build (default: list in config.mjs)
//   OUT_DIR        output folder (default docs)
//   TMDB_BASE      API base (tests point this at a local mock)

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORMS, ADDON, DEFAULT_REGIONS, REGION_NAMES } from './config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(ROOT, process.env.OUT_DIR || 'docs');
const CACHE_FILE = path.join(ROOT, 'data', 'imdb-map.json');
const REGIONS = (process.env.REGIONS || process.env.REGION || DEFAULT_REGIONS.join(','))
  .split(',').map((r) => r.trim().toUpperCase()).filter(Boolean);
const DEFAULT = REGIONS.includes('US') ? 'US' : REGIONS[0];
const KEY = process.env.TMDB_API_KEY;
const TMDB = process.env.TMDB_BASE || 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p';
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://felixborg.github.io/recommendio').replace(/\/$/, '');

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

async function buildRecommended(type, platform, genres, top10Ids) {
  // Well-reviewed titles that people are watching now, minus today's top 10.
  const results = await discover(type, discoverParams(type, platform, {
    sort_by: 'popularity.desc',
    'vote_average.gte': type === 'movie' ? 7.0 : 7.5,
    'vote_count.gte': type === 'movie' ? 300 : 150,
  }), 3);
  return toMetas(type, results, 40, genres, top10Ids);
}

async function buildTrending(type, genres) {
  const r = await tmdb(`/trending/${KIND[type]}/day`, { language: 'en-US' });
  return toMetas(type, r.results || [], 20, genres);
}

// ---------- Output ----------
async function readPrev(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
}

async function writeJSON(file, obj) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(obj));
}

async function buildRegion(REGION, genres, trendingCache) {
  console.log(`\n== ${REGION} ==`);
  const OUT_R = path.join(OUT, REGION);
  const platforms = await resolveProviders(REGION);
  const jobs = []; // { id, type, name, build }

  for (const type of ['movie', 'series']) {
    jobs.push({
      id: `rio-trending-${type}`, type,
      name: `🔥 Trending Today`,
      build: () => (trendingCache[type] ??= buildTrending(type, genres[type])),
    });
  }
  for (const pl of platforms) {
    for (const type of ['movie', 'series']) {
      const label = type === 'movie' ? 'Movies' : 'Series';
      const top = { id: `rio-${pl.key}-top-${type}`, type, name: `${pl.name} · Top 10 ${label}` };
      const rec = { id: `rio-${pl.key}-rec-${type}`, type, name: `${pl.name} · Recommended ${label}` };
      top.build = () => buildTop10(type, pl, genres[type]);
      rec.build = async () => {
        const t = top.result || [];
        return buildRecommended(type, pl, genres[type], new Set(t.map((m) => m.id)));
      };
      jobs.push(top, rec);
    }
  }

  const catalogs = [];
  const status = [];
  for (const job of jobs) {
    const file = path.join(OUT_R, 'catalog', job.type, `${job.id}.json`);
    let metas = null;
    try {
      metas = await job.build();
    } catch (e) {
      console.warn(`! ${job.name} (${job.type}) failed: ${e.message}`);
    }
    if (!metas || metas.length === 0) {
      const prev = await readPrev(file);
      if (prev?.metas?.length) {
        console.warn(`  keeping yesterday's ${job.id}`);
        metas = prev.metas;
        status.push({ id: job.id, ok: false, kept: true });
      } else {
        status.push({ id: job.id, ok: false, kept: false });
        continue; // nothing to show: leave catalog out of manifest
      }
    } else {
      status.push({ id: job.id, ok: true, count: metas.length });
    }
    job.result = metas;
    await writeJSON(file, { metas, cacheMaxAge: 3600, staleRevalidate: 14400, staleError: 604800 });
    catalogs.push({ type: job.type, id: job.id, name: job.name });
  }

  const failed = status.filter((s) => !s.ok).length;
  if (catalogs.length === 0) throw new Error(`${REGION}: no catalogs could be built`);
  if (failed > jobs.length / 2) throw new Error(`${REGION}: ${failed}/${jobs.length} catalogs failed`);

  const manifest = regionManifest(REGION, catalogs);
  await writeJSON(path.join(OUT_R, 'manifest.json'), manifest);
  await writeConfigureRedirect(path.join(OUT_R, 'configure'), REGION);
  console.log(`${REGION}: ${catalogs.length} catalogs, ${failed} fell back`);
  return { region: REGION, manifest, status };
}

function regionManifest(REGION, catalogs) {
  const name = REGION_NAMES[REGION] || REGION;
  return {
    ...ADDON,
    name: `${ADDON.name} (${name})`,
    logo: `${PUBLIC_URL}/logo.png`,
    background: `${PUBLIC_URL}/background.png`,
    description: `${ADDON.description} Streaming availability for ${name}. Updated ${new Date().toISOString().slice(0, 10)}.`,
    catalogs,
  };
}

async function writeConfigureRedirect(dir, REGION) {
  await fs.mkdir(dir, { recursive: true });
  const to = `${PUBLIC_URL}/?region=${REGION}`;
  await fs.writeFile(path.join(dir, 'index.html'),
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
      // Leave that region's files from the last good run in place.
      console.warn(`! ${e.message}; keeping previous files for ${region}`);
      results.push({ region, error: e.message });
    }
  }
  const ok = results.filter((r) => !r.error);
  if (ok.length === 0) throw new Error('Every region failed; not publishing');

  // Root manifest = default region, so the plain URL works too.
  const def = ok.find((r) => r.region === DEFAULT);
  if (def) {
    const rootCatalogs = def.manifest.catalogs;
    for (const c of rootCatalogs) {
      const src = path.join(OUT, DEFAULT, 'catalog', c.type, `${c.id}.json`);
      const dst = path.join(OUT, 'catalog', c.type, `${c.id}.json`);
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.copyFile(src, dst);
    }
    await writeJSON(path.join(OUT, 'manifest.json'), def.manifest);
    await writeConfigureRedirect(path.join(OUT, 'configure'), DEFAULT);
  }

  // Regions that currently have a manifest (built now or kept from before).
  const available = [];
  for (const r of REGIONS) {
    try { await fs.access(path.join(OUT, r, 'manifest.json')); available.push(r); } catch {}
  }
  await writeJSON(path.join(OUT, 'regions.json'), {
    default: DEFAULT,
    regions: available.map((code) => ({ code, name: REGION_NAMES[code] || code })),
  });
  await writeJSON(path.join(OUT, 'status.json'), {
    updated: new Date().toISOString(), tmdbCalls: calls,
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
