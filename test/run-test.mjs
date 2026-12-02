// Offline test: runs the builder against fake TMDB, MDBList and Cinemeta
// servers and checks the output follows Stremio's addon protocol.
// Usage: node test/run-test.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { combined, sortMetas, parseMdbItem } from '../scripts/ratings.mjs';

// ---------- unit checks ----------
assert.deepEqual(parseMdbItem({ ratings: [
  { source: 'imdb', value: 8.1 }, { source: 'tomatoes', value: 97 }, { source: 'popcorn', value: 90 }, { source: 'metacritic', value: 87 },
] }), { imdb: 8.1, rtc: 97, rta: 90 });
assert.deepEqual(parseMdbItem({ ratings: [{ source: 'tomatoes', value: null }] }), { imdb: null, rtc: null, rta: null });
assert.equal(Math.round(combined({ imdb: 8, rtc: 90, rta: 70 })), 80);
assert.ok(combined({ imdb: null, rtc: 100, rta: null }) < combined({ imdb: 9, rtc: 95, rta: 95 }), 'one lucky score loses');
{
  const r = new Map([['a', { imdb: 6 }], ['b', { imdb: 9 }], ['c', null]]);
  const got = sortMetas([{ id: 'a' }, { id: 'c' }, { id: 'b' }], 'imdb', r).map((m) => m.id);
  assert.deepEqual(got, ['b', 'a', 'c'], 'high to low, unrated last');
}

// ---------- fake services ----------
const providers = [
  ['Netflix', 8], ['Amazon Prime Video', 9], ['Disney Plus', 337], ['HBO Max', 1899],
  ['Apple TV Plus', 350], ['Hulu', 15], ['Paramount Plus', 531], ['Peacock Premium', 386],
].map(([provider_name, provider_id]) => ({ provider_name, provider_id }));

let failHulu = false;
let prevDir = null;
const mdbCalls = [];
const item = (kind, n) => ({
  id: n, [kind === 'movie' ? 'title' : 'name']: `${kind} ${n}`, poster_path: `/p${n}.jpg`,
  backdrop_path: `/b${n}.jpg`, overview: 'Plot', vote_average: 7.8, genre_ids: [18],
  [kind === 'movie' ? 'release_date' : 'first_air_date']: '2026-11-01',
});
const fakeScores = (tt) => {
  const n = +tt.slice(2);
  return { imdb: 5 + (n % 50) / 10, rtc: (n * 7) % 101, rta: (n * 13) % 101 };
};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  let m;
  if (u.pathname.startsWith('/prev/')) {
    if (!prevDir) return send(404, {});
    try { return send(200, JSON.parse(await fs.readFile(path.join(prevDir, decodeURIComponent(u.pathname.slice(6))), 'utf8'))); } catch { return send(404, {}); }
  }
  if ((m = u.pathname.match(/^\/mdb\/imdb\/(movie|show)$/)) && req.method === 'POST') {
    if (u.searchParams.get('apikey') !== 'mdbkey') return send(401, {});
    let body = ''; for await (const c of req) body += c;
    const { ids } = JSON.parse(body);
    assert.ok(ids.length <= 200);
    mdbCalls.push(ids.length);
    // ids ending in 3 are unknown to MDBList
    return send(200, ids.filter((id) => !id.endsWith('3')).map((id) => {
      const s = fakeScores(id);
      return { ids: { imdb: id }, ratings: [
        { source: 'imdb', value: s.imdb }, { source: 'tomatoes', value: s.rtc }, { source: 'popcorn', value: s.rta },
      ] };
    }));
  }
  if (u.pathname.startsWith('/img/')) {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    res.writeHead(200, { 'content-type': 'image/png' }); return res.end(png);
  }
  if ((m = u.pathname.match(/^\/cinemeta\/meta\/(movie|series)\/(tt\d+)\.json$/))) {
    return send(200, { meta: { imdbRating: '6.6' } });
  }
  if (!u.searchParams.get('api_key')) return send(401, {});
  if (/^\/tmdb\/watch\/providers\//.test(u.pathname)) return send(200, { results: providers });
  if (/^\/tmdb\/genre\//.test(u.pathname)) return send(200, { genres: [{ id: 18, name: 'Drama' }] });
  if ((m = u.pathname.match(/^\/tmdb\/(movie|tv)\/(\d+)\/external_ids$/))) {
    const n = +m[2];
    return send(200, { imdb_id: n % 7 === 0 ? null : `tt${1000000 + n}` });
  }
  if ((m = u.pathname.match(/^\/tmdb\/trending\/(movie|tv)\/day$/))) {
    return send(200, { results: Array.from({ length: 20 }, (_, i) => item(m[1], 900 + i)), total_pages: 1 });
  }
  if ((m = u.pathname.match(/^\/tmdb\/discover\/(movie|tv)$/))) {
    const prov = +u.searchParams.get('with_watch_providers');
    if (failHulu && prov === 15) return send(404, {});
    const page = +u.searchParams.get('page');
    const base = prov * 1000 + (page - 1) * 20;
    return send(200, { results: Array.from({ length: 20 }, (_, i) => item(m[1], base + i)), total_pages: 3 });
  }
  send(404, {});
});

