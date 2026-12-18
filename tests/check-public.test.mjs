import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const script = path.join(root, 'scripts', 'check-public.mjs');
const fixtures = path.join(here, 'fixtures', 'check-public');

// Prohibited samples are assembled at run time so this file passes its own scan.
const bs = String.fromCharCode(92);
const SAMPLES = {
  'drive-backslash': ['C:' + bs + 'work' + bs + 'x', 'drive-path'],
  'drive-slash': ['d' + ':/work/x', 'drive-path'],
  unc: [bs + bs + 'files01' + bs + 'exports' + bs + 'notes', 'unc-path'],
  home: ['/ho' + 'me/x', 'home-path'],
  users: ['/Us' + 'ers/x', 'home-path'],
  azure: ['https://dev' + '.azure.com/x', 'azure-devops-url'],
};
const allValues = () => Object.values(SAMPLES).map(([v]) => v);

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'check-public-'));
}

function run(args, cwd) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd });
  return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
}

// A minimal zip writer: stored or deflated entries, optional comment.
function crc32(buf) {
  return zlib.crc32(buf) >>> 0;
}
function makeZip(entries, comment = '') {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? '', 'utf8');
    const deflate = e.deflate ?? false;
    const body = deflate ? zlib.deflateRawSync(data) : data;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(crc32(data), 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(crc32(data), 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const c = Buffer.from(comment, 'utf8');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(c.length, 20);
  return Buffer.concat([...locals, cd, end, c]);
}

function scanOne(setup, extraArgs = []) {
  const dir = tmp();
  try {
    setup(dir);
    return run([dir, ...extraArgs]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const assertNoValues = (r) => {
  for (const v of allValues()) {
    assert.ok(!r.all.includes(v), 'an output stream holds a planted value');
  }
};

for (const [key, [value, rule]] of Object.entries(SAMPLES)) {
  test(`planted ${key} fails in built HTML, notes, zip content and zip entry name`, () => {
    const r = scanOne((d) => {
      fs.writeFileSync(path.join(d, 'page.html'), `<html><body><p>see ${value} here</p></body></html>\n`);
      fs.writeFileSync(path.join(d, 'notes.md'), `Release notes\n\nmention ${value} now\n`);
      fs.writeFileSync(path.join(d, 'stored.zip'), makeZip([{ name: 'inner.txt', data: `x ${value} y\n` }]));
      fs.writeFileSync(path.join(d, 'deflated.zip'), makeZip([{ name: 'inner.txt', data: `x ${value} y\n`, deflate: true }]));
      fs.writeFileSync(path.join(d, 'named.zip'), makeZip([{ name: value, data: 'clean\n' }]));
    });
    assert.equal(r.code, 1);
    const lines = r.out.split('\n');
    for (const display of ['page.html', 'notes.md', 'stored.zip!inner.txt', 'deflated.zip!inner.txt']) {
      assert.ok(lines.some((l) => l.startsWith(`${display}:`) && l.endsWith(`: ${rule}`)), `${display} not reported as ${rule}`);
    }
    // The entry name itself matches, so it is shown as an item number.
    assert.ok(lines.some((l) => /^item-\d+:0: /.test(l) && l.endsWith(`: ${rule}`)), 'entry name not reported as an item number');
    assertNoValues(r);
  });
}

test('a nested zip is read entry by entry', () => {
  const inner = makeZip([{ name: 'deep.txt', data: SAMPLES.home[0] + '\n', deflate: true }]);
  const r = scanOne((d) => fs.writeFileSync(path.join(d, 'outer.zip'), makeZip([{ name: 'inner.zip', data: inner }])));
  assert.equal(r.code, 1);
  assert.match(r.out, /^outer\.zip!inner\.zip!deep\.txt:1: home-path$/m);
});

test('a zip comment is scanned', () => {
  const r = scanOne((d) => fs.writeFileSync(path.join(d, 'c.zip'), makeZip([{ name: 'a.txt', data: 'clean\n' }], SAMPLES.azure[0])));
  assert.equal(r.code, 1);
  assert.match(r.out, /^c\.zip:1: azure-devops-url$/m);
});

test('an unreadable archive is a finding', () => {
  const r = scanOne((d) => {
    const z = makeZip([{ name: 'a.txt', data: 'clean\n' }]);
    fs.writeFileSync(path.join(d, 'bad.zip'), z.subarray(0, z.length - 30));
  });
  assert.equal(r.code, 1);
  assert.match(r.out, /^bad\.zip:0: archive-unreadable$/m);
});

const PASSING = [
  'https://example.org/a:b',
  'https://example.org/x',
  'https://example.org/a:/x',
  'https://example.org/p/b:' + bs + 'y',
  'http://host/x?p=C' + ':/y',
  'C# 12',
];
const FAILING = [
  ['fi' + 'le:///C' + ':/x', 'file-url'],
  ['https://example.org/ C' + ':' + bs + 'x', 'drive-path'],
  ['"https://example.org/x" d' + ':/y', 'drive-path'],
  // G1: the masked URL ends at | ( ) [ ] { }.
  ['|https://example.org/x|C' + ':' + bs + 'work' + bs + 'x|', 'drive-path'],
  ['[link](https://example.org/x)C' + ':' + bs + 'work' + bs + 'x', 'drive-path'],
  ['https://example.org/a:/x C' + ':' + bs + 'work' + bs + 'x', 'drive-path'],
];

test('URL-like and ordinary text passes', () => {
  for (const line of PASSING) {
    const r = scanOne((d) => fs.writeFileSync(path.join(d, 'a.md'), `before ${line} after\n`));
    assert.equal(r.code, 0, `a passing sample failed: ${JSON.stringify(r.out)}`);
  }
  const alone = scanOne((d) => fs.writeFileSync(path.join(d, 'a.md'), PASSING.join('\n') + '\n'));
  assert.equal(alone.code, 0);
});

test('file URLs, a drive path after a URL and the G1 separators fail', () => {
  for (const [line, rule] of FAILING) {
    const r = scanOne((d) => fs.writeFileSync(path.join(d, 'a.md'), `${line}\n`));
    assert.equal(r.code, 1, 'a failing sample passed');
    assert.match(r.out, new RegExp(`^a\\.md:1: ${rule}$`, 'm'));
  }
});

test('a table row and a link each keep a local path visible', () => {
  const row = '| https://example.org/x |C' + ':' + bs + 'work' + bs + 'x| ok |\n';
  const r = scanOne((d) => fs.writeFileSync(path.join(d, 'table.md'), row));
  assert.equal(r.code, 1);
});

test('binary content is read by printable runs, with the stricter binary patterns', () => {
  const sample = SAMPLES['drive-backslash'][0];
  const ascii = Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(`  ${sample} `), Buffer.from([0, 0, 0])]);
  const utf16 = Buffer.concat([Buffer.from([0, 0, 1, 0]), Buffer.from(`  ${sample} `, 'utf16le'), Buffer.from([0, 0, 0])]);
  const noise = Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from('abcd Z' + ':/q'), Buffer.from([0, 0, 0])]);
  const r = scanOne((d) => {
    fs.writeFileSync(path.join(d, 'ascii.bin'), ascii);
    fs.writeFileSync(path.join(d, 'utf16.bin'), utf16);
    fs.writeFileSync(path.join(d, 'noise.bin'), noise);
  });
  assert.equal(r.code, 1);
  assert.match(r.out, /^ascii\.bin:\d+: drive-path$/m);
  assert.match(r.out, /^utf16\.bin:\d+: drive-path$/m);
  assert.doesNotMatch(r.out, /noise\.bin/);
  assertNoValues(r);
});

