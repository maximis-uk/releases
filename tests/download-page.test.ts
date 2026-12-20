import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { build } from 'astro';
import { load, type CheerioAPI } from 'cheerio';
import {
  createCodeBox, createDownloadPage, startDownloadPage, requestLink, messages,
  type CodeBoxView, type DownloadPageView, type Gate, type Listed,
} from '../src/scripts/download.ts';

const gateUrl = 'https://gate.example.test';
const releasesFixture = resolve('tests/fixtures/releases-page.json');

test('the built site has a code box on every page, a /download page and inventory-driven cards', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'tools-site-download-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const previous = { ...process.env };
  process.env.ASTRO_TELEMETRY_DISABLED = '1';
  process.env.RELEASES_FIXTURE = releasesFixture;
  process.env.INVENTORY_FIXTURE = resolve('tests/fixtures/inventory.json');
  process.env.PUBLIC_GATE_URL = gateUrl;
  t.after(() => { process.env = previous; });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
  const outDir = join(scratch, 'dist');
  await build({ outDir, logLevel: 'silent' });

  const html = new Map<string, string>();
  for (const file of await readdir(outDir, { recursive: true })) {
    if (file.endsWith('.html')) html.set(file.replaceAll('\\', '/'), await readFile(join(outDir, file), 'utf8'));
  }
  const page = (file: string): CheerioAPI => {
    const source = html.get(file);
    assert.ok(source, `${file} was not built`);
    return load(source);
  };

  const assetUrls: string[] = JSON.parse(await readFile(releasesFixture, 'utf8'))
    .flatMap((release: { assets?: { browser_download_url: string }[] }) => release.assets ?? [])
    .map((asset: { browser_download_url: string }) => asset.browser_download_url);
  assert.ok(assetUrls.length > 0, 'the releases fixture carries asset URLs to look for');

  for (const [file, source] of html) {
    const $ = load(source);
    assert.equal($('form').length, 0, `${file}: form`);
    const box = $('dialog[data-code-box]');
    assert.equal(box.length, 1, `${file}: one code box`);
    assert.match(box.text(), /by invitation/, `${file}: code box wording`);
    assert.equal(box.find('a').length, 0, `${file}: link in code box`);
    assert.doesNotMatch(box.text(), /request/i, `${file}: request route in code box`);
    assert.equal(box.attr('data-gate'), gateUrl, `${file}: gate URL`);
    for (const url of assetUrls) assert.ok(!source.includes(url), `${file}: ${url}`);
    assert.equal($('a[href*=".zip"]').length, 0, `${file}: zip link`);
  }

  const download = page('download/index.html');
  assert.ok(html.get('download/index.html')!.includes(gateUrl));
  assert.equal(download('[data-download-page]').length, 1);
  assert.equal(download('[data-download-page] [data-download]:not([data-product])').length, 1, 'Enter your code opens the box without a product');

  const home = page('index.html');
  const analyser = home('article[data-product="/analyser/"] [data-download]');
  assert.equal(analyser.length, 1);
  assert.equal(analyser.attr('data-product'), 'ppanalyser');
  assert.equal(analyser.attr('data-version'), '1.10.0');
  assert.equal(analyser.attr('href'), undefined);
  assert.equal(analyser.text().replace(/\s+/g, ' ').trim(), 'Download 1.10.0');
  for (const product of ['/skills/', '/ui-framework/']) {
    const card = home(`article[data-product="${product}"]`);
    assert.match(card.text(), /coming/);
    assert.equal(card.find('[data-download]').length, 0);
  }
  assert.equal(network.mock.callCount(), 0);
});

interface Call { url: string; body: unknown }

function fakeGate(responses: Response[]) {
  const calls: Call[] = [];
  const navigations: string[] = [];
  const env: Gate = {
    gate: gateUrl,
    fetch: async (url, init) => {
      assert.equal(init?.method, 'POST');
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      const next = responses.shift();
      assert.ok(next, 'unexpected request');
      return next;
    },
    navigate: url => { navigations.push(url); },
  };
  return { env, calls, navigations };
}

function fakePage() {
  const state = { message: '', products: [] as Listed[], code: '', noCode: false, items: new Map<number, string>() };
  const view: DownloadPageView = {
    showNoCode() { state.noCode = true; },
    showCode(code) { state.code = code; },
    showMessage(text) { state.message = text; },
    showProducts(products) { state.products = products; },
    busy() {},
    showItemMessage(index, text) { state.items.set(index, text); },
  };
  return { state, view };
}

