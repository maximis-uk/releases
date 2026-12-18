#!/usr/bin/env node
// Public backstop scan for the Pages workflow.
//
//   node scripts/check-public.mjs <file or folder>... [--exceptions publication-exceptions.json]
//
// Mirrors the private scanner's rules, minus the estate-name check, which exists only on the
// private side. Every file given or found is checked as a name and as content:
//   - text (a UTF-16 byte order mark, or no NUL byte and valid UTF-8) line by line;
//   - any other file by its printable runs (ASCII/UTF-8, and UTF-16LE at both alignments);
//   - zips (stored and deflated, nested to depth 8) entry by entry, entry names included.
// Rules: azure-devops-url, visualstudio-url, file-url, drive-path, unc-path, home-path, and the
// archive-unreadable and archive-too-deep problems. The three path rules run over a copy of the
// text in which every http or https URL is masked with spaces.
//
// Output: "<display>:<line>: <rule>" per finding, then a summary line. Names and displays are
// checked whole and in each part split at "!". Each original name in an entry's chain, from the
// top-level file down, is also checked whole, since a name may itself hold a "!". For the display
// only, each is checked with URLs masked and again unmasked. A display that matches a rule in any
// of these checks is replaced by "item-<n>". No stream carries a matched value.
// Exit codes: 0 clean, 1 findings, 2 usage error or a scan that could not complete.
//
// Every literal that would itself be a finding is assembled below, so this file passes its own scan.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const MAX_ARCHIVE_DEPTH = 8;
const MIN_RUN_LENGTH = 4;

function fail(message) {
  process.stderr.write(`check-public: ${message}\n`);
  process.exit(2);
}

// --- Rules ---------------------------------------------------------------------------------------
const BS = String.fromCharCode(92);
const BS2 = BS + BS;

const urlStop = '\\s"\'<>`|()\\[\\]{}';
const urlChar = `[^${urlStop}]`;
// Parentheses stay inside a URL only around URL characters that start no path: a drive, :\, a UNC
// pair of backslashes or a home folder ends the URL at the opening parenthesis instead.
const parenStop = `(?<![A-Za-z0-9_])[A-Za-z]:[/${BS2}]|:${BS2}|${BS.repeat(4)}|/(?:ho` + 'me|Us' + 'ers)/';
const parenChar = `(?:(?!${parenStop})${urlChar})`;
const urlParen = `\\((?:${parenChar}|\\(${parenChar}*\\))*\\)`;
const ipv6Host = '\\[[0-9A-Fa-f:.]+(?:%[A-Za-z0-9._~-]+)?\\]';
const URL_MASK = new RegExp(`https?://(?:${ipv6Host})?(?:${urlChar}|${urlParen})*`, 'gi');

const msHosts = 'www|marketplace|code|app|go|docs|devblogs|download|my|aka|learn|social|developercommunity|azure';
const pathSegment = `[^\\s/${BS2}"'<>|{}()\\[\\]\`]`;
// In a string run pulled from a binary, a .NET custom-attribute or .resources string carries a
// one-byte length prefix. When that byte is a letter or digit it joins the run, so one such
// character at the start of a run also counts as a boundary there.
const runLead = '(?<=^[A-Za-z0-9])';

