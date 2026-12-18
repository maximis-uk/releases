import { constants, createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const repository = 'https://api.github.com/repos/maximis-uk/releases';
const fixture = process.env.RELEASES_FIXTURE;

async function list(endpoint) {
  const headers = new Headers({ Accept: 'application/vnd.github+json' });
  if (process.env.GITHUB_TOKEN) {
    headers.set('Authorization', `Bearer ${process.env.GITHUB_TOKEN}`);
  }
  const url = new URL(`${repository}/${endpoint}`);
  url.searchParams.set('per_page', '100');
  const rows = [];
  for (let page = 1; ; page++) {
    url.searchParams.set('page', String(page));
    const response = await fetch(url, { headers });
    if (!response.ok) throw new Error(`GitHub API page ${page} returned HTTP ${response.status}`);
    const items = await response.json();
    if (!Array.isArray(items)) throw new Error('GitHub API returned an invalid list');
    rows.push(...items);
    if (!response.headers.get('link')?.includes('rel="next"')) return rows;
  }
}

async function download(asset, folder) {
  // Keep the name visible to the scanner and prevent writes outside the collection folder.
  if (/[\\/\x00-\x1f]/.test(asset.name)) throw new Error('Invalid asset name');
  const destination = path.join(folder, asset.name);
  const url = new URL(asset.browser_download_url);
  if (fixture && url.protocol === 'file' + ':') {
    await copyFile(url, destination, constants.COPYFILE_EXCL);
  } else {
    if (url.protocol !== 'https:') throw new Error('Invalid asset URL protocol');
    const response = await fetch(url);
    if (!response.ok || !response.body) throw new Error(`Asset download returned HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { flags: 'wx' }));
  }
  if (asset.size != null && (await stat(destination)).size !== asset.size) {
    throw new Error('Asset download size differs from the release metadata');
  }
}

async function collect(out) {
  const releases = fixture ? JSON.parse(await readFile(fixture, 'utf8')) : await list('releases');
  if (!Array.isArray(releases)) throw new Error('Invalid release list');

  const notes = path.join(out, 'notes');
  const assets = path.join(out, 'assets');
  await mkdir(out, { recursive: true });
  await mkdir(notes);
  await mkdir(assets);

  let releaseCount = 0;
  let assetCount = 0;
  for (const release of releases) {
    if (release.draft || !release.published_at) continue;

    // Release tags can contain slashes. Numbered folders also keep repeat asset names distinct.
    const name = `release-${++releaseCount}`;
    const body = release.body ?? release.body_html ?? '';
    await writeFile(path.join(notes, `${name}.md`), body, { flag: 'wx' });
    const folder = path.join(assets, name);
    await mkdir(folder);
    const releaseAssets = fixture ? release.assets : await list(`releases/${release.id}/assets`);
    if (!Array.isArray(releaseAssets)) throw new Error('Invalid release asset list');
    for (const asset of releaseAssets) {
      if (typeof asset.name !== 'string') throw new Error('Invalid asset name');
      if (!/\.zip$/i.test(asset.name)) continue;
      await download(asset, folder);
      assetCount++;
    }
  }
  console.log(`Collected ${releaseCount} releases and ${assetCount} zip assets.`);
}

const [option, out, ...extra] = process.argv.slice(2);
if (option !== '--out' || !out || extra.length) {
  console.error('Usage: node scripts/collect-release-assets.mjs --out <dir>');
  process.exitCode = 2;
} else {
  try {
    await collect(out);
  } catch {
    // Errors may contain unscanned content, URLs or filenames.
    console.error('Release collection failed.');
    process.exitCode = 1;
  }
}
