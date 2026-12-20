import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isDownloadable, latestDownload, loadInventory, productOfTag } from '../src/lib/inventory.ts';
import { downloadName } from '../src/data/downloads.ts';
import { products } from '../src/data/products.ts';

const fixture = resolve('tests/fixtures/inventory.json');
const rows = JSON.parse(await readFile(fixture, 'utf8')).products;

function useEnv(t: TestContext, key: string, value?: string) {
  const previous = process.env[key];
  function set(next?: string) {
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  set(value);
  t.after(() => set(previous));
}

test('fixture mode reads the file and makes no fetch', async t => {
  useEnv(t, 'INVENTORY_FIXTURE', fixture);
  useEnv(t, 'PUBLIC_GATE_URL');
  const mock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('fetch called'); });
  assert.deepEqual(await loadInventory(), rows);
  assert.equal(mock.mock.callCount(), 0);
});

test('fetch mode calls exactly the gate inventory route', async t => {
  useEnv(t, 'INVENTORY_FIXTURE');
  useEnv(t, 'PUBLIC_GATE_URL', 'https://gate.example.test');
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ products: rows }));
  assert.deepEqual(await loadInventory(), rows);
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(mock.mock.calls[0].arguments[0], 'https://gate.example.test/api/inventory');
});

test('a missing PUBLIC_GATE_URL without a fixture rejects naming it', async t => {
  useEnv(t, 'INVENTORY_FIXTURE');
  useEnv(t, 'PUBLIC_GATE_URL');
  await assert.rejects(loadInventory(), /PUBLIC_GATE_URL/);
});

test('an HTTP 500 rejects', async t => {
  useEnv(t, 'INVENTORY_FIXTURE');
  useEnv(t, 'PUBLIC_GATE_URL', 'https://gate.example.test');
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 500 }));
  await assert.rejects(loadInventory(), /HTTP 500/);
});

test('latestDownload picks the highest semver, not the first or lexical', () => {
  assert.equal(latestDownload('ppanalyser', rows)?.version, '1.10.0');
  assert.equal(latestDownload('ppmcp', rows)?.version, '0.3.4');
  assert.equal(latestDownload('nothing', rows), undefined);
  assert.equal(latestDownload(null, rows), undefined);
});

test('isDownloadable needs an exact product and version', () => {
  assert.equal(isDownloadable('ppanalyser', '1.10.0', rows), true);
  assert.equal(isDownloadable('ppanalyser', '1.2.0', rows), false);
  assert.equal(isDownloadable('ppui', '1.10.0', rows), false);
});

test('productOfTag splits a release tag into product id and version', () => {
  assert.deepEqual(productOfTag('ppmcp-v0.3.4'), { product: 'ppmcp', version: '0.3.4' });
  assert.deepEqual(productOfTag('ppanalyser-v1.10.0-beta.1'), { product: 'ppanalyser', version: '1.10.0-beta.1' });
  assert.deepEqual(productOfTag('tools-v2-v1.0.0'), { product: 'tools-v2', version: '1.0.0' });
  assert.equal(productOfTag('v1.0.0'), undefined);
  assert.equal(productOfTag('ppmcp-vnext'), undefined);
});

test('products map downloads by id and display names fall back to the id', () => {
  assert.deepEqual(products.map(product => product.download), ['ppanalyser', null, null]);
  assert.equal(downloadName('ppmcp'), 'Power Platform MCP');
  assert.equal(downloadName('ppanalyser'), 'Power Platform Analyser');
  assert.equal(downloadName('later'), 'later');
});