const RULES = [
  { id: 'azure-devops-url', masked: false, re: new RegExp('dev' + '\\.azure' + '\\.com', 'gi') },
  {
    id: 'visualstudio-url',
    masked: false,
    re: new RegExp(`(?<![A-Za-z0-9.-])(?!(?:${msHosts})\\.)(?:[A-Za-z0-9-]+\\.)+visual` + 'studio\\.com(?![A-Za-z0-9-])', 'gi'),
  },
  { id: 'file-url', masked: false, re: new RegExp('(?<![A-Za-z0-9_+.-])fi' + `le:[/${BS2}]`, 'gi') },
  {
    id: 'drive-path',
    masked: true,
    re: new RegExp(`(?<![A-Za-z0-9_])[A-Za-z]:[/${BS2}]`, 'g'),
    binaryRe: new RegExp(
      '(?<=^|^[A-Za-z0-9]|[\\s"\'=;:,(\\[{<|*>])[A-Za-z]:[/' + BS2 + '](?:[A-Za-z0-9_.$~ ()-]+?(?=[/' + BS2 + ' \\t"\':])|[A-Za-z0-9_.$~ ()-]+$)',
      'gm',
    ),
  },
  {
    id: 'unc-path',
    masked: true,
    re: new RegExp('(?<![A-Za-z0-9_])' + BS.repeat(4) + '[A-Za-z0-9][A-Za-z0-9._-]*' + BS2 + pathSegment, 'g'),
    // The share may start with a letter, digit, underscore, dollar sign or dot.
    binaryRe: new RegExp('(?:(?<![A-Za-z0-9_])|' + runLead + ')' + BS.repeat(4) + '[A-Za-z0-9][A-Za-z0-9._-]+' + BS2 + '[A-Za-z0-9_$.]', 'gm'),
  },
  {
    id: 'home-path',
    masked: true,
    re: new RegExp('(?<![A-Za-z0-9_./:])/(?:ho' + 'me|Us' + 'ers)/' + pathSegment, 'g'),
    binaryRe: new RegExp('(?:(?<![A-Za-z0-9_./:])|' + runLead + ')/(?:ho' + 'me|Us' + 'ers)/' + pathSegment, 'gm'),
  },
];
const RULE_IDS = [...RULES.map((r) => r.id), 'estate-name', 'archive-unreadable', 'archive-too-deep'];

// Rule indexes and character indexes of every match, in rule order.
function findAll(value, binary, unmasked = false) {
  const hits = [];
  let masked = null;
  RULES.forEach((rule, r) => {
    let subject = value;
    if (rule.masked && !unmasked) {
      masked ??= value.replace(URL_MASK, (m) => ' '.repeat(m.length));
      subject = masked;
    }
    const re = binary && rule.binaryRe ? rule.binaryRe : rule.re;
    for (const m of subject.matchAll(re)) hits.push({ rule: rule.id, index: m.index });
  });
  return hits;
}

const isClean = (value) => findAll(value, false).length === 0;

// Whether a name may be printed: clean with the URL mask and without it, so a path inside a
// URL-like archive name still hides the display. Hiding too much only costs a readable label.
// The display check also hides any name holding two backslashes or a home or Users folder, however
// the rest is spelt, since only a label is lost.
const DISPLAY_RES = [new RegExp(BS.repeat(4)), new RegExp('/(?:ho' + 'me|Us' + 'ers)/', 'i')];
const isPrintable = (value) =>
  isClean(value) && findAll(value, false, true).length === 0 && !DISPLAY_RES.some((re) => re.test(value));

// A name, then each part of it between exclamation marks (the archive separator), each on its own,
// so a URL in one archive name cannot mask a path in the next.
const nameParts = (value) => [value, ...value.split('!').filter(Boolean)];

// --- Arguments -----------------------------------------------------------------------------------
const paths = [];
let exceptionsPath = null;
{
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--exceptions') {
      if (i + 1 >= args.length) fail('--exceptions needs a file.');
      exceptionsPath = args[++i];
    } else if (a.startsWith('--exceptions=')) {
      exceptionsPath = a.slice('--exceptions='.length);
    } else if (a.startsWith('--')) {
      fail('unknown option.');
    } else {
      paths.push(a);
    }
  }
}
if (paths.length === 0) fail('give at least one file or folder.');
paths.forEach((p, i) => {
  if (!p || !fs.existsSync(p)) fail(`path item ${i + 1} does not exist.`);
});

