// Offline test: runs the builder against fake TMDB, MDBList, Cinemeta and
// stream-addon servers and checks the output follows Stremio's protocol.
// Usage: node test/run-test.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseMdbItem, combined, bold, infoLine } from '../scripts/ratings.mjs';

// ---------- unit checks ----------
assert.deepEqual(parseMdbItem({ ratings: [
  { source: 'imdb', value: 8.1 }, { source: 'tomatoes', value: 97 }, { source: 'popcorn', value: 90 },
] }), { imdb: 8.1, rtc: 97, rta: 90 });
assert.equal(Math.round(combined({ imdb: 8, rtc: 90, rta: 70 })), 80);
assert.equal(bold('IMDb 7.4'), '𝗜𝗠𝗗𝗯 𝟳.𝟰');
assert.equal(infoLine({ imdb: 7.4, rtc: 93, rta: 85 }, 'Netflix'), '⭐ 𝗜𝗠𝗗𝗯 𝟳.𝟰   🍅 𝟵𝟯%   🍿 𝟴𝟱%   📺 𝗡𝗲𝘁𝗳𝗹𝗶𝘅');
const IMDB = '┃ ⭐ ' + bold('IMDb');

// ---------- fake services ----------
const providers = [
  ['Netflix', 8], ['Amazon Prime Video', 9], ['Disney Plus', 337], ['HBO Max', 1899],
  ['Apple TV Plus', 350], ['Hulu', 15], ['Paramount Plus', 531], ['Peacock Premium', 386],
].map(([provider_name, provider_id]) => ({ provider_name, provider_id }));

let failHulu = false;
let prevDir = null;
const mdbCalls = [];
let streamCalls = 0;
// TMDB ids: n % 7 == 0 -> no IMDb id; n % 11 == 0 -> few votes; n % 13 == 0 -> no streams;
// n % 5 == 0 -> not streamable in SE; n % 17 == 0 -> Kids genre
const item = (kind, n) => ({
  id: n, [kind === 'movie' ? 'title' : 'name']: `${kind} ${n}`, poster_path: `/p${n}.jpg`,
  backdrop_path: `/b${n}.jpg`, overview: 'Plot', vote_average: 7.8,
  vote_count: n % 11 === 0 ? 3 : 500, genre_ids: n % 17 === 0 ? [10762] : [18],
  [kind === 'movie' ? 'release_date' : 'first_air_date']: '2026-11-01',
});
const page = (kind, start, p) => ({ results: Array.from({ length: 20 }, (_, i) => item(kind, start + (p - 1) * 20 + i)), total_pages: 30 });
const fakeScores = (tt) => { const n = +tt.slice(2); return { imdb: 5 + (n % 50) / 10, rtc: (n * 7) % 101, rta: (n * 13) % 101 }; };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  let m;
  if (u.pathname.startsWith('/prev/')) {
    if (!prevDir) return send(404, {});
    try { return send(200, JSON.parse(await fs.readFile(path.join(prevDir, decodeURIComponent(u.pathname.slice(6))), 'utf8'))); } catch { return send(404, {}); }
  }
  if ((m = u.pathname.match(/^\/streams\/stream\/(movie|series)\/tt(\d+)(:1:1)?\.json$/))) {
    streamCalls++;
    if (m[1] === 'series') assert.ok(m[3], 'series checked by first episode');
    const tmdbId = +m[2] - 1000000;
    return send(200, { streams: tmdbId % 13 === 0 ? [] : [{ title: 'x' }] });
  }
  if ((m = u.pathname.match(/^\/mdb\/imdb\/(movie|show)$/)) && req.method === 'POST') {
    let body = ''; for await (const c of req) body += c;
    const { ids } = JSON.parse(body);
    assert.ok(ids.length <= 200);
    mdbCalls.push(ids.length);
    return send(200, ids.map((id) => { const s = fakeScores(id); return { ids: { imdb: id }, ratings: [
      { source: 'imdb', value: s.imdb }, { source: 'tomatoes', value: s.rtc }, { source: 'popcorn', value: s.rta }] }; }));
  }
  if (u.pathname.startsWith('/cinemeta/')) return send(200, { meta: { imdbRating: '6.6' } });
  if (u.pathname.startsWith('/img/')) {
    res.writeHead(200, { 'content-type': 'image/png' });
    return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  }
  if (!u.searchParams.get('api_key')) return send(401, {});
  const p = +(u.searchParams.get('page') || 1);
  if (/^\/tmdb\/watch\/providers\//.test(u.pathname)) return send(200, { results: providers });
  if (/^\/tmdb\/genre\//.test(u.pathname)) return send(200, { genres: [{ id: 18, name: 'Drama' }] });
  if ((m = u.pathname.match(/^\/tmdb\/(movie|tv)\/(\d+)\/external_ids$/))) {
    const n = +m[2];
    return send(200, { imdb_id: n % 7 === 0 ? null : `tt${1000000 + n}` });
  }
  if ((m = u.pathname.match(/^\/tmdb\/(movie|tv)\/(\d+)\/watch\/providers$/))) {
    const n = +m[2];
    const se = n % 5 === 0 ? undefined : { flatrate: [{ provider_id: n % 2 ? 8 : 999, provider_name: n % 2 ? 'Netflix' : 'SVT Play' }] };
    return send(200, { results: { SE: se, US: { flatrate: [{ provider_id: 15, provider_name: 'Hulu' }] } } });
  }
  if ((m = u.pathname.match(/^\/tmdb\/trending\/(movie|tv)\/(day|week)$/))) {
    return send(200, page(m[1], m[2] === 'day' ? 50000 : 60000, p));
  }
  if ((m = u.pathname.match(/^\/tmdb\/discover\/(movie|tv)$/))) {
    assert.ok(+u.searchParams.get('vote_count.gte') >= 25, 'audience filter sent to TMDB');
    const prov = u.searchParams.get('with_watch_providers');
    if (failHulu && prov === '15') return send(404, {});
    const dateFrom = u.searchParams.get('primary_release_date.gte') || u.searchParams.get('first_air_date.gte') || u.searchParams.get('air_date.gte') || '';
    const base = (prov && !prov.includes('|') ? +prov * 1000 : 70000) + (dateFrom.startsWith('2025') ? 3000 : dateFrom.endsWith('-01-01') ? 6000 : 0);
    return send(200, page(m[1], base, p));
  }
  send(404, {});
});

