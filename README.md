# Recommendio

A Stremio addon that puts **Top 10** and **Recommended** rows for every big streaming service (Netflix, Prime Video, Disney+, HBO Max, Apple TV+, Hulu, Paramount+, Peacock, plus SkyShowtime, Viaplay, SVT Play and others where available) on Stremio's home screen and Discover page. Rows follow the country you pick and refresh every day.

**Install page:** https://felixborg.github.io/recommendio/

## How it works

- `scripts/build.mjs` runs daily in GitHub Actions (`.github/workflows/daily.yml`, 04:00 UTC).
- It asks [TMDB](https://www.themoviedb.org/) which titles are on each platform in each country (TMDB's watch-provider data comes from JustWatch):
  - **Top 10**: the 10 most popular titles on that platform today.
  - **Recommended**: well-reviewed titles on that platform that people are watching now, excluding today's Top 10 (up to 40).
  - **Trending Today**: TMDB's daily trending movies and series across all platforms.
- Every title is mapped to its IMDb id, so Stremio shows full details from Cinemeta and your stream addons work as usual.
- Output is a static addon in `docs/`, served by GitHub Pages:
  - `docs/<COUNTRY>/manifest.json` and `docs/<COUNTRY>/catalog/<type>/<id>.json`
  - `docs/manifest.json` is the US version.
- If a row fails to refresh, yesterday's version is kept. If a whole country fails, its previous files stay online.

## Setup (one time)

1. Get a free TMDB API key: https://www.themoviedb.org/settings/api
2. Add it in this repo: Settings → Secrets and variables → Actions → New repository secret, name `TMDB_API_KEY`.
3. Settings → Pages → Source "Deploy from a branch", branch `main`, folder `/docs`.
4. Actions → Refresh catalogs → Run workflow.

Optional: set a repository variable `REGIONS` (e.g. `SE,US,GB`) to build only those countries.

## Develop

```
npm test                         # offline test against a fake TMDB
TMDB_API_KEY=... REGIONS=SE npm run build
```

Platforms and countries are listed in `scripts/config.mjs`.

This product uses the TMDB API but is not endorsed or certified by TMDB.
