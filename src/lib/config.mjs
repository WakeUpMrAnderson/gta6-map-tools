// Network-level constants shared by every map in the registry.
//
// Per-map facts -- extents, tile paths, zoom ranges, tile sets -- live in
// lib/maps.mjs, measured per map against the live site. This file is only the
// plumbing every map shares.
export const TILES_CDN = 'https://tiles.mapgenie.io/games/';
export const MEDIA_CDN = 'https://media.mapgenie.io/';

export const HEADERS = {
  // The site 403s requests without a browser UA (Fastly WAF, "IFW-U01").
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://mapgenie.io/',
};

// Measured: ~1.6 s/tile, latency-bound, and no throttling observed at 1..24.
export const CONCURRENCY = 16;
export const RETRIES = 3;