await new Promise((r) => server.listen(0, r));
const host = `http://127.0.0.1:${server.address().port}`;
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'rio-'));
const repoCopy = path.join(work, 'repo');
await fs.cp(process.cwd(), repoCopy, {
  recursive: true,
  filter: (p) => !/[/\\](\.git|dist|data|docs)([/\\]|$)/.test('/' + path.relative(process.cwd(), p)),
});
const out = path.join(repoCopy, 'dist');

function build(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(repoCopy, 'scripts/build.mjs')], {
      env: {
        ...process.env, TMDB_API_KEY: 'testkey', TMDB_BASE: `${host}/tmdb`, MDBLIST_BASE: `${host}/mdb`,
        CINEMETA_BASE: `${host}/cinemeta`, TMDB_IMG_BASE: `${host}/img`, STREAM_CHECK_BASE: `${host}/streams`, STREAM_CHECK_SPACING_MS: '0',
        PUBLIC_URL: 'https://example.test/rio', PREV_URL: `${host}/prev`, REGIONS: 'US,SE', MDBLIST_API_KEY: 'mdbkey',
        HTTPS_PROXY: '', https_proxy: '', HTTP_PROXY: '', http_proxy: '', ...extraEnv,
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`build exited ${c}`))));
  });
}
const read = async (f) => JSON.parse(await fs.readFile(path.join(out, f), 'utf8'));
const exists = (f) => fs.access(path.join(out, f)).then(() => true, () => false);
const tmdbIdOf = (m) => +m.id.slice(2) - 1000000;

// ---------- Run 1 ----------
await build();
const se = await read('SE/manifest.json');
assert.deepEqual(await read('manifest.json'), await read('US/manifest.json'), 'root manifest = US');
const names = se.catalogs.map((c) => c.name);
assert.deepEqual(names.slice(0, 2), ['🔥 Trending Movies', '🔥 Trending Series'], 'one Trending row per type');
assert.ok(!names.some((n) => /Recommended/.test(n)));
assert.equal(se.catalogs.length, 2 + 8 * 2);