// --- Exceptions ----------------------------------------------------------------------------------
const exceptions = [];
if (exceptionsPath !== null) {
  let parsed;
  try {
    if (!fs.statSync(exceptionsPath).isFile()) throw new Error('not a file');
  } catch {
    fail('the exceptions file does not exist.');
  }
  try {
    parsed = JSON.parse(fs.readFileSync(exceptionsPath, 'utf8'));
  } catch {
    fail('the exceptions file is not valid JSON.');
  }
  if (!Array.isArray(parsed)) fail('the exceptions file must hold a JSON array.');
  parsed.forEach((e, i) => {
    const n = i + 1;
    if (e === null || typeof e !== 'object' || Array.isArray(e)) fail(`exception ${n} is not an object.`);
    for (const key of ['sha256', 'rule', 'count', 'evidence', 'approvedBy']) {
      if (!(key in e)) fail(`exception ${n} has no '${key}'.`);
    }
    if (typeof e.sha256 !== 'string' || !/^[0-9A-Fa-f]{64}$/.test(e.sha256)) fail(`exception ${n} has a sha256 that is not 64 hex digits.`);
    if (!RULE_IDS.includes(e.rule)) fail(`exception ${n} names an unknown rule.`);
    if (!Number.isInteger(e.count) || e.count < 1) fail(`exception ${n} needs a whole count of at least 1.`);
    if (typeof e.evidence !== 'string' || !e.evidence.trim() || typeof e.approvedBy !== 'string' || !e.approvedBy.trim()) {
      fail(`exception ${n} needs evidence and approvedBy.`);
    }
    exceptions.push({ sha256: e.sha256.toLowerCase(), rule: e.rule, count: e.count });
  });
}

// --- Reading items -------------------------------------------------------------------------------
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

const isZip = (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6));

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function textOf(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString('utf16le', 2);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(2));
    if (swapped.length % 2) return swapped.subarray(0, swapped.length - 1).swap16().toString('utf16le');
    return swapped.swap16().toString('utf16le');
  }
  if (bytes.includes(0)) return null;
  const offset = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  try {
    return strictUtf8.decode(bytes.subarray(offset));
  } catch {
    return null;
  }
}

const printable = (c) => c === 9 || (c >= 0x20 && c <= 0x7e);
const cont = (b, i) => i < b.length && b[i] >= 0x80 && b[i] <= 0xbf;
function utf8Unit(b, i) {
  const c = b[i];
  if (printable(c)) return 1;
  if (c >= 0xc2 && c <= 0xdf && cont(b, i + 1)) return 2;
  if (c >= 0xe0 && c <= 0xef && cont(b, i + 1) && cont(b, i + 2)) return 3;
  if (c >= 0xf0 && c <= 0xf4 && cont(b, i + 1) && cont(b, i + 2) && cont(b, i + 3)) return 4;
  return 0;
}
function utf16Unit(b, i) {
  if (i + 1 >= b.length || b[i + 1] !== 0) return false;
  const c = b[i];
  return printable(c) || c >= 0xa0;
}

// Printable runs of at least minLength characters, as ASCII/UTF-8 and as UTF-16LE at both
// alignments, joined with LF; offsets holds each run's byte offset.
function extractRuns(b, minLength) {
  const runs = [];
  const offsets = [];
  let i = 0;
  while (i < b.length) {
    const start = i;
    let units = 0;
    let w;
    while (i < b.length && (w = utf8Unit(b, i)) > 0) {
      i += w;
      units++;
    }
    if (units >= minLength) {
      runs.push(b.toString('utf8', start, i));
      offsets.push(start);
    }
    if (units === 0) i++;
  }
  for (let align = 0; align < 2; align++) {
    i = align;
    while (i + 1 < b.length) {
      const start = i;
      let units = 0;
      while (utf16Unit(b, i)) {
        i += 2;
        units++;
      }
      if (units >= minLength) {
        runs.push(b.toString('utf16le', start, i));
        offsets.push(start);
      }
      if (units === 0) i += 2;
    }
  }
  return { joined: runs.join('\n'), offsets };
}

function lineStarts(s) {
  const starts = [0];
  for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}
