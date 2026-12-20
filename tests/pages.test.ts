import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { build } from 'astro';
import { load, type CheerioAPI } from 'cheerio';

const fixture = resolve('tests/fixtures/releases-page.json');
const inventory = resolve('tests/fixtures/inventory.json');

test('pages state the required facts, every page has the footer, and none has a form, sign-in or analytics', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'tools-site-pages-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const previous = { ...process.env };
  process.env.ASTRO_TELEMETRY_DISABLED = '1';
  process.env.RELEASES_FIXTURE = fixture;
  process.env.INVENTORY_FIXTURE = inventory;
  process.env.PUBLIC_GATE_URL = 'https://gate.example.test';
  t.after(() => { process.env = previous; });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
  const outDir = join(scratch, 'dist');
  await build({ outDir, logLevel: 'silent' });

  const pages = new Map<string, CheerioAPI>();
  for (const file of await readdir(outDir, { recursive: true })) {
    if (file.endsWith('.html')) pages.set(file.replaceAll('\\', '/'), load(await readFile(join(outDir, file), 'utf8')));
  }
  const page = (file: string) => {
    const $ = pages.get(file);
    assert.ok($, `${file} was not built`);
    return $;
  };
  const text = ($: CheerioAPI, selector = 'main') => $(selector).text().replace(/\s+/g, ' ');

  for (const file of ['index.html', 'analyser/index.html', 'skills/index.html', 'ui-framework/index.html', 'releases/index.html']) {
    page(file);
  }

  for (const [file, $] of pages) {
    const footer = $('footer');
    assert.equal(footer.length, 1, `${file}: footer`);
    assert.match(text($, 'footer'), /MIT licence/, `${file}: licence`);
    assert.equal(footer.find('a[href="mailto:security@maximis.uk"]').length, 1, `${file}: security contact`);
    assert.match(text($, 'footer'), /security/i, `${file}: security wording`);

    assert.equal($('form').length, 0, `${file}: form`);
    const signIn = $('a').filter((_, el) => /sign[ -]?in|log[ -]?in|sign[ -]?up|register/i.test(`${$(el).text()} ${$(el).attr('href') ?? ''}`));
    assert.equal(signIn.length, 0, `${file}: sign-in link`);
    const analytics = /analytics|gtag|googletagmanager|plausible|matomo|clarity\.ms|segment\.com|hotjar/i;
    $('script').each((_, el) => {
      assert.ok(!analytics.test(`${$(el).attr('src') ?? ''} ${$(el).html() ?? ''}`), `${file}: analytics script`);
    });
    if (file !== 'releases/index.html') {
      assert.equal($('a[href*="ppmcp"]').length, 0, `${file}: MCP download link`);
    }
  }

  const home = page('index.html');
  const intro = text(home, 'main .intro');
  assert.match(intro, /Dataverse and Dynamics 365/);
  assert.match(intro, /analyser builds a catalogue/);
  assert.match(intro, /skills let a coding assistant .* answer questions from that catalogue/);
  assert.match(intro, /UI Framework controls model-driven forms/);
  assert.deepEqual(home('article[data-product]').map((_, el) => home(el).attr('data-product')).get(),
    ['/analyser/', '/skills/', '/ui-framework/']);
  assert.equal(home('article[data-product]').filter((_, el) => /mcp/i.test(home(el).text() + home(el).attr('data-product'))).length, 0);
  for (const href of ['/analyser/', '/skills/', '/ui-framework/']) {
    assert.equal(home(`[data-product="${href}"] h2 a[href="${href}"]`).length, 1, `Home links to ${href}`);
  }

  const analyser = page('analyser/index.html');
  assert.match(text(analyser, '#cli'), /ppanalyser/);
  assert.match(text(analyser, '#cli'), /catalogue/);
  assert.match(text(analyser, '#cli'), /unpacked solution exports/);
  assert.match(text(analyser, '#hosted'), /hosted service/);
  assert.match(text(analyser, '#hosted'), /publishes snapshots/);
  assert.match(text(analyser, '#get-it'), /Download: coming/);
  assert.match(text(analyser, '#get-it'), /Self-hosting the service: coming/);
  const hello = analyser('#get-it a[href="mailto:hello@maximis.uk"]');
  assert.equal(hello.length, 1);
  assert.match(analyser('#get-it p').filter((_, el) => analyser(el).find(hello).length > 0).text(), /deployment run by Maximis/);
  assert.equal(analyser('main a.download').length, 0);

  const skills = page('skills/index.html');
  assert.equal(skills('main h2').map((_, el) => skills(el).text()).get().join(','), 'Install from the marketplace,powerplatform,ppanalyser');
  // The install commands are the ones skill-manager's publisher prints, one block per agent.
  const blocks = skills('#install pre code').map((_, el) => skills(el).text()).get();
  assert.deepEqual(blocks, [
    'claude plugin marketplace add maximis-uk/skills\nclaude plugin install maximis-hello@maximis-uk-skills',
    'copilot plugin marketplace add maximis-uk/skills\ncopilot plugin install maximis-hello@maximis-uk-skills',
    'codex plugin marketplace add maximis-uk/skills\ncodex plugin add maximis-hello@maximis-uk-skills',
    'gh skill install maximis-uk/skills maximis-hello --agent opencode',
  ]);
  assert.equal(skills('#install h3').map((_, el) => skills(el).text()).get().join(','), 'Claude Code,GitHub Copilot CLI,Codex,OpenCode');
  const pp = text(skills, '#powerplatform');
  assert.match(pp, /layer over Microsoft's Power Platform skills/);
  assert.equal(skills('#powerplatform a[href="https://github.com/microsoft/power-platform-skills"]').length, 1);
  assert.match(pp, /adds the Power Platform MCP/);
  assert.match(pp, /way of working/);
  const steps = skills('#powerplatform ol li').map((_, el) => skills(el).text()).get();
  assert.deepEqual(steps, ["Install Microsoft's Power Platform marketplace first.", 'Install the powerplatform skill.']);
  assert.match(pp, /MCP is installed only through the powerplatform skill, which downloads and runs it/);
  assert.match(pp, /no separate download/);
  assert.match(text(skills, '#ppanalyser'), /Power Platform Analyser/);
  assert.equal(skills('main a').filter((_, el) => /\.zip|releases\/download|\/releases\/tag\//.test(skills(el).attr('href') ?? '')).length, 0);

  const ui = page('ui-framework/index.html');
  assert.match(text(ui, '#what'), /model-driven forms|rule is a set of conditions/);
  assert.match(text(ui, '#what'), /show or hide a field, section, tab or grid/);
  assert.match(text(ui, '#import'), /Import the managed solution into the development environment/);
  const publishing = text(ui, '#publishing');
  assert.match(publishing, /UI Rule Package/);
  assert.match(publishing, /Select Publish on the package/);
  assert.match(publishing, /ascending priority order/);
  assert.match(publishing, /unmanaged Main and Quick Create form/);
  assert.match(publishing, /Export the solution and deploy it/);

  assert.equal(network.mock.callCount(), 0);
});
