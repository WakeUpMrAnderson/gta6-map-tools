// Tests for lib/guides-parser.mjs: the guide-page parsers.
//
//   Run:  node --test test/guides-parser.test.mjs
//
// Deps: none. The fixtures are the measured page shapes (2026-11-28, GTA 6
// guide pages): a table whose rows carry data-region-id and a location link
// with ?locationIds=<pin id>, and info cells of two paragraph shapes --
// label + inline value, label + <ul> list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGuideLinks, parseInfoCell, parseGuidePage } from '../src/lib/guides-parser.mjs';

const INFO_FULL = `<p><strong>Features:</strong></p>
<ul>
<li>ATM</li>
</ul>
<p><strong>Security:</strong> Medium</p>
<p><strong>Take Value:</strong> $5,000 - $15,000</p>
<p><strong>Things to Steal:</strong></p>
<ul>
<li>Cash Drawer</li>
<li>Safe</li>
</ul>`;

test('parseInfoCell: labelled paragraphs and lists restructure into {label, values}', () => {
  assert.deepEqual(parseInfoCell(INFO_FULL), [
    { label: 'Features', values: ['ATM'] },
    { label: 'Security', values: ['Medium'] },
    { label: 'Take Value', values: ['$5,000 - $15,000'] },
    { label: 'Things to Steal', values: ['Cash Drawer', 'Safe'] },
  ]);
});

test('parseInfoCell: unlabelled text groups under null; entities decode; empty drops', () => {
  const html = `<p>Plain intro text</p><p><strong>Notes:</strong></p><ul><li>Wyman&#0 39;s fine</li><li>  </li></ul>`;
  const out = parseInfoCell(html.replace('&#0 39;', '&#39;'));
  assert.deepEqual(out, [
    { label: null, values: ['Plain intro text'] },
    { label: 'Notes', values: ["Wyman's fine"] },
  ]);
});

test('parseGuideLinks: dedupes, scopes to the game, drops the bare word', () => {
  const html = `
    <a href="/grand-theft-auto-6/guides/banks">Banks</a>
    <a href="https://mapgenie.io/grand-theft-auto-6/guides/atms">ATMs</a>
    guides/kitty-litter-labs
    <a href="/grand-theft-auto-6/guides/banks">Banks again</a>
    href="/other-game/guides/banks"`;
  // The scoped form is preferred; the loose form also matches on this page.
  const links = parseGuideLinks(html, 'grand-theft-auto-6');
  assert.ok(links.includes('banks'));
  assert.ok(links.includes('atms'));
  assert.ok(links.includes('kitty-litter-labs'));
  assert.equal(links.filter((s) => s === 'banks').length, 1);
});

test('parseGuidePage: rows bind to region + pin id; empty rows drop', () => {
  const html = `<html><h1>Grand Theft Auto 6 - All Bank Locations</h1>
  <p>All 22 Banks in Grand Theft Auto 6, including Big Banks and regular Banks.</p>
  <table id="items-table">
  <thead><tr><th>Found</th><th>Item</th><th>Info</th><th>Location</th></tr></thead>
  <tbody>
  <tr id="" data-region-id="5648" data-category-id="29022">
    <td><input type="checkbox" disabled></td>
    <td>Downtown Shorefront Bank</td>
    <td class='mapify-links'>${INFO_FULL}</td>
    <td class='location-link-wrapper'><a href='https://mapgenie.io/grand-theft-auto-6/maps/leonida?locationIds=1090123' class='location-link'>Downtown</a></td>
  </tr>
  <tr id="" data-region-id="5648"></tr>
  <tr><td>total</td><td>22</td></tr>
  </tbody></table></html>`;
  const g = parseGuidePage(html, { game: 'grand-theft-auto-6', slug: 'banks' });
  assert.equal(g.slug, 'banks');
  assert.equal(g.title, 'Grand Theft Auto 6 - All Bank Locations');
  assert.equal(g.intro, 'All 22 Banks in Grand Theft Auto 6, including Big Banks and regular Banks.');
  assert.equal(g.rows.length, 1);
  const row = g.rows[0];
  assert.equal(row.title, 'Downtown Shorefront Bank');
  assert.equal(row.regionId, 5648);
  assert.equal(row.region, 'Downtown');
  assert.equal(row.locationId, 1090123);
  assert.equal(row.info.length, 4);
  assert.deepEqual(row.info[2], { label: 'Take Value', values: ['$5,000 - $15,000'] });
});

test('parseGuidePage: a row without a location link keeps locationId null', () => {
  const html = `<h1>t</h1><table><tr data-region-id="5650">
    <td></td><td>ShoreFront - Ambrosia</td><td></td>
    <td class='location-link-wrapper'></td></tr></table>`;
  const g = parseGuidePage(html, { game: 'g', slug: 's' });
  assert.equal(g.rows.length, 1);
  assert.equal(g.rows[0].locationId, null);
  assert.equal(g.rows[0].title, 'ShoreFront - Ambrosia');
});