function fakeBox() {
  const state = { opened: 0, closed: 0, message: '', targets: [] as unknown[] };
  const view: CodeBoxView = {
    open() { state.opened++; },
    close() { state.closed++; },
    busy() {},
    showMessage(text) { state.message = text; },
  };
  return { state, view };
}

const listed = [
  { product: 'ppmcp', version: '0.3.4', released: '2026-12-10' },
  { product: 'ppanalyser', version: '1.10.0', released: '2026-12-05' },
];

test('a personal link lists the invitation and downloads on the first click, with no code box', async () => {
  const link = { product: 'ppmcp', version: '0.3.4', url: 'https://blob.example.test/ppmcp.zip?sig=x', expiresUtc: '2026-12-19T12:15:00Z', sha256: 'a'.repeat(64) };
  const { env, calls, navigations } = fakeGate([Response.json({ products: listed }), Response.json(link)]);
  const { state, view } = fakePage();
  const box = fakeBox();
  const codeBox = createCodeBox(env, box.view);
  const pageControl = await startDownloadPage(env, '#abc1234', view, { open: target => { box.state.targets.push(target); codeBox.open(target); } });

  assert.deepEqual(calls, [{ url: `${gateUrl}/api/invitation`, body: { code: 'abc1234' } }]);
  assert.equal(state.code, 'abc1234');
  assert.deepEqual(state.products, listed);

  await pageControl.download(0);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { url: `${gateUrl}/api/link`, body: { code: 'abc1234', product: 'ppmcp', version: '0.3.4' } });
  assert.deepEqual(navigations, [link.url]);
  assert.equal(box.state.opened, 0);
});

test('a refused invitation shows its message as text and does not navigate', async () => {
  const { env, calls, navigations } = fakeGate([Response.json({ message: 'This invitation has been withdrawn.' }, { status: 403 })]);
  const { state, view } = fakePage();
  const box = fakeBox();
  await startDownloadPage(env, '#ABC1234', view, createCodeBox(env, box.view));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { code: 'abc1234' });
  assert.equal(state.message, 'This invitation has been withdrawn.');
  assert.deepEqual(state.products, []);
  assert.deepEqual(navigations, []);
  assert.equal(box.state.opened, 0);
});

test('an earlier invitation response cannot replace a later refusal or supply a download code', async () => {
  const { env, calls, navigations } = fakeGate([]);
  const first = Promise.withResolvers<Response>();
  env.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body });
    if (body.code === 'abc1234') return first.promise;
    return Response.json({ message: 'This invitation has been withdrawn.' }, { status: 403 });
  };
  const { state, view } = fakePage();
  const box = fakeBox();
  let hash = '#abc1234';
  const page = createDownloadPage(env, view, createCodeBox(env, box.view), () => hash);
  const old = page.start();
  hash = '#def5678';
  await page.start();
  first.resolve(Response.json({ products: listed }));
  await old;
  assert.equal(state.code, 'def5678');
  assert.equal(state.message, 'This invitation has been withdrawn.');
  assert.deepEqual(state.products, []);
  await page.download(0);
  assert.deepEqual(calls.map(call => call.body), [{ code: 'abc1234' }, { code: 'def5678' }]);
  assert.deepEqual(navigations, []);
});

test('a hash change invalidates an existing download before the new invitation check starts', async () => {
  const { env, calls, navigations } = fakeGate([Response.json({ products: listed })]);
  const { view } = fakePage();
  let hash = '#abc1234';
  const page = createDownloadPage(env, view, createCodeBox(env, fakeBox().view), () => hash);
  await page.start();
  hash = '#def5678';
  await page.download(0);
  assert.equal(calls.length, 1);
  assert.deepEqual(navigations, []);
});

test('a refused link shows its message beside the product and does not navigate', async () => {
  const { env, navigations } = fakeGate([
    Response.json({ products: listed }),
    Response.json({ message: 'Your invitation does not include that product.' }, { status: 403 }),
  ]);
  const { state, view } = fakePage();
  const box = fakeBox();
  const pageControl = await startDownloadPage(env, '#abc1234', view, createCodeBox(env, box.view));
  await pageControl.download(1);
  assert.equal(state.items.get(1), 'Your invitation does not include that product.');
  assert.deepEqual(navigations, []);
  assert.equal(box.state.opened, 0);
});

test('/download without a code opens the code box, and a code typed there moves into the hash', async () => {
  const { env, calls, navigations } = fakeGate([]);
  const { state, view } = fakePage();
  const box = fakeBox();
  const codeBox = createCodeBox(env, box.view);
  await startDownloadPage(env, '', view, codeBox);
  assert.equal(state.noCode, true);
  assert.equal(box.state.opened, 1);
  await codeBox.submit(' ABC1234 ');
  assert.deepEqual(calls, []);
  assert.deepEqual(navigations, ['/download/#abc1234']);
});

