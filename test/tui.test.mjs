// The hub TUI's pure half (src/lib/tui.mjs): byte formatting, progress bars,
// log tails, display ordering and the frame builder. The interactive shell is
// exercised live via hub-tui.mjs --once; these tests pin the strings it draws.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bar, fmtBytes, fmtUptime, moveSelection, orderMaps, renderFrame, tailLines, visibleWidth } from '../src/lib/tui.mjs';

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

test('fmtBytes: B/KB/MB/GB and the null case', () => {
  assert.equal(fmtBytes(0), '0 B');
  assert.equal(fmtBytes(745), '745 B');
  assert.equal(fmtBytes(745 * 1024), '745 KB');
  assert.equal(fmtBytes(12.3 * 1024 * 1024), '12.3 MB');
  assert.equal(fmtBytes(2.14 * 1024 * 1024 * 1024), '2.14 GB');
  assert.equal(fmtBytes(null), '—');
  assert.equal(fmtBytes(undefined), '—');
  assert.equal(fmtBytes(Number.NaN), '—');
});

test('bar: fills proportionally and clamps', () => {
  assert.equal(bar(0, 10), '░'.repeat(10));
  assert.equal(bar(100, 10), '▓'.repeat(10));
  assert.equal(bar(50, 10), '▓▓▓▓▓░░░░░');
  assert.equal(bar(150, 4), '▓▓▓▓');
  assert.equal(bar(-5, 4), '░░░░');
  assert.equal(bar('junk', 3), '░░░');
});

test('tailLines: last n, tolerant of CRLF and trailing newline', () => {
  assert.deepEqual(tailLines('a\nb\nc\nd', 2), ['c', 'd']);
  assert.deepEqual(tailLines('a\r\nb\r\nc\r\n', 2), ['b', 'c']);
  assert.deepEqual(tailLines('', 3), []);
  assert.deepEqual(tailLines('x', 0), []);
});

test('fmtUptime: seconds, minutes, hours', () => {
  assert.equal(fmtUptime(12_000), '12s');
  assert.equal(fmtUptime(65_000), '1m 05s');
  assert.equal(fmtUptime(2 * 3600_000 + 14 * 60_000), '2h 14m');
  assert.equal(fmtUptime(null), '—');
});

test('orderMaps: jobs first, then ready, then the rest; input untouched', () => {
  const maps = [
    { key: 'b/b', status: 'ready' },
    { key: 'z/a', status: 'not-added' },
    { key: 'a/a', status: 'ready' },
    { key: 'c/c', status: 'error' },
  ];
  const jobs = [{ key: 'z/a' }];
  const out = orderMaps(maps, jobs);
  assert.deepEqual(out.map((m) => m.key), ['z/a', 'a/a', 'b/b', 'c/c']);
  assert.equal(maps[0].key, 'b/b'); // original order preserved
});

// Arrow-key traversal must walk the RENDERED order (orderMaps), not the
// catalog order state keeps -- the reported bug: down from a mid-panel
// not-downloaded row teleported the highlight into the ready group.
test('moveSelection: walks the rendered order -- job, ready, error, rest', () => {
  const maps = [
    { key: 'a/one', status: 'not-added' },
    { key: 'g/job', status: 'downloading' },
    { key: 'b/two', status: 'ready' },
    { key: 'c/three', status: 'ready' },
    { key: 'e/five', status: 'error' },
  ];
  const jobs = [{ key: 'g/job' }];
  // orderMaps: g/job -> b/two -> c/three -> e/five -> a/one
  assert.deepEqual(orderMaps(maps, jobs).map((m) => m.key), ['g/job', 'b/two', 'c/three', 'e/five', 'a/one']);
  assert.equal(moveSelection(maps, jobs, 'g/job', 1), 'b/two');
  assert.equal(moveSelection(maps, jobs, 'b/two', 1), 'c/three');
  assert.equal(moveSelection(maps, jobs, 'c/three', 1), 'e/five');
  assert.equal(moveSelection(maps, jobs, 'e/five', 1), 'a/one');
  assert.equal(moveSelection(maps, jobs, 'a/one', -1), 'e/five');
  assert.equal(moveSelection(maps, jobs, 'g/job', -1), 'g/job'); // clamps at the top
  assert.equal(moveSelection(maps, jobs, 'a/one', 1), 'a/one');  // clamps at the end
});

test('moveSelection: the reported bug -- down from a mid-panel not-downloaded row stays in its group', () => {
  const maps = [
    { key: 'm/mid1', status: 'not-added' },
    { key: 'z/alpha', status: 'ready' },
    { key: 'm/mid2', status: 'not-added' },
    { key: 'b/beta', status: 'ready' },
  ];
  // orderMaps: b/beta -> z/alpha (ready, alphabetical) -> m/mid1 -> m/mid2
  assert.deepEqual(orderMaps(maps, []).map((m) => m.key), ['b/beta', 'z/alpha', 'm/mid1', 'm/mid2']);
  assert.equal(moveSelection(maps, [], 'm/mid1', 1), 'm/mid2');
  assert.equal(moveSelection(maps, [], 'm/mid2', 1), 'm/mid2'); // the end clamps
  assert.equal(moveSelection(maps, [], 'm/mid1', -1), 'z/alpha');
});

