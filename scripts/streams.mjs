// "Has streams?" check for IMDb ids, cached across runs.
// Asks a public stream addon (Torrentio by default, without any debrid key)
// whether it lists at least one stream. Titles it has nothing for are left
// out of the rows. If the check itself fails, the title is kept.
import fs from 'node:fs/promises';
import path from 'node:path';

const BASE = (process.env.STREAM_CHECK_BASE || 'https://torrentio.strem.fun').replace(/\/$/, '');
const ENABLED = process.env.STREAM_CHECK !== 'off';
const POS_TTL = 14 * 864e5;
const NEG_TTL = 2 * 864e5;
const SPACING_MS = +(process.env.STREAM_CHECK_SPACING_MS || 300);

export class StreamCheck {
  constructor(file) {
    this.file = file;
    this.cache = {};
    this.stats = { checked: 0, cached: 0, none: 0, errors: 0, enabled: ENABLED };
    this.queue = Promise.resolve();
    this.nextAt = 0;
  }

  async load() {
    try { this.cache = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch {}
  }

  async save() {
    const cutoff = Date.now() - 60 * 864e5;
    for (const [k, v] of Object.entries(this.cache)) if (v.t < cutoff) delete this.cache[k];
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(this.cache));
  }

  // true = has streams (or unknown), false = checked and found none
  async has(id, type) {
    if (!ENABLED || this.tripped) return true;
    const c = this.cache[id];
    if (c && Date.now() - c.t < (c.n > 0 ? POS_TTL : NEG_TTL)) {
      this.stats.cached++;
      if (c.n === 0) this.stats.none++;
      return c.n > 0;
    }
    const sid = type === 'series' ? `${id}:1:1` : id;
    // One request at a time, spaced out, so the stream addon isn't hammered.
    const run = this.queue.then(async () => {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const wait = this.nextAt - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        this.nextAt = Date.now() + SPACING_MS;
        try {
          const res = await fetch(`${BASE}/stream/${type}/${sid}.json`, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
          if (res.status === 429 || res.status >= 500) {
            this.lastError = `HTTP ${res.status}`;
            this.nextAt = Date.now() + 5000 * attempt; // back off
            continue;
          }
          if (!res.ok) { this.lastError = `HTTP ${res.status}`; return null; }
          const j = await res.json();
          return Array.isArray(j?.streams) ? j.streams.length : 0;
        } catch (e) {
          this.lastError = e.message;
        }
      }
      return null;
    });
    this.queue = run.catch(() => null);
    const n = await run;
    if (n === null) {
      this.stats.errors++;
      this.stats.lastError = this.lastError;
      if (this.stats.errors >= 25 && this.stats.errors > this.stats.checked) {
        if (!this.tripped) console.warn(`Stream check unavailable (${this.lastError}); keeping titles unfiltered this run`);
        this.tripped = true;
      }
      return true;
    }
    this.cache[id] = { n, t: Date.now() };
    this.stats.checked++;
    if (n === 0) this.stats.none++;
    return n > 0;
  }
}