await new Promise((r) => server.listen(0, r));
const host = `http://127.0.0.1:${server.address().port}`;
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'rio-'));
const repoCopy = path.join(work, 'repo');
await fs.cp(process.cwd(), repoCopy, {
  recursive: true,
  filter: (p) => !/[/\\](\.git|dist|data|docs)([/\\]|$)/.test(path.relative(process.cwd(), p) ? '/' + path.relative(process.cwd(), p) : ''),
});
const out = path.join(repoCopy, 'dist');

function build(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(repoCopy, 'scripts/build.mjs')], {
      env: {
        ...process.env, TMDB_API_KEY: 'testkey', TMDB_BASE: `${host}/tmdb`, MDBLIST_BASE: `${host}/mdb`,
        CINEMETA_BASE: `${host}/cinemeta`, TMDB_IMG_BASE: `${host}/img`, PUBLIC_URL: 'https://example.test/rio', PREV_URL: `${host}/prev`, REGIONS: 'US,SE',
        HTTPS_PROXY: '', https_proxy: '', HTTP_PROXY: '', http_proxy: '', ...extraEnv,
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`build exited ${c}`))));
  });
}
const read = async (f) => JSON.parse(await fs.readFile(path.join(out, f), 'utf8'));
const exists = (f) => fs.access(path.join(out, f)).then(() => true, () => false);
const isDesc = (vals) => vals.every((v, i) => i === 0 || vals[i - 1] >= v);

// ---------- Run 1: healthy, with MDBList ----------
await build({ MDBLIST_API_KEY: 'mdbkey' });
const manifest = await read('US/manifest.json');
assert.deepEqual(await read('manifest.json'), manifest, 'root manifest = US popular');
assert.equal((await read('SE/manifest.json')).id, manifest.id, 'same addon id so changing settings replaces the install');
assert.ok(manifest.behaviorHints.configurable);
assert.deepEqual(manifest.resources, ['catalog']);
assert.equal(manifest.catalogs.length, 2 + 8 * 2, 'trending x2 + 8 platforms x 2 Top 10 rows');
assert.ok(!manifest.catalogs.some((c) => /Recommended|-rec-/.test(c.name + c.id)), 'no Recommended rows');
assert.ok(await exists('index.html') && await exists('logo.png') && await exists('SE/imdb/configure/index.html'));
const regions = await read('regions.json');
assert.equal(regions.regions.length, 2);
assert.equal(regions.sorts.length, 5);

for (const c of manifest.catalogs) {
  assert.deepEqual(c.extra[0].options, ['Popular', 'IMDb rating', 'RT critics', 'RT audience', 'Combined score']);
  assert.equal(c.extra[0].isRequired, false, 'row still shows on Home');
  const cat = await read(`US/catalog/${c.type}/${c.id}.json`);
  assert.ok(cat.metas.length > 0, c.id);
  for (const m of cat.metas) {
    assert.match(m.id, /^tt\d+$/);
    assert.equal(m.type, c.type);
    assert.ok(m.name && m.poster.startsWith('https://'));
  }
  if (c.id.includes('-top-')) assert.equal(cat.metas.length, 10, c.id);
  for (const o of c.extra[0].options) {
    const alt = await read(`US/catalog/${c.type}/${c.id}/genre=${o}.json`);
    assert.equal(alt.metas.length, cat.metas.length);
  }
}