test('exceptions pass the pinned file only, by SHA-256, rule and count', () => {
  const sample = SAMPLES['drive-backslash'][0];
  const binary = Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(`  ${sample} `), Buffer.from([0, 0, 0])]);
  const sha = createHash('sha256').update(binary).digest('hex');
  const dir = tmp();
  try {
    const exceptions = (count) => {
      const file = path.join(dir, `ex-${count}.json`);
      fs.writeFileSync(file, JSON.stringify([{ sha256: sha, rule: 'drive-path', count, evidence: 'invented vendor sample', approvedBy: 'test' }]));
      return file;
    };
    const area = path.join(dir, 'area');
    fs.mkdirSync(area);
    fs.writeFileSync(path.join(area, 'pinned.bin'), binary);
    let r = run([area, '--exceptions', exceptions(1)]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^pinned\.bin:\d+: drive-path excepted$/m);
    assert.match(r.out, /1 excepted/);

    // The pin is the content, not the name.
    fs.renameSync(path.join(area, 'pinned.bin'), path.join(area, 'renamed.bin'));
    r = run([area, '--exceptions', exceptions(1)]);
    assert.equal(r.code, 0);

    // Other content under any name fails.
    fs.writeFileSync(path.join(area, 'other.bin'), Buffer.concat([binary, Buffer.from('  plus more ')]));
    r = run([area, '--exceptions', exceptions(1)]);
    assert.equal(r.code, 1);
    assert.match(r.out, /^other\.bin:\d+: drive-path$/m);
    fs.rmSync(path.join(area, 'other.bin'));

    // A wrong count does not except.
    r = run([area, '--exceptions', exceptions(2)]);
    assert.equal(r.code, 1);

    // Names are never excepted: a zip entry name that matches fails whatever the pins.
    fs.writeFileSync(path.join(area, 'n.zip'), makeZip([{ name: sample, data: binary }]));
    r = run([area, '--exceptions', exceptions(1)]);
    assert.equal(r.code, 1);
    assert.match(r.out, /^item-\d+:0: drive-path$/m);
    assertNoValues(r);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a malformed exceptions file is a usage error', () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'a.md'), 'clean\n');
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, JSON.stringify([{ sha256: 'zz', rule: 'drive-path', count: 1, evidence: 'e', approvedBy: 'a' }]));
    const r = run([path.join(dir, 'a.md'), '--exceptions', bad]);
    assert.equal(r.code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the committed exceptions file is accepted as it stands', () => {
  const r = run([path.join(fixtures, 'clean'), '--exceptions', path.join(root, 'publication-exceptions.json')]);
  assert.equal(r.code, 0, r.all);
});