test('moveSelection: a key the panel does not render resolves to the first row; empty -> null', () => {
  const maps = [{ key: 'a/one', status: 'ready' }, { key: 'b/two', status: 'not-added' }];
  assert.equal(moveSelection(maps, [{ key: 'game:unknown' }], 'game:unknown', 1), 'a/one');
  assert.equal(moveSelection(maps, [], null, 1), 'a/one');
  assert.equal(moveSelection(maps, [], 'gone/missing', -1), 'a/one');
  assert.equal(moveSelection([], [], 'a/one', 1), null);
});

test('renderFrame: a running server shows pid, uptime, port and the ready count', () => {
  const frame = strip(renderFrame({
    server: { running: true, pid: 4242, port: 8899, uptimeMs: 2 * 3600_000 + 14 * 60_000, responding: true },
    jobs: [],
    maps: [{ key: 'hollow-knight/hallownest', title: 'Hallownest', status: 'ready', sizeText: '12.3 MB' }],
    logLines: ['serving out on http://localhost:8899/'],
    selectedKey: 'hollow-knight/hallownest',
    notice: '',
  }, 80, 20));
  assert.match(frame, /pid 4242/);
  assert.match(frame, /up 2h 14m/);
  assert.match(frame, /port 8899/);
  assert.match(frame, /1\/1 ready/);
  assert.match(frame, /hollow-knight\/hallownest/);
  assert.match(frame, /ready 12\.3 MB/);
  assert.match(frame, /serving out on http:\/\/localhost:8899\//);
});

test('renderFrame: a stopped server says STOPPED and offers the start key', () => {
  const frame = strip(renderFrame({
    server: { running: false, pid: null, port: 8899, uptimeMs: null, responding: false },
    jobs: [], maps: [], logLines: [], selectedKey: null, notice: '',
  }, 80, 20));
  assert.match(frame, /STOPPED/);
  assert.match(frame, /press s to start/);
});

test('renderFrame: an active job renders a stage, a percentage and a bar', () => {
  const frame = strip(renderFrame({
    server: { running: true, pid: 1, port: 8899, uptimeMs: 1000, responding: true },
    jobs: [{ key: 'onimusha-way-of-the-sword/kiyomizu-dera-temple', status: 'downloading', stage: 'mirror', progress: 63 }],
    maps: [
      { key: 'onimusha-way-of-the-sword/kiyomizu-dera-temple', title: 'K', status: 'not-added', sizeText: null },
      { key: 'a/a', title: 'A', status: 'ready', sizeText: '1.0 MB' },
    ],
    logLines: ['[kiyomizu-dera-temple] mirror: 800/1266 tiles (63%)'],
    selectedKey: 'onimusha-way-of-the-sword/kiyomizu-dera-temple',
    notice: '',
  }, 100, 20));
  assert.match(frame, /mirror  63% [▓░]+/);
  assert.match(frame, /mirror: 800\/1266 tiles \(63%\)/);
  // The job's map outranks the ready one in display order.
  const lines = frame.split('\n').map((l) => l.trim()).filter(Boolean);
  const jobLine = lines.findIndex((l) => l.includes('kiyomizu-dera-temple'));
  const readyLine = lines.findIndex((l) => l.includes('a/a'));
  assert.ok(jobLine !== -1 && readyLine !== -1 && jobLine < readyLine, 'job row should come before the ready row');
});

test('renderFrame: every line fits the terminal width (no soft-wrap)', () => {
  const frame = strip(renderFrame({
    server: { running: true, pid: 1, port: 8899, uptimeMs: 1000, responding: true },
    jobs: [{ key: 'g/very-long-slug-that-must-be-truncated-to-fit', status: 'downloading', stage: 'mirror', progress: 40 }],
    maps: [{ key: 'g/very-long-slug-that-must-be-truncated-to-fit', title: 'X', status: 'not-added', sizeText: null }],
    logLines: ['x'.repeat(300)],
    selectedKey: 'g/very-long-slug-that-must-be-truncated-to-fit',
    notice: 'a notice line that is also far too long for the terminal and must be truncated by the frame builder to fit',
  }, 60, 16));
  for (const line of frame.split('\n')) {
    assert.ok(line.length <= 60, `line exceeds 60 cols: ${line.length}`);
  }
  // The frame must occupy exactly the requested row count.
  assert.equal(frame.split('\n').length, 16);
});

test('renderFrame: the selection stays visible in a long list (scroll window)', () => {
  const maps = Array.from({ length: 50 }, (_, i) => ({ key: `g/map-${String(i).padStart(2, '0')}`, title: 'M', status: 'not-added', sizeText: null }));
  const frame = strip(renderFrame({
    server: { running: true, pid: 1, port: 8899, uptimeMs: 1000, responding: true },
    jobs: [], maps, logLines: [], selectedKey: 'g/map-45', notice: '',
  }, 80, 24));
  assert.match(frame, /g\/map-45/);
  // The folded range describes the maps window, and says so (was "log · N–M",
  // which read as log content -- user report 2026-11-16).
  assert.match(frame, /maps \d+–\d+\/50 · log/);
});