const nf = 'catalog/movie/rio-netflix-top-movie';
const score = (m, re) => { const x = m.description.match(re); return x ? +x[1] : -1; };
const byImdb = await read(`SE/imdb/${nf}.json`);
assert.ok(isDesc(byImdb.metas.map((m) => +(m.imdbRating ?? -1))), 'IMDb sort high to low');
assert.deepEqual((await read(`SE/${nf}/genre=IMDb rating.json`)).metas, byImdb.metas, 'dropdown = setting');
assert.ok(isDesc((await read(`SE/rt-critics/${nf}.json`)).metas.map((m) => score(m, /🍅 (\d+)%/))), 'RT critics high to low, unrated last');
assert.ok(isDesc((await read(`SE/rt-audience/${nf}.json`)).metas.map((m) => score(m, /🍿 (\d+)%/))), 'RT audience high to low');
assert.ok(await exists(`SE/combined/${nf}.json`));
const pop = await read(`SE/${nf}.json`);
assert.match(pop.metas[0].description, /^⭐ IMDb \d\.\d  ·  🍅 \d+%  ·  🍿 \d+%\n\nPlot$/);
assert.ok(pop.metas.every((m) => m.id !== 'tt1008001'), 'titles without IMDb id are dropped');
assert.ok(mdbCalls.length >= 1 && mdbCalls.length <= 4, `MDBList batched (${mdbCalls.length} calls)`);
const status = await read('status.json');
assert.ok(status.ratings.cinemeta > 0 && status.ratings.mdblist > 0);
// Platform-styled posters: rank = Top 10 position, same in every sort order
const popNf = await read(`SE/${nf}.json`);
popNf.metas.forEach((m, i) => assert.equal(m.poster, `https://example.test/rio/p/netflix/${m.id}-${i + 1}.jpg`));
const imdbRanks = new Map(popNf.metas.map((m) => [m.id, m.poster]));
for (const m of byImdb.metas) assert.equal(m.poster, imdbRanks.get(m.id), 'poster keeps its Top 10 rank when re-sorted');
for (const m of popNf.metas) assert.ok(await exists(`p/netflix/${m.id}-${popNf.metas.indexOf(m) + 1}.jpg`));
assert.match((await read('SE/catalog/series/rio-trending-series.json')).metas[0].poster, /\/p\/trending\/tt\d+-1\.jpg$/);
assert.ok(status.posters.ok > 0 && status.posters.failed === 0);
console.log('Run 1 OK: rows, sorting, dropdowns, ratings, posters');

// ---------- Run 2: Hulu fails; yesterday's rows come from the live site ----------
prevDir = path.join(work, 'prev');
await fs.cp(out, prevDir, { recursive: true });
failHulu = true;
mdbCalls.length = 0;
await build({ MDBLIST_API_KEY: 'mdbkey' });
assert.equal(mdbCalls.length, 0, 'ratings come from cache on the next run');
const hulu = await read('US/catalog/series/rio-hulu-top-series.json');
assert.equal(hulu.metas.length, 10);
assert.equal(hulu.metas[0].description.match(/⭐/g).length, 1, 'rating line not doubled');
assert.ok((await read('US/manifest.json')).catalogs.some((c) => c.id === 'rio-hulu-top-series'));
assert.ok((await read('status.json')).regions[0].catalogs.find((c) => c.id === 'rio-hulu-top-movie').kept);
console.log('Run 2 OK: failed platform fell back to live data, ratings cached');

// ---------- Run 3: no MDBList key, IMDb from Cinemeta ----------
await fs.rm(path.join(repoCopy, 'data'), { recursive: true, force: true });
failHulu = false;
await build({ MDBLIST_API_KEY: '' });
const noKey = await read(`US/${nf}.json`);
assert.equal(noKey.metas[0].imdbRating, '6.6');
assert.match(noKey.metas[0].description, /^⭐ IMDb 6\.6\n\nPlot$/);
console.log('Run 3 OK: works without MDBList key');

server.close();
console.log('All tests passed');
