# Recommendio

A Stremio addon that puts daily **Top 10** rows for every big streaming service (Netflix, Prime Video, Disney+, HBO Max, Apple TV+, Hulu, Paramount+, Peacock, plus SkyShowtime, Viaplay, SVT Play and others where available) on Stremio's home screen and Discover page. Rows follow the country you pick and refresh every day.

**Install page:** https://felixborg.github.io/recommendio/

## How it works

- `scripts/build.mjs` runs daily in GitHub Actions (`.github/workflows/daily.yml`, 04:00 UTC).
- It asks [TMDB](https://www.themoviedb.org/) which titles are on each platform in each country (TMDB's watch-provider data comes from JustWatch):
  - **Top 10**: the 10 most popular titles on that platform today.
  - **Trending Worldwide** and **Trending in <your country>** (only titles streamable there, tagged with the service): about 200 titles each, scrollable under See All, with a period dropdown (Today, This week, This month, This year, Last year). Today/This week use TMDB's trending lists; longer periods use the most popular releases of that period.
- Titles without an audience (too few TMDB votes) or without any streams (checked against Torrentio's public endpoint, cached; `STREAM_CHECK=off` disables) are left out.
- Every title is mapped to its IMDb id, so Stremio shows full details from Cinemeta and your stream addons work as usual.
- Scores come from [MDBList](https://mdblist.com/) (IMDb, Rotten Tomatoes critics, Rotten Tomatoes audience), fetched in batches of 200 and cached for 5 days in `data/ratings.json`. Without an MDBList key, IMDb ratings come from Cinemeta.
- Sort orders: Popular (Top 10 rank), IMDb rating, RT critics, RT audience, and a Combined score (the average of IMDb x10 and both RT scores, nudged toward 60 when a title has fewer than three scores).
- Output is a static addon built into `dist/` and deployed to GitHub Pages by the workflow:
  - `/<COUNTRY>/manifest.json` (Popular order) and `/<COUNTRY>/<sort>/manifest.json` (`imdb`, `rt-critics`, `rt-audience`, `combined`)
  - every row also has a Discover dropdown: `/catalog/<type>/<id>/genre=<option>.json`
  - `/manifest.json` is the US Popular version.
- If a row fails to refresh, yesterday's version is read back from the live site.

## Setup (one time)

1. Get a free TMDB API key: https://www.themoviedb.org/settings/api
2. Add it in this repo: Settings → Secrets and variables → Actions → New repository secret, name `TMDB_API_KEY`.
3. Optional but recommended: a free MDBList key (mdblist.com → Preferences) as secret `MDBLIST_API_KEY`, for Rotten Tomatoes scores.
4. Settings → Pages → Source "GitHub Actions".
5. Actions → Refresh catalogs → Run workflow.

Optional: set a repository variable `REGIONS` (e.g. `SE,US,GB`) to build only those countries.

## Develop

```
npm test                         # offline test against a fake TMDB
TMDB_API_KEY=... REGIONS=SE npm run build
```

Platforms and countries are listed in `scripts/config.mjs`.

This product uses the TMDB API but is not endorsed or certified by TMDB.

## Home screen layout (Recommendio first, other rows hidden)

Stremio has no setting for row order, so `tools/home-layout.js` changes it on your Stremio account (all devices follow):

- moves Recommendio to the top, directly under Continue watching
- hides other addons' Home rows (searchable catalogs stay searchable; Discover/Calendar catalogs stay)
- saves a backup of the old setup in your browser first; undo with `rioRestoreHomeLayout()`

Run it: open https://felixborg.github.io/recommendio/home-layout.html and use the bookmarklet on web.stremio.com, or paste `tools/home-layout.js` into the browser console there. Re-run after installing a new addon or reinstalling Recommendio.