for (const c of se.catalogs) {
  const isTrend = c.id.includes('trending');
  if (isTrend) {
    assert.deepEqual(c.extra[0].options, ['Today', 'This week', 'This month', 'This year', 'Last year']);
    assert.equal(c.extra[0].isRequired, false);
    assert.equal(c.extra[1].name, 'skip');
  } else {
    assert.equal(c.extra, undefined, 'Top 10 rows have no dropdown');
  }
  const first = await read(`SE/catalog/${c.type}/${c.id}.json`);
  assert.ok(first.metas.length > 0, c.id);
  for (const m of first.metas) {
    const n = tmdbIdOf(m);
    assert.match(m.id, /^tt\d+$/);
    assert.ok(n % 11 !== 0, `${m.id}: titles without an audience are filtered`);
    assert.ok(n % 13 !== 0, `${m.id}: titles without streams are filtered`);
    assert.ok(!(c.type === 'series' && n % 17 === 0), 'kids series filtered');
    assert.equal(m.posterSrc, undefined);
    assert.ok(m.description.startsWith(IMDB) && /┃\n/.test(m.description) && !m.description.includes('━'), 'framed bold score line');
  }
  if (!isTrend) {
    assert.equal(first.metas.length, 10);
    first.metas.forEach((m, i) => assert.equal(m.poster, `https://example.test/rio/p/${c.id.split('-')[1]}/${m.id}-${i + 1}.jpg`));
  }
}

// Trending: 200 per period in pages of 50, then an empty page
const tw = 'SE/catalog/movie/rio-trending-movie';
const p1 = await read(`${tw}.json`);
assert.equal(p1.metas.length, 50);
assert.deepEqual(p1, await read(`${tw}/genre=This week.json`), 'Home row = This week');
let total = 0; const ids = new Set();
for (let skip = 0; skip < 400; skip += 50) {
  const f = skip ? `${tw}/genre=This week&skip=${skip}.json` : `${tw}/genre=This week.json`;
  const pg = await read(f);
  pg.metas.forEach((m) => ids.add(m.id));
  total += pg.metas.length;
  if (!pg.metas.length) break;
}
assert.equal(total, 200); assert.equal(ids.size, 200, 'no duplicates across pages');
assert.deepEqual(await read(`${tw}/skip=50.json`), await read(`${tw}/genre=This week&skip=50.json`));
assert.deepEqual((await read(`${tw}/skip=200.json`)).metas, []);
for (const per of ['Today', 'This month', 'This year', 'Last year']) {
  assert.equal((await read(`${tw}/genre=${per}.json`)).metas.length, 50, per);
  assert.ok(await exists(`${tw}/genre=${per}&skip=150.json`), per);
}
assert.notDeepEqual((await read(`${tw}/genre=Today.json`)).metas[0].id, p1.metas[0].id, 'periods differ');

// Trending is worldwide; titles streamable in the chosen country get a service tag
const tr = await read('SE/catalog/series/rio-trending-series/genre=Today.json');
assert.ok(tr.metas.some((m) => tmdbIdOf(m) % 5 === 0), 'not limited to titles streamable in SE');
for (const m of tr.metas) {
  if (tmdbIdOf(m) % 5 === 0) assert.ok(!m.description.includes('📺'), 'no tag when not streamable here');
  else assert.ok(m.description.split('\n')[0].includes('📺 ' + bold(tmdbIdOf(m) % 2 ? 'Netflix' : 'SVT Play') + ' ┃'));
}
assert.ok((await read('US/catalog/movie/rio-trending-movie.json')).metas[0].description.split('\n')[0].endsWith('📺 ' + bold('Hulu') + ' ┃'));
assert.ok(await exists('p/netflix') && await exists('SE/configure/index.html') && await exists('home-layout.js'));
const st = await read('status.json');
assert.ok(st.streams.none > 0 && st.posters.failed === 0);
console.log('Run 1 OK: rows, trending catalogues, periods, paging, filters');

// ---------- Run 2: cached streams/ratings; Hulu fails and falls back ----------
prevDir = path.join(work, 'prev');
await fs.cp(out, prevDir, { recursive: true });
failHulu = true; mdbCalls.length = 0; streamCalls = 0;
await build();
assert.equal(mdbCalls.length, 0, 'ratings cached');
assert.equal(streamCalls, 0, 'stream checks cached');
const hulu = await read('US/catalog/series/rio-hulu-top-series.json');
assert.equal(hulu.metas.length, 10);
assert.equal(hulu.metas[0].description.match(/⭐/g).length, 1, 'info line not doubled');
assert.equal(hulu.metas[0].description.match(/┃/g).length, 2, 'frame not doubled');
assert.ok(hulu.metas[0].description.endsWith('\nPlot'));
console.log('Run 2 OK: caches used, failed platform fell back');

// ---------- Run 3: stream check off ----------
await fs.rm(path.join(repoCopy, 'data'), { recursive: true, force: true });
failHulu = false; streamCalls = 0;
await build({ STREAM_CHECK: 'off', REGIONS: 'SE' });
assert.equal(streamCalls, 0);
console.log('Run 3 OK: stream check can be switched off');

server.close();
console.log('All tests passed');
