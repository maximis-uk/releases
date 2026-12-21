import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const collector = path.join(root, 'scripts', 'collect-release-assets.mjs');
const scanner = path.join(root, 'scripts', 'check-public.mjs');

// One stored entry with a local header, central directory and end record.
function zip(data) {
  const name = Buffer.from('entry.txt');
  const body = Buffer.from(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(body), 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(body.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc32(body), 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(body.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + body.length, 16);
  return Buffer.concat([local, name, body, central, name, end]);
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-collection-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  return dir;
}

function asset(dir, name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return { name, browser_download_url: pathToFileURL(file).href, size: content.length };
}

function release(tag, notes, assets, extra = {}) {
  return { tag_name: tag, draft: false, published_at: '2026-12-01T12:00:00Z', body: notes, assets, ...extra };
}

function collect(dir, releases) {
  const fixture = path.join(dir, 'releases.json');
  const out = path.join(dir, 'collected');
  fs.writeFileSync(fixture, JSON.stringify(releases));
  const result = spawnSync(process.execPath, [collector, '--out', out], {
    encoding: 'utf8', env: { ...process.env, RELEASES_FIXTURE: fixture },
  });
  return { result, out };
}

function scan(out) {
  return spawnSync(process.execPath, [scanner, path.join(out, 'notes'), path.join(out, 'assets'), '--exceptions', path.join(root, 'publication-exceptions.json')], { encoding: 'utf8' });
}

test('an MCP-only release is collected and the real public scan rejects a planted zip path', t => {
  const dir = setup(t);
  const planted = 'C' + ':/invented/work/entry.txt';
  const mcp = asset(dir, 'ppmcp.zip', zip(planted));
  const { result, out } = collect(dir, [release('ppmcp-v1.0.0', 'MCP notes', [mcp])]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(out, 'notes', 'release-1.md'), 'utf8'), 'MCP notes');
  assert.deepEqual(fs.readFileSync(path.join(out, 'assets', 'release-1', 'ppmcp.zip')), zip(planted));
  const checked = scan(out);
  assert.equal(checked.status, 1, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /ppmcp\.zip!entry\.txt:1: drive-path/);
  assert.ok(!(checked.stdout + checked.stderr).includes(planted));
});

test('both products, every zip and both notes are collected', t => {
  const dir = setup(t);
  const mcp = asset(dir, 'ppmcp.zip', zip('MCP package'));
  const analyser = asset(dir, 'ppanalyser.zip', zip('Analyser package'));
  const extra = asset(dir, 'extras.ZIP', zip('Extras'));
  const ignored = { name: 'checksums.txt' };
  const { result, out } = collect(dir, [
    release('ppmcp-v1.0.0', 'MCP notes', [mcp, ignored]),
    release('ppanalyser-v1.0.0', 'Analyser notes', [analyser, extra]),
    release('ppmcp-v2.0.0', 'Draft', [mcp], { draft: true, published_at: null }),
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(path.join(out, 'notes')).sort(), ['release-1.md', 'release-2.md']);
  assert.equal(fs.readFileSync(path.join(out, 'notes', 'release-1.md'), 'utf8'), 'MCP notes');
  assert.equal(fs.readFileSync(path.join(out, 'notes', 'release-2.md'), 'utf8'), 'Analyser notes');
  const assets = path.join(out, 'assets');
  assert.deepEqual(fs.readdirSync(assets).sort(), ['release-1', 'release-2']);
  assert.deepEqual(fs.readdirSync(path.join(assets, 'release-1')), ['ppmcp.zip']);
  assert.deepEqual(fs.readdirSync(path.join(assets, 'release-2')).sort(), ['extras.ZIP', 'ppanalyser.zip']);
  assert.deepEqual(fs.readFileSync(path.join(assets, 'release-1', 'ppmcp.zip')), zip('MCP package'));
  assert.deepEqual(fs.readFileSync(path.join(assets, 'release-2', 'ppanalyser.zip')), zip('Analyser package'));
  assert.deepEqual(fs.readFileSync(path.join(assets, 'release-2', 'extras.ZIP')), zip('Extras'));
  assert.equal(scan(out).status, 0);
});

test('published prereleases and repeated asset names are retained', t => {
  const dir = setup(t);
  const previous = asset(dir, 'package.zip', zip('Previous package'));
  const latestDir = path.join(dir, 'latest');
  fs.mkdirSync(latestDir);
  const latest = asset(latestDir, 'package.zip', zip('Latest package'));
  const { result, out } = collect(dir, [
    release('quartz-v1.0.0', 'Previous notes', [previous]),
    release('quartz-v2.0.0', 'Latest notes', [latest], { prerelease: true }),
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(path.join(out, 'assets', 'release-1', 'package.zip')), zip('Previous package'));
  assert.deepEqual(fs.readFileSync(path.join(out, 'assets', 'release-2', 'package.zip')), zip('Latest package'));
  assert.equal(fs.readFileSync(path.join(out, 'notes', 'release-2.md'), 'utf8'), 'Latest notes');
});

test('a missing zip stops collection', t => {
  const dir = setup(t);
  const missing = { name: 'missing.zip', browser_download_url: pathToFileURL(path.join(dir, 'missing.zip')).href };
  const { result } = collect(dir, [release('ppmcp-v1.0.0', 'Notes', [missing])]);
  assert.equal(result.status, 1);
});

test('a notes-only release is collected with an empty asset folder and passes the public scan', t => {
  const dir = setup(t);
  const mcp = asset(dir, 'ppmcp.zip', zip('MCP package'));
  const { result, out } = collect(dir, [
    release('ppmcp-v1.0.3', 'Notes only', []),
    release('ppmcp-v1.0.2', 'Older notes', [mcp]),
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(out, 'notes', 'release-1.md'), 'utf8'), 'Notes only');
  assert.deepEqual(fs.readdirSync(path.join(out, 'assets', 'release-1')), []);
  assert.deepEqual(fs.readdirSync(path.join(out, 'assets', 'release-2')), ['ppmcp.zip']);
  const checked = scan(out);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
});
