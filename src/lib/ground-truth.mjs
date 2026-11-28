// Pure logic for the ground-truth check (check-ground-truth.mjs): the CDN URL
// for a mirrored tile at the registry's URL shape, and the byte comparison.
// Injectable-free and dependency-free so test/ground-truth.test.mjs can pin
// the shapes without network.

/** The CDN URL for a tile remote path ("path/set/z/a/b.jpg") at axis shape. */
export function groundTruthUrl(remote, { cdn = 'https://tiles.mapgenie.io/games/' } = {}) {
  return cdn + remote;
}

/** Byte equality with a size guard: different lengths fail before hashing. */
export function compareTileBytes(local, remote) {
  if (!Buffer.isBuffer(local) || !Buffer.isBuffer(remote)) return { ok: false, reason: 'not buffers' };
  if (local.length !== remote.length) return { ok: false, reason: `size ${local.length} != ${remote.length}` };
  const ok = local.equals(remote);
  return ok ? { ok: true } : { ok: false, reason: 'bytes differ (same size -- content transposed?)' };
}
