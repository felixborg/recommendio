// Recommendio: put Recommendio's rows directly under "Continue watching" and
// hide every other addon's rows from the Stremio Home screen.
//
// How to run: sign in at https://web.stremio.com, open the browser console
// (F12 -> Console), paste this whole file and press Enter. Or use the
// bookmarklet on https://felixborg.github.io/recommendio/home-layout.html
//
// What it does, on your Stremio account (so every device gets it):
//  - moves Recommendio to the top of the addon list and refreshes its stored
//    definition (Stremio otherwise keeps the one from install time)
//  - hides other addons' Home rows. Catalogs that support search stay
//    searchable; catalogs needed for Discover/Calendar (required filters) stay.
//  - saves a backup of the previous setup in this browser first
//    (localStorage key "rio_backup_addons_<time>"), restorable with
//    rioRestoreHomeLayout()
// Streams, subtitles and title details from other addons are not touched.
(async () => {
  const RIO = 'community.recommendio';
  const profile = JSON.parse(localStorage.getItem('profile') || 'null');
  const key = profile?.auth?.key;
  if (!key) return alert('Recommendio: please sign in to Stremio Web first.');
  const api = (type, body) => fetch(`https://api.strem.io/api/${type.charAt(0).toLowerCase() + type.slice(1)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type, authKey: key, ...body }),
  }).then((r) => r.json());
  const refreshLocal = async () => {
    const r = await api('AddonCollectionGet', { update: false });
    const p = JSON.parse(localStorage.getItem('profile'));
    p.addons = r.result.addons;
    localStorage.setItem('profile', JSON.stringify(p));
  };

  window.rioRestoreHomeLayout = async () => {
    const k = Object.keys(localStorage).filter((x) => x.startsWith('rio_backup_addons_')).sort().at(-1);
    if (!k) return alert('No Recommendio backup found in this browser.');
    const r = await api('AddonCollectionSet', { addons: JSON.parse(localStorage.getItem(k)) });
    if (!r.result?.success) return alert('Restore failed: ' + JSON.stringify(r.error || r));
    await refreshLocal();
    alert('Previous addon setup restored. Reloading.');
    location.reload();
  };

  const got = await api('AddonCollectionGet', { update: false });
  const addons = got.result?.addons;
  if (!addons) return alert('Could not read your addons: ' + JSON.stringify(got.error || got));
  const idx = addons.findIndex((a) => a.manifest.id === RIO);
  if (idx < 0) return alert('Recommendio is not installed on this account. Install it first: https://felixborg.github.io/recommendio/');
  localStorage.setItem(`rio_backup_addons_${Date.now()}`, JSON.stringify(addons));

  const log = [];
  for (const a of addons) {
    if (a.manifest.id === RIO || !Array.isArray(a.manifest.catalogs)) continue;
    a.manifest.catalogs = a.manifest.catalogs.map((c) => {
      const extra = c.extra || [];
      if (extra.some((e) => e.isRequired && e.name !== 'skip')) return c; // not on Home anyway
      const search = extra.find((e) => e.name === 'search');
      if (search) {
        search.isRequired = true;
        c.extra = [search, ...extra.filter((e) => e !== search)];
        if (c.extraRequired) c.extraRequired = [...new Set([...c.extraRequired, 'search'])];
        log.push(`${a.manifest.name}: "${c.name || c.id}" hidden (still searchable)`);
        return c;
      }
      log.push(`${a.manifest.name}: "${c.name || c.id}" removed from Home`);
      return null;
    }).filter(Boolean);
  }
  const [rio] = addons.splice(idx, 1);
  // Refresh Recommendio's stored definition so new rows/dropdowns show up.
  try {
    const live = await fetch(rio.transportUrl, { cache: 'no-store' }).then((r) => r.json());
    if (live?.id === RIO) { rio.manifest = live; log.push('Recommendio: refreshed to the latest version'); }
  } catch {}
  addons.unshift(rio);

  const set = await api('AddonCollectionSet', { addons });
  if (!set.result?.success) return alert('Saving failed: ' + JSON.stringify(set.error || set));
  await refreshLocal();
  console.log('Recommendio home layout applied:\n' + (log.join('\n') || 'nothing else to hide'));
  alert(`Done. Recommendio is first and ${log.length} other row(s) are hidden.\nRestart Stremio on your TV and phone to see it.`);
  location.reload();
})();