test('a download button elsewhere opens the code box, which sends the typed code with its product and version', async () => {
  const url = 'https://blob.example.test/ppanalyser.zip?sig=y';
  const { env, calls, navigations } = fakeGate([
    Response.json({ message: 'That code is not recognised.' }, { status: 403 }),
    Response.json({ product: 'ppanalyser', version: '1.10.0', url, expiresUtc: '2026-12-19T12:15:00Z', sha256: 'c'.repeat(64) }),
  ]);
  const box = fakeBox();
  const codeBox = createCodeBox(env, box.view);
  codeBox.open({ product: 'ppanalyser', version: '1.10.0' });
  assert.equal(box.state.opened, 1);

  await codeBox.submit('');
  assert.equal(box.state.message, messages.empty);
  await codeBox.submit('not-a-code');
  assert.equal(box.state.message, messages.format);
  assert.deepEqual(calls, []);

  await codeBox.submit('fff0000');
  assert.deepEqual(calls[0], { url: `${gateUrl}/api/link`, body: { code: 'fff0000', product: 'ppanalyser', version: '1.10.0' } });
  assert.equal(box.state.message, 'That code is not recognised.');
  assert.deepEqual(navigations, []);
  assert.equal(box.state.closed, 0);

  await codeBox.submit('ABC1234');
  assert.deepEqual(calls[1].body, { code: 'abc1234', product: 'ppanalyser', version: '1.10.0' });
  assert.deepEqual(navigations, [url]);
  assert.equal(box.state.closed, 1);
});

test('a button without a version asks for the latest, and an unreachable gate is reported', async () => {
  const { env, calls } = fakeGate([]);
  env.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    throw new TypeError('Failed to fetch');
  };
  const box = fakeBox();
  const codeBox = createCodeBox(env, box.view);
  codeBox.open({ product: 'ppmcp' });
  await codeBox.submit('abc1234');
  assert.deepEqual(calls[0].body, { code: 'abc1234', product: 'ppmcp' });
  assert.equal(box.state.message, messages.unreachable);
});

test('a pending code box submission ignores repeated submissions and allows a retry after refusal', async () => {
  const { env, calls } = fakeGate([]);
  const first = Promise.withResolvers<Response>();
  env.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return first.promise;
  };
  const box = fakeBox();
  const codeBox = createCodeBox(env, box.view);
  codeBox.open({ product: 'ppmcp' });
  const pending = codeBox.submit('fff0000');
  await Promise.all(Array.from({ length: 4 }, () => codeBox.submit('fff0000')));
  assert.equal(calls.length, 1);
  first.resolve(Response.json({ message: 'That code is not recognised.' }, { status: 403 }));
  await pending;
  assert.equal(box.state.message, 'That code is not recognised.');
  env.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json({ url: 'https://blob.example.test/ppmcp.zip' });
  };
  await codeBox.submit('abc1234');
  assert.equal(calls.length, 2);
  assert.equal(box.state.closed, 1);
});

test('held Enter events do not submit the code box again after a submission completes', async t => {
  const input = Object.assign(new EventTarget(), { value: 'abc1234' });
  const submit = new EventTarget();
  const dialog = Object.assign(new EventTarget(), {
    dataset: { gate: gateUrl },
    open: false,
    querySelector(selector: string) {
      if (selector === 'input') return input;
      if (selector === '[data-code-submit]') return submit;
      if (selector === '[data-code-message]') return { textContent: '' };
      return null;
    },
  });
  const navigations: string[] = [];
  const globals = {
    document: Object.assign(new EventTarget(), {
      querySelector: (selector: string) => selector === 'dialog[data-code-box]' ? dialog : null,
    }),
    location: { assign: (url: string) => navigations.push(url) },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  await import(new URL('../src/scripts/download.ts?repeat-test', import.meta.url).href);
  const enter = (repeat: boolean) => input.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat }));
  enter(false);
  enter(true);
  enter(true);
  assert.deepEqual(navigations, ['/download/#abc1234']);
});

test('a successful link response must contain an HTTPS URL before navigation', async () => {
  for (const body of [{}, { url: null }, { url: 1 }, { url: '' }, { url: 'http://example.test' }, { url: 'javascript:alert(1)' }, { url: '//example.test' }]) {
    const { env, navigations } = fakeGate([Response.json(body)]);
    assert.equal(await requestLink(env, 'abc1234', { product: 'ppmcp' }), 'The download service did not return a valid download link.');
    assert.deepEqual(navigations, []);
  }
});