function unitIndex(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// --- Zip reading (node:zlib only) ------------------------------------------------------------------
function readZip(b) {
  const need = (ok) => {
    if (!ok) throw new Error('bad zip');
  };
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  need(eocd >= 0);
  let count = b.readUInt16LE(eocd + 10);
  let cdOffset = b.readUInt32LE(eocd + 16);
  const commentLength = b.readUInt16LE(eocd + 20);
  need(eocd + 22 + commentLength <= b.length);
  const comments = [];
  if (commentLength > 0) comments.push(b.toString('utf8', eocd + 22, eocd + 22 + commentLength));
  if (count === 0xffff || cdOffset === 0xffffffff) {
    need(eocd >= 20 && b.readUInt32LE(eocd - 20) === 0x07064b50);
    const z64 = Number(b.readBigUInt64LE(eocd - 20 + 8));
    need(z64 + 56 <= b.length && b.readUInt32LE(z64) === 0x06064b50);
    count = Number(b.readBigUInt64LE(z64 + 32));
    cdOffset = Number(b.readBigUInt64LE(z64 + 48));
  }
  const entries = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    need(p + 46 <= b.length && b.readUInt32LE(p) === 0x02014b50);
    const flags = b.readUInt16LE(p + 8);
    const method = b.readUInt16LE(p + 10);
    let compSize = b.readUInt32LE(p + 20);
    let size = b.readUInt32LE(p + 24);
    const nameLen = b.readUInt16LE(p + 28);
    const extraLen = b.readUInt16LE(p + 30);
    const entryCommentLen = b.readUInt16LE(p + 32);
    let localOffset = b.readUInt32LE(p + 42);
    need(p + 46 + nameLen + extraLen + entryCommentLen <= b.length);
    const name = b.toString('utf8', p + 46, p + 46 + nameLen);
    if (entryCommentLen > 0) comments.push(b.toString('utf8', p + 46 + nameLen + extraLen, p + 46 + nameLen + extraLen + entryCommentLen));
    if (size === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
      let q = p + 46 + nameLen;
      const end = q + extraLen;
      while (q + 4 <= end) {
        const id = b.readUInt16LE(q);
        const len = b.readUInt16LE(q + 2);
        if (id === 1) {
          let r = q + 4;
          if (size === 0xffffffff) {
            size = Number(b.readBigUInt64LE(r));
            r += 8;
          }
          if (compSize === 0xffffffff) {
            compSize = Number(b.readBigUInt64LE(r));
            r += 8;
          }
          if (localOffset === 0xffffffff) localOffset = Number(b.readBigUInt64LE(r));
          break;
        }
        q += 4 + len;
      }
    }
    p += 46 + nameLen + extraLen + entryCommentLen;
    if (name.endsWith('/')) {
      entries.push({ name, data: null });
      continue;
    }
    need((flags & 1) === 0);
    need(localOffset + 30 <= b.length && b.readUInt32LE(localOffset) === 0x04034b50);
    const dataStart = localOffset + 30 + b.readUInt16LE(localOffset + 26) + b.readUInt16LE(localOffset + 28);
    need(dataStart + compSize <= b.length);
    const raw = b.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: 2 ** 31 - 1 });
    else throw new Error('unsupported method');
    need(data.length === size);
    entries.push({ name, data });
  }
  return { comments, entries };
}

// --- Items -----------------------------------------------------------------------------------------
const items = [];

function newItem(display, name, bytes, parents = []) {
  return {
    display,
    name,
    chain: [...parents, name],
    bytes,
    sha256: bytes ? hash(bytes) : null,
    isArchive: false,
    problem: null,
    archiveText: null,
    shown: display,
  };
}

