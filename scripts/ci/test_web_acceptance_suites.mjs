import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptUrl = new URL('./run-web-acceptance.sh', import.meta.url);
const workflowUrl = new URL('../../.github/workflows/website.yml', import.meta.url);
const expectedSuites = {
  'ai-planner': ['cad-mobile-planner'],
  'b3d-import': ['cad-b3d-expanded-tree', 'cad-b3d-native-mesh', 'cad-b3d-catalog-mesh', 'cad-workshop-b3d'],
  'b3d-details': ['cad-b3d-edge-treatment', 'cad-b3d-extrusion', 'cad-b3d-bend-reference', 'cad-b3d-reference-curves'],
  'skp-import': ['cad-skp-image-2017', 'cad-skp-image-2026', 'cad-skp-attributes-2017',
    'cad-skp-house-2017', 'cad-skp-house-2026'],
  'skp-scenes': ['cad-skp-annotation-order-2017', 'cad-skp-feature-pack-2017', 'cad-skp-house-plus-2017',
    'cad-skp-annotation-order-2026', 'cad-skp-feature-pack-2026', 'cad-skp-house-plus-2026'],
  'skp-projective': ['cad-skp-pin-one-2017', 'cad-skp-pin-fixed-distort-2017',
    'cad-skp-pin-one-2026', 'cad-skp-pin-fixed-distort-2026'],
  'skp-usdz': ['cad-skp-quick-look'],
  storage: ['cad-mobile-import', 'cad-resumable-upload', 'cad-republish', 'cad-library-stages'],
  viewer: ['cad-texture-folder', 'cad-part-tree', 'cad-view-tools', 'cad-ar-b3d', 'cad-ar-skp', 'cad-pwa', 'cad-mobile-chrome'],
  measurements: ['cad-measurements-skp', 'cad-skp-single-line', 'cad-skp-radius', 'cad-skp-section-2017', 'cad-skp-section-2026',
    'cad-measurements-b3d', 'cad-authored-dimensions-b3d'],
  production: ['cad-production-sheet', 'cad-production-checks', 'cad-part-drawings', 'cad-cutting', 'cad-labels', 'cad-label-scan', 'cad-approval-sketch'],
  assembly: ['cad-assembler-session', 'cad-assembly-push'],
  'assembly-documents': ['cad-assembly-documents'],
  'assembly-offline': ['cad-assignments'],
};

test('Относит каждый отчёт браузерного сценария к одному набору', async () => {
  const [script, workflow] = await Promise.all([readFile(scriptUrl, 'utf8'), readFile(workflowUrl, 'utf8')]);
  const entries = [...script.matchAll(/^\s*browser_case ([a-z0-9-]+) ([a-z0-9-]+) \S+/gmu)];
  assert.ok(entries.length > 0);
  const reports = entries.map(([, , report]) => report);
  assert.equal(new Set(reports).size, reports.length);
  for (const [suite, expected] of Object.entries(expectedSuites)) {
    const actual = entries.filter(([, set]) => set === suite).map(([, , report]) => report);
    for (const report of expected) assert.ok(actual.includes(report), `${report} входит в ${suite}`);
  }
  assert.ok(entries.every(([, suite]) => Object.hasOwn(expectedSuites, suite)));
  const matrix = /^ {8}suite: \[([^\]]+)\]$/mu.exec(workflow)?.[1]?.split(/,\s*/u);
  assert.deepEqual(matrix?.sort(), [...Object.keys(expectedSuites), 'runtime'].sort());
  assert.doesNotMatch(script, /\bnode\s+"?scripts\/acceptance\/browser\/(?!\$script\.mjs)[^\s]+\.mjs/u);
  assert.match(script, /run_suite ai-planner[\s\S]*?scripts\/web-live-check\.mjs[\s\\]+--base-url "\$base_url" --mode ci --digest "\$digest" --output "\$output"/u);
  assert.match(script, /run_suite storage \|\| exit 0[\s\S]*?\$output\/cad-mobile-import\.json[\s\S]*?docker rm -f "\$web"/u);
});

const bash = process.env.PERO_CI_BASH ?? (process.platform !== 'win32' ? 'bash' : undefined);

test('Отклоняет неизвестный набор до запуска стека', { skip: !bash }, () => {
  const script = fileURLToPath(scriptUrl).replaceAll('\\', '/');
  const result = spawnSync(bash, ['--noprofile', '--norc', '-c', String.raw`
    mktemp() { return 73; }
    source "$1" 'pero-test:ci' 'sha256:test' 'output-must-not-be-created' 'unknown-suite'
  `, 'fixture', script], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 64, result.stderr || result.error?.message);
  assert.match(result.stderr, /unknown.*suite/iu);
});
