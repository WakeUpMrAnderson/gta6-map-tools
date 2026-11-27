// Atomic file writes (BACKLOG 3): an interrupted save must never be permanent.
//
// Before this module, fetch-pin-images and every fetch-data write were a plain
// writeFile -- a run killed mid-write (gate timeout, Ctrl-C) left a truncated
// JSON payload or pin image at the real path, and the resume gates trusted
// whatever existed, so the truncation survived every later re-run.
//
// Write to a unique temp sibling, then rename within the same directory. The
// rename is the commit point -- the destination either does not exist yet or
// holds every byte, so truncation-at-write becomes impossible by construction.
// The caller
// creates the destination directory (every call site already does); the temp
// name carries the pid so two concurrent runs cannot collide on one .part.
import { writeFile, rename } from 'node:fs/promises';

export async function writeFileAtomic(dest, data) {
  const tmp = `${dest}.${process.pid}.part`;
  await writeFile(tmp, data);
  await rename(tmp, dest);
}
