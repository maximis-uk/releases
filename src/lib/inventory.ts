import { readFile } from 'node:fs/promises';
import semver from 'semver';

export interface InventoryRow {
  product: string;
  version: string;
  released: string;
  blob: string;
  sha256: string;
}

export async function loadInventory(): Promise<InventoryRow[]> {
  const fixture = process.env.INVENTORY_FIXTURE;
  if (fixture) return JSON.parse(await readFile(fixture, 'utf8')).products;

  const gate = process.env.PUBLIC_GATE_URL;
  if (!gate) {
    throw new Error('PUBLIC_GATE_URL is not set: set it to the gate base URL, or set INVENTORY_FIXTURE to a fixture file');
  }
  const response = await fetch(`${gate.replace(/\/+$/, '')}/api/inventory`);
  if (!response.ok) {
    throw new Error(`Storage inventory returned HTTP ${response.status}`);
  }
  return (await response.json()).products;
}

export function latestDownload(productId: string | null, inventory: InventoryRow[]): InventoryRow | undefined {
  if (!productId) return undefined;
  let latest: InventoryRow | undefined;
  for (const row of inventory) {
    if (row.product !== productId || !semver.valid(row.version)) continue;
    if (!latest || semver.gt(row.version, latest.version)) latest = row;
  }
  return latest;
}

export function isDownloadable(productId: string, version: string, inventory: InventoryRow[]): boolean {
  return inventory.some(row => row.product === productId && row.version === version);
}

export function productOfTag(tag: string): { product: string; version: string } | undefined {
  const match = /^([a-z][a-z0-9-]{1,31})-v(.+)$/.exec(tag);
  if (!match || !semver.valid(match[2])) return undefined;
  return { product: match[1], version: match[2] };
}
