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

test('the static Home cards track only their own inventory downloads', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'tools-site-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  useEnv(t, 'ASTRO_TELEMETRY_DISABLED', '1');
  useEnv(t, 'RELEASES_FIXTURE', fixture);
  useEnv(t, 'PUBLIC_GATE_URL', 'https://gate.example.test');
  useEnv(t, 'INVENTORY_FIXTURE');
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
  const outDir = join(scratch, 'dist');
  const base = JSON.parse(await readFile(resolve('tests/fixtures/inventory.json'), 'utf8')).products;
  const row = (product: string, version: string, released: string) => ({
    product, version, released, blob: `${product}/${version}/${product}-${version}-win-x64.zip`, sha256: 'e'.repeat(64),
  });
  const quartz = [row('quartz', '2.0.0', '2026-11-01'), row('quartz', '2.1.0', '2026-12-06')];

  async function useInventory(name: string, products: object[]) {
    const file = join(scratch, `${name}.json`);
    await writeFile(file, JSON.stringify({ products }));
    process.env.INVENTORY_FIXTURE = file;
  }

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
                products.push({ page: '/quartz/', name: 'Quartz', summary: 'Test product', prefix: 'quartz-v', download: 'quartz' });
              `;
            }
          },
        }] : [],
      },
    });
    for (const file of await readdir(outDir, { recursive: true })) {
      if (file.endsWith('.html')) {
        const html = await readFile(join(outDir, file), 'utf8');
        assert.ok(!html.includes('/releases/latest'), file);
        assert.doesNotMatch(html, /href="[^"]*\.zip"/, file);
      }
    }
    return load(await readFile(join(outDir, 'index.html'), 'utf8'));
  }

  await useInventory('base', [...base, ...quartz]);
  const home = await render(false);
  assert.deepEqual(home('article[data-product]').map((_, el) => home(el).attr('data-product')).get(),
    ['/analyser/', '/skills/', '/ui-framework/']);
  for (const page of ['/skills/', '/ui-framework/']) {
    const card = home(`article[data-product="${page}"]`);
    assert.match(card.text(), /coming/i);
    assert.equal(card.find('[data-download]').length, 0);
  }

  const both = await render(true);
  const expected = [
    ['/analyser/', 'ppanalyser', '1.10.0'],
    ['/quartz/', 'quartz', '2.1.0'],
  ];
  for (const [page, product, version] of expected) {
    const button = both(`article[data-product="${page}"] [data-download]`);
    assert.equal(button.length, 1);
    assert.equal(button.attr('data-product'), product);
    assert.equal(button.attr('data-version'), version);
    assert.equal(button.attr('href'), undefined);
    assert.ok(button.text().includes(version));
  }
  assert.equal(home('article[data-product="/analyser/"]').html(), both('article[data-product="/analyser/"]').html());

  const other = row('other', '99.0.0', '2026-12-07');
  await useInventory('other', [other, ...base, ...quartz]);
  const unrelated = await render(true);
  for (const [page] of expected) {
    const selector = `article[data-product="${page}"]`;
    assert.equal(unrelated(selector).html(), both(selector).html());
  }

  await useInventory('updated', [{ ...other, product: 'quartz' }, ...base, ...quartz]);
  const updated = await render(true);
  assert.equal(updated('article[data-product="/quartz/"] [data-download]').attr('data-version'), '99.0.0');
  assert.equal(updated('article[data-product="/analyser/"]').html(), both('article[data-product="/analyser/"]').html());

  await useInventory('missing', base.filter((r: { product: string }) => r.product === 'ppmcp'));
  const missing = await render(true);
  for (const [page] of expected) {
    const card = missing(`article[data-product="${page}"]`);
    assert.match(card.text(), /coming/i);
    assert.equal(card.find('[data-download]').length, 0);
  }
  assert.equal(network.mock.callCount(), 0);
});