test('usage errors exit 2 and echo no path', () => {
  assert.equal(run([]).code, 2);
  const missing = path.join(os.tmpdir(), 'no-such-' + 'folder-' + Date.now());
  const r = run([missing]);
  assert.equal(r.code, 2);
  assert.ok(!r.all.includes(missing));
});

test('the clean fixtures pass', () => {
  const r = run([fixtures]);
  assert.equal(r.code, 0, r.all);
});

test('the public tree passes, this scanner and its tests included', () => {
  const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' });
  let files;
  if (git.status === 0 && git.stdout) files = git.stdout.split('\0').filter(Boolean);
  else {
    files = fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
  }
  files = files.filter((f) => !/^(ado|node_modules|dist|\.git|\.astro)\//.test(f));
  assert.ok(files.includes('scripts/check-public.mjs') && files.includes('tests/check-public.test.mjs'));
  const copy = tmp();
  try {
    for (const f of files) {
      if (!fs.existsSync(path.join(root, f))) continue;
      fs.mkdirSync(path.dirname(path.join(copy, f)), { recursive: true });
      fs.copyFileSync(path.join(root, f), path.join(copy, f));
    }
    const r = run([copy, '--exceptions', path.join(root, 'publication-exceptions.json')]);
    assert.equal(r.code, 0, r.out);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
});