function addContentItem(display, name, bytes, depth, parents = []) {
  const item = newItem(display, name, bytes, parents);
  items.push(item);
  if (!isZip(bytes)) return;
  item.isArchive = true;
  if (depth >= MAX_ARCHIVE_DEPTH) {
    item.problem = 'archive-too-deep';
    return;
  }
  let zip;
  try {
    zip = readZip(bytes);
  } catch {
    item.problem = 'archive-unreadable';
    return;
  }
  item.archiveText = zip.comments.join('\n');
  for (const entry of zip.entries) {
    const childDisplay = `${display}!${entry.name}`;
    if (entry.data === null) items.push(newItem(childDisplay, entry.name, null, item.chain));
    else addContentItem(childDisplay, entry.name, entry.data, depth + 1, item.chain);
  }
}

try {
  for (const root of paths) {
    const resolved = path.resolve(root);
    if (fs.statSync(resolved).isFile()) {
      const name = path.basename(resolved);
      addContentItem(name, name, fs.readFileSync(resolved), 0);
      continue;
    }
    for (const dirent of fs.readdirSync(resolved, { recursive: true, withFileTypes: true })) {
      const full = path.join(dirent.parentPath, dirent.name);
      if (!(dirent.isFile() || (dirent.isSymbolicLink() && fs.statSync(full).isFile()))) continue;
      const relative = path.relative(resolved, full).split(path.sep).join('/');
      addContentItem(relative, relative, fs.readFileSync(full), 0);
    }
  }
} catch (error) {
  fail(`could not read the input (${error?.constructor?.name ?? 'Error'}).`);
}

items.sort((a, b) => (a.display < b.display ? -1 : a.display > b.display ? 1 : 0));

// --- Scan ------------------------------------------------------------------------------------------
function contentFindings(item) {
  let text = null;
  if (item.isArchive) text = item.archiveText;
  else if (item.bytes !== null) text = textOf(item.bytes);

  if (text !== null) {
    if (text.length === 0) return [];
    const joined = text.replace(/\r\n|\r/g, '\n');
    const starts = lineStarts(joined);
    return findAll(joined, false).map((m) => ({ rule: m.rule, line: unitIndex(starts, m.index) + 1 }));
  }
  if (item.bytes === null) return [];
  const { joined, offsets } = extractRuns(item.bytes, MIN_RUN_LENGTH);
  if (joined.length === 0) return [];
  const starts = lineStarts(joined);
  return findAll(joined, true).map((m) => ({ rule: m.rule, line: offsets[unitIndex(starts, m.index)] }));
}

let findingCount = 0;
let exceptedCount = 0;
const out = [];
try {
  items.forEach((item, i) => {
    // Each original name in the chain is checked whole as well, because a name can itself hold a "!".
    if (![...nameParts(item.display), ...item.chain].every(isPrintable)) item.shown = `item-${i + 1}`;
  });
  for (const item of items) {
    const unique = [...new Set(nameParts(item.name).flatMap((part) => findAll(part, false).map((m) => m.rule)))];
    for (const rule of unique) {
      out.push(`${item.shown}:0: ${rule}`);
      findingCount++;
    }
    if (item.problem) {
      out.push(`${item.shown}:0: ${item.problem}`);
      findingCount++;
    }
    const groups = new Map();
    for (const f of contentFindings(item)) {
      if (!groups.has(f.rule)) groups.set(f.rule, []);
      groups.get(f.rule).push(f);
    }
    for (const [rule, list] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const excepted = item.sha256 !== null && exceptions.some((e) => e.sha256 === item.sha256 && e.rule === rule && e.count === list.length);
      for (const f of [...list].sort((a, b) => a.line - b.line)) {
        if (excepted) {
          out.push(`${item.shown}:${f.line}: ${rule} excepted`);
          exceptedCount++;
        } else {
          out.push(`${item.shown}:${f.line}: ${rule}`);
          findingCount++;
        }
      }
    }
  }
} catch (error) {
  fail(`the scan stopped (${error?.constructor?.name ?? 'Error'}).`);
}

out.push(`Publication scan: ${items.length} items, ${findingCount} findings, ${exceptedCount} excepted.`);
process.stdout.write(out.join('\n') + '\n');
process.exit(findingCount > 0 ? 1 : 0);
