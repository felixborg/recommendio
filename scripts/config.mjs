// Platforms shown as rows, in this order. tmdbNames are matched (case and
// punctuation ignored) against TMDB's provider list for the chosen region;
// platforms with no match in that region are skipped automatically.
export const PLATFORMS = [
  { key: 'netflix', name: 'Netflix', tmdbNames: ['Netflix', 'Netflix Standard with Ads'] },
  { key: 'prime', name: 'Prime Video', tmdbNames: ['Amazon Prime Video', 'Amazon Prime Video with Ads'] },
  { key: 'disney', name: 'Disney+', tmdbNames: ['Disney Plus', 'Disney+'] },
  { key: 'hbomax', name: 'HBO Max', tmdbNames: ['HBO Max', 'Max', 'Max Amazon Channel'] },
  { key: 'appletv', name: 'Apple TV+', tmdbNames: ['Apple TV Plus', 'Apple TV+', 'Apple TV'] },
  { key: 'hulu', name: 'Hulu', tmdbNames: ['Hulu'] },
  { key: 'paramount', name: 'Paramount+', tmdbNames: ['Paramount Plus', 'Paramount+', 'Paramount Plus Premium', 'Paramount Plus Essential', 'Paramount+ with Showtime'] },
  { key: 'peacock', name: 'Peacock', tmdbNames: ['Peacock Premium', 'Peacock', 'Peacock Premium Plus'] },
  // Regional big players: only appear where TMDB lists them.
  { key: 'skyshowtime', name: 'SkyShowtime', tmdbNames: ['SkyShowtime'] },
  { key: 'viaplay', name: 'Viaplay', tmdbNames: ['Viaplay'] },
  { key: 'crunchyroll', name: 'Crunchyroll', tmdbNames: ['Crunchyroll'] },
  { key: 'svtplay', name: 'SVT Play', tmdbNames: ['SVT Play'] },
  { key: 'tv4play', name: 'TV4 Play', tmdbNames: ['TV4 Play'] },
];

export const ADDON = {
  id: 'community.recommendio',
  version: '1.0.0',
  name: 'Recommendio',
  description: 'Daily Top 10 movies and series for every big streaming platform, with IMDb and Rotten Tomatoes scores.',
  resources: ['catalog'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  behaviorHints: { configurable: true, configurationRequired: false },
};

// Countries built every day. The first entry is the default for the plain
// manifest URL when US is not in the list.
export const DEFAULT_REGIONS = [
  'US', 'SE', 'GB', 'CA', 'AU', 'IE', 'DE', 'FR', 'ES', 'IT', 'NL',
  'NO', 'DK', 'FI', 'PL', 'BR', 'MX', 'IN',
];

export const REGION_NAMES = {
  US: 'United States', SE: 'Sweden', GB: 'United Kingdom', CA: 'Canada',
  AU: 'Australia', IE: 'Ireland', DE: 'Germany', FR: 'France', ES: 'Spain',
  IT: 'Italy', NL: 'Netherlands', NO: 'Norway', DK: 'Denmark', FI: 'Finland',
  PL: 'Poland', BR: 'Brazil', MX: 'Mexico', IN: 'India',
};
