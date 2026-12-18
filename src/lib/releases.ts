import { readFile } from 'node:fs/promises';
import semver from 'semver';

interface Asset {
  name: string;
  browser_download_url: string;
}

interface GitHubRelease {
  tag_name: string;
  name: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  html_url: string;
  body_html?: string | null;
  assets: Asset[];
}

export interface Release {
  tag: string;
  name: string;
  publishedAt: string;
  htmlUrl: string;
  bodyHtml: string;
  assets: Asset[];
}

async function fetchReleases(): Promise<GitHubRelease[]> {
  const headers = new Headers({ Accept: 'application/vnd.github.html+json' });
  if (process.env.GITHUB_TOKEN) {
    headers.set('Authorization', `Bearer ${process.env.GITHUB_TOKEN}`);
  }

  const releases: GitHubRelease[] = [];
  const url = new URL('https://api.github.com/repos/maximis-uk/releases/releases?per_page=100');
  for (let page = 1; ; page++) {
    url.searchParams.set('page', String(page));
    const response = await fetch(url.href, { headers });
    if (!response.ok) {
      throw new Error(`GitHub releases page ${page} returned HTTP ${response.status}`);
    }
    releases.push(...await response.json());
    if (!response.headers.get('link')?.includes('rel="next"')) return releases;
  }
}

export async function loadReleases(): Promise<Release[]> {
  const fixture = process.env.RELEASES_FIXTURE;
  const rows: GitHubRelease[] = fixture
    ? JSON.parse(await readFile(fixture, 'utf8'))
    : await fetchReleases();

  return rows.flatMap(row => {
    if (row.draft || row.prerelease || !row.published_at) return [];
    return [{
      tag: row.tag_name,
      name: row.name || row.tag_name,
      publishedAt: row.published_at,
      htmlUrl: row.html_url,
      bodyHtml: row.body_html ?? '',
      assets: row.assets,
    }];
  });
}

export async function latestFor(prefix: string, releases?: Release[]): Promise<Release | undefined> {
  if (!prefix) return undefined;
  let latest: Release | undefined;
  let highest: string | undefined;
  for (const release of releases ?? await loadReleases()) {
    if (!release.tag.startsWith(prefix)) continue;
    const version = semver.valid(release.tag.slice(prefix.length));
    if (version && (!highest || semver.gt(version, highest))) {
      latest = release;
      highest = version;
    }
  }
  return latest;
}

export function assetUrl(release: Release): string | undefined {
  return release.assets.find(asset => /\.zip$/i.test(asset.name))?.browser_download_url;
}
