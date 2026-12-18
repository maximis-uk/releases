import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { build } from 'astro';
import { load } from 'cheerio';

const fixture = resolve('tests/fixtures/releases-page.json');

test('Releases lists the MCP release; Home has no MCP card or asset link', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'tools-site-rel-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const previous = { ...process.env };
  process.env.ASTRO_TELEMETRY_DISABLED = '1';
  process.env.RELEASES_FIXTURE = fixture;
  t.after(() => { process.env = previous; });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
  const outDir = join(scratch, 'dist');
  await build({ outDir, logLevel: 'silent' });

  for (const file of await readdir(outDir, { recursive: true })) {
    if (file.endsWith('.html')) {
      assert.ok(!(await readFile(join(outDir, file), 'utf8')).includes('/releases/latest'), file);
    }
  }

  const page = load(await readFile(join(outDir, 'releases', 'index.html'), 'utf8'));
  const tags = page('[data-release]').map((_, el) => page(el).attr('data-release')).get();
  assert.deepEqual(tags, ['ppmcp-v0.3.4', 'ppanalyser-v1.2.0', 'ppmcp-v0.3.2']);

  const mcp = page('[data-release="ppmcp-v0.3.4"]');
  assert.equal(mcp.find('[data-version]').attr('data-version'), '0.3.4');
  assert.equal(mcp.find('[data-version]').text(), '0.3.4');
  assert.equal(mcp.find('time').attr('datetime'), '2026-12-10T12:00:00Z');
  assert.ok(mcp.find('.notes').text().includes('Notes for the MCP release'));
  assert.equal(mcp.find('.notes li').text(), 'First listed change');
  assert.equal(mcp.find('a.release-link').attr('href'), 'https://example.org/releases/tag/ppmcp-v0.3.4');
  assert.ok(!page.html().includes('Hidden draft'));

  const home = load(await readFile(join(outDir, 'index.html'), 'utf8'));
  assert.equal(home('[data-product]').filter((_, el) => /mcp/i.test(home(el).text() + (home(el).attr('data-product') ?? ''))).length, 0);
  assert.equal(home('a[href*="ppmcp"]').length, 0);
  assert.equal(home('a[href="/releases/"]').length, 1);
  assert.equal(network.mock.callCount(), 0);
});
