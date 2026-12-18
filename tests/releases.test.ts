import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { build } from 'astro';
import { load } from 'cheerio';
import { assetUrl, latestFor, loadReleases } from '../src/lib/releases.ts';

const fixture = resolve('tests/fixtures/releases.json');
const rows = JSON.parse(await readFile(fixture, 'utf8'));

function useEnv(t: TestContext, key: string, value?: string) {
  const previous = process.env[key];
  function set(next?: string) {
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  set(value);
  t.after(() => set(previous));
}

test('GitHub requests rendered notes and follows pagination with the optional token', async t => {
  useEnv(t, 'RELEASES_FIXTURE');
  useEnv(t, 'GITHUB_TOKEN', 'test-only');
  const endpoint = 'https://api.github.com/repos/maximis-uk/releases/releases';
  let page = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    page++;
    assert.equal(url, `${endpoint}?per_page=100&page=${page}`);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('accept'), 'application/vnd.github.html+json');
    assert.equal(headers.get('authorization'), `Bearer ${process.env.GITHUB_TOKEN}`);
    if (page === 1) {
      return Response.json(rows.slice(0, 2), {
        headers: { Link: `<${endpoint}?per_page=100&page=2>; rel="next"` },
      });
    }
    return Response.json(rows.slice(2));
  });
  const releases = await loadReleases();
  assert.equal(page, 2);
  assert.deepEqual(releases.map(r => r.tag), [
    'ppanalyser-v1.9.0', 'quartz-v2.1.0', 'ppanalyser-v1.10.0', 'quartz-v2.0.0',
  ]);
  assert.deepEqual(releases[2], {
    tag: 'ppanalyser-v1.10.0',
    name: 'ppanalyser-1.10.0',
    publishedAt: '2026-12-02T12:00:00Z',
    htmlUrl: 'https://example.org/releases/tag/ppanalyser-v1.10.0',
    bodyHtml: '<p>Notes for ppanalyser-1.10.0</p>',
    assets: rows[2].assets,
  });
});

test('an anonymous API failure stops the build', async t => {
  useEnv(t, 'RELEASES_FIXTURE');
  useEnv(t, 'GITHUB_TOKEN');
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).has('authorization'), false);
    return new Response(null, { status: 403 });
  });
  await assert.rejects(loadReleases(), /HTTP 403/);
});

test('latestFor uses semantic version order and assetUrl takes the first zip', async t => {
  useEnv(t, 'RELEASES_FIXTURE', fixture);
  t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
  const release = await latestFor('ppanalyser-v');
  assert.ok(release);
  assert.equal(release.tag, 'ppanalyser-v1.10.0');
  assert.equal(assetUrl(release), 'https://example.org/download/ppanalyser-v1.10.0/ppanalyser-1.10.0.zip');
  assert.equal(await latestFor('unknown-v'), undefined);
});

test('the static Home cards track only their own published downloads', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'tools-site-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  useEnv(t, 'ASTRO_TELEMETRY_DISABLED', '1');
  useEnv(t, 'RELEASES_FIXTURE', fixture);
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
  const outDir = join(scratch, 'dist');

  async function render(withQuartz: boolean) {
    await build({
      outDir,
      logLevel: 'silent',
      vite: {
        plugins: withQuartz ? [{
          name: 'test-product',
          transform(code, id) {
            if (id.endsWith('/src/data/products.ts')) {
              return code + `
                products.push({ page: '/quartz/', name: 'Quartz', summary: 'Test product', prefix: 'quartz-v' });
              `;
            }
          },
        }] : [],
      },
    });
    for (const file of await readdir(outDir, { recursive: true })) {
      if (file.endsWith('.html')) {
        assert.ok(!(await readFile(join(outDir, file), 'utf8')).includes('/releases/latest'), file);
      }
    }
    return load(await readFile(join(outDir, 'index.html'), 'utf8'));
  }

  const home = await render(false);
  assert.deepEqual(home('[data-product]').map((_, el) => home(el).attr('data-product')).get(),
    ['/analyser/', '/skills/', '/ui-framework/']);
  for (const page of ['/skills/', '/ui-framework/']) {
    const card = home(`[data-product="${page}"]`);
    assert.match(card.text(), /coming/i);
    assert.equal(card.find('a.download').length, 0);
  }

  const both = await render(true);
  const expected = [
    ['/analyser/', '1.10.0', 'https://example.org/download/ppanalyser-v1.10.0/ppanalyser-1.10.0.zip'],
    ['/quartz/', '2.1.0', 'https://example.org/download/quartz-v2.1.0/quartz-2.1.0.zip'],
  ];
  for (const [page, version, url] of expected) {
    const link = both(`[data-product="${page}"] a.download`);
    assert.equal(link.length, 1);
    assert.equal(link.attr('href'), url);
    assert.ok(link.text().includes(version));
  }
  assert.equal(home('[data-product="/analyser/"] a.download').attr('href'), expected[0][2]);

  const changed = join(scratch, 'changed.json');
  process.env.RELEASES_FIXTURE = changed;
  const extra = {
    ...rows[0],
    tag_name: 'other-v99.0.0',
    published_at: '2026-12-07T12:00:00Z',
    assets: [{ name: 'other.zip', browser_download_url: 'https://example.org/download/other.zip' }],
  };
  await writeFile(changed, JSON.stringify([extra, ...rows]));
  const other = await render(true);
  for (const [page] of expected) {
    const selector = `[data-product="${page}"]`;
    assert.equal(other(selector).html(), both(selector).html());
  }

  await writeFile(changed, JSON.stringify([{ ...extra, tag_name: 'quartz-v99.0.0' }, ...rows]));
  const updated = await render(true);
  assert.equal(updated('[data-product="/quartz/"] a.download').attr('href'), extra.assets[0].browser_download_url);
  assert.equal(updated('[data-product="/analyser/"]').html(), both('[data-product="/analyser/"]').html());

  await writeFile(changed, JSON.stringify([{ ...rows[2], assets: [rows[2].assets[0]] }]));
  const missing = await render(true);
  for (const [page] of expected) {
    const card = missing(`[data-product="${page}"]`);
    assert.match(card.text(), /coming/i);
    assert.equal(card.find('a.download').length, 0);
  }
  assert.equal(network.mock.callCount(), 0);
});
