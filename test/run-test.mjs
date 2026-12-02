// Offline test: runs the builder against a fake TMDB server and checks the
// output follows Stremio's addon protocol. Usage: node test/run-test.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const providers = [
  ['Netflix', 8], ['Amazon Prime Video', 9], ['Disney Plus', 337], ['HBO Max', 1899],
  ['Apple TV Plus', 350], ['Hulu', 15], ['Paramount Plus', 531], ['Peacock Premium', 386],
].map(([provider_name, provider_id]) => ({ provider_name, provider_id }));

let failHulu = false;
const item = (kind, n) => ({
  id: n, [kind === 'movie' ? 'title' : 'name']: `${kind} ${n}`, poster_path: `/p${n}.jpg`,
  backdrop_path: `/b${n}.jpg`, overview: 'Plot', vote_average: 7.8, genre_ids: [18],
  [kind === 'movie' ? 'release_date' : 'first_air_date']: '2026-11-01',
});

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (!u.searchParams.get('api_key')) return send(401, {});
  let m;
  if (/^\/watch\/providers\//.test(u.pathname)) return send(200, { results: providers });
  if (/^\/genre\//.test(u.pathname)) return send(200, { genres: [{ id: 18, name: 'Drama' }] });
  if ((m = u.pathname.match(/^\/(movie|tv)\/(\d+)\/external_ids$/))) {
    const n = +m[2];
    return send(200, { imdb_id: n % 7 === 0 ? null : `tt${1000000 + n}` }); // some have no IMDb id
  }
  if ((m = u.pathname.match(/^\/trending\/(movie|tv)\/day$/))) {
    return send(200, { results: Array.from({ length: 20 }, (_, i) => item(m[1], 900 + i)), total_pages: 1 });
  }
  if ((m = u.pathname.match(/^\/discover\/(movie|tv)$/))) {
    const prov = +u.searchParams.get('with_watch_providers');
    if (failHulu && prov === 15) return send(404, {});
    const page = +u.searchParams.get('page');
    const rec = u.searchParams.has('vote_average.gte');
    // Recommended overlaps with top 10 on page 1 so exclusion is tested.
    const base = prov * 1000 + (rec ? 5 : 0) + (page - 1) * 20;
    return send(200, { results: Array.from({ length: 20 }, (_, i) => item(m[1], base + i)), total_pages: 3 });
  }
  send(404, {});
});

await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const out = await fs.mkdtemp(path.join(os.tmpdir(), 'rio-'));

function build() {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['scripts/build.mjs'], {
      env: { ...process.env, TMDB_API_KEY: 'testkey', TMDB_BASE: base, OUT_DIR: out, REGIONS: 'US,SE', HTTPS_PROXY: '', https_proxy: '' },
      stdio: 'inherit',
    });
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`build exited ${c}`))));
  });
}

const read = async (f) => JSON.parse(await fs.readFile(path.join(out, f), 'utf8'));

// Run 1: everything healthy
await build();
const manifest = await read('US/manifest.json');
assert.deepEqual(await read('manifest.json'), manifest, 'root manifest = US');
const se = await read('SE/manifest.json');
assert.equal(se.id, manifest.id, 'same addon id so changing country replaces the install');
assert.match(se.name, /Sweden/);
assert.equal((await read('regions.json')).regions.length, 2);
assert.ok(manifest.behaviorHints.configurable);
await fs.access(path.join(out, 'SE/configure/index.html'));
assert.equal(manifest.id, 'community.recommendio');
assert.deepEqual(manifest.resources, ['catalog']);
assert.equal(manifest.catalogs.length, 2 + 8 * 4, 'trending x2 + 8 platforms x 4 rows');
for (const c of manifest.catalogs) {
  assert.ok(['movie', 'series'].includes(c.type));
  const cat = await read(`US/catalog/${c.type}/${c.id}.json`);
  await read(`catalog/${c.type}/${c.id}.json`);
  assert.ok(Array.isArray(cat.metas) && cat.metas.length > 0, c.id);
  for (const m of cat.metas) {
    assert.match(m.id, /^tt\d+$/);
    assert.equal(m.type, c.type);
    assert.ok(m.name && m.poster.startsWith('https://'));
  }
  if (c.id.includes('-top-')) assert.equal(cat.metas.length, 10, c.id);
}
const top = await read('SE/catalog/movie/rio-netflix-top-movie.json');
const rec = await read('SE/catalog/movie/rio-netflix-rec-movie.json');
const topIds = new Set(top.metas.map((m) => m.id));
assert.ok(rec.metas.every((m) => !topIds.has(m.id)), 'recommended excludes top 10');
assert.ok(top.metas.every((m) => m.id !== 'tt1008001'), 'titles without IMDb id are dropped');
console.log('Run 1 OK:', manifest.catalogs.length, 'catalogs');

// Run 2: Hulu fails, yesterday's Hulu rows must be kept
failHulu = true;
await build();
const hulu = await read('US/catalog/series/rio-hulu-top-series.json');
assert.equal(hulu.metas.length, 10);
const m2 = await read('US/manifest.json');
assert.ok(m2.catalogs.some((c) => c.id === 'rio-hulu-top-series'), 'fallback keeps row in manifest');
const st = await read('status.json');
assert.ok(st.regions[0].catalogs.find((c) => c.id === 'rio-hulu-top-movie').kept);
console.log('Run 2 OK: failed platform fell back to previous data');

server.close();
console.log('All tests passed');
