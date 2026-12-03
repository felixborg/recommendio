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

export class StreamCheck {
  constructor(file) {
    this.file = file;
    this.cache = {};
    this.stats = { checked: 0, cached: 0, none: 0, errors: 0, enabled: ENABLED };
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
    try {
      const ctrl = AbortSignal.timeout(15000);
      const res = await fetch(`${BASE}/stream/${type}/${sid}.json`, { signal: ctrl, headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      const n = Array.isArray(j?.streams) ? j.streams.length : 0;
      this.cache[id] = { n, t: Date.now() };
      this.stats.checked++;
      if (n === 0) this.stats.none++;
      return n > 0;
    } catch {
      this.stats.errors++;
      // If the stream addon is unreachable from here, stop asking for this run.
      if (this.stats.errors >= 25 && this.stats.errors > this.stats.checked) {
        if (!this.tripped) console.warn('Stream check unavailable; keeping titles unfiltered this run');
        this.tripped = true;
      }
      return true;
    }
  }
}
