import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8');

test('Pages responds to main pushes, published releases and manual dispatch', () => {
  assert.match(workflow, /^on:\r?\n  push:\r?\n    branches: \[main\]\r?\n  release:\r?\n    types: \[published\]\r?\n  workflow_dispatch:\s*$/m);
  assert.match(workflow, /^permissions:\r?\n  contents: read\r?\n  pages: write\r?\n  id-token: write\s*$/m);
  assert.match(workflow, /^concurrency:\r?\n  group: pages\r?\n  cancel-in-progress: false\s*$/m);
});

test('test, build, collection and scan must succeed before upload and deployment', () => {
  const steps = [
    '- run: npm ci',
    '- run: npm test',
    '- run: npm run build',
    '- run: node scripts/collect-release-assets.mjs --out "$RUNNER_TEMP/release-scan"',
    '- run: node scripts/check-public.mjs dist "$RUNNER_TEMP/release-scan/notes" "$RUNNER_TEMP/release-scan/assets" --exceptions publication-exceptions.json',
    '- uses: actions/upload-pages-artifact@',
    'uses: actions/deploy-pages@',
  ];
  let previous = -1;
  for (const step of steps) {
    const index = workflow.indexOf(step);
    assert.ok(index > previous, `Missing or out of order: ${step}`);
    previous = index;
  }
  assert.match(workflow, /uses: actions\/checkout@[^\r\n]+\r?\n\s+with:\r?\n\s+ref: main\s*$/m);
  assert.match(workflow, /uses: actions\/setup-node@[^\r\n]+\r?\n\s+with:\r?\n\s+node-version: 'lts\/\*'\s*$/m);
  for (const step of [steps[2], steps[3]]) {
    const nextLines = workflow.slice(workflow.indexOf(step) + step.length);
    assert.match(nextLines, /^\r?\n\s+env:\r?\n\s+GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  }
  assert.match(workflow, /- run: npm run build\r?\n\s+env:\r?\n\s+GITHUB_TOKEN: [^\r\n]+\r?\n\s+PUBLIC_GATE_URL: \$\{\{ vars\.GATE_URL \}\}/);
  assert.match(workflow, /uses: actions\/upload-pages-artifact@[^\r\n]+\r?\n\s+with:\r?\n\s+path: dist\s*$/m);
  assert.doesNotMatch(workflow, /continue-on-error:/);
  assert.deepEqual([...workflow.matchAll(/^\s+if: (.+)$/gm)].map(match => match[1].trim()),
    ["github.event_name == 'release'", "github.event_name != 'release'"]);
});

test('a published release redeploys from main rather than from its tag', () => {
  assert.match(workflow, /redeploy-on-main:\r?\n\s+if: github\.event_name == 'release'\r?\n\s+runs-on: ubuntu-latest\r?\n\s+permissions:\r?\n\s+actions: write\r?\n\s+steps:\r?\n\s+- run: gh workflow run pages\.yml --repo "\$GITHUB_REPOSITORY" --ref main\r?\n\s+env:\r?\n\s+GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(workflow, /^  deploy:\r?\n    if: github\.event_name != 'release'\r?\n/m);
});

test('every action uses a full commit SHA', () => {
  const actions = [...workflow.matchAll(/\buses:\s*([^\s]+)/g)].map(match => match[1]);
  assert.equal(actions.length, 4);
  for (const action of actions) assert.match(action, /@[0-9a-f]{40}$/);
});
