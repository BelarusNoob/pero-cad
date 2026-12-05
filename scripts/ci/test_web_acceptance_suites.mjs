import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptUrl = new URL('./run-web-acceptance.sh', import.meta.url);
const workflowUrl = new URL('../../.github/workflows/website.yml', import.meta.url);
const pullRequestWorkflowUrl = new URL('../../.github/workflows/website-pull-request.yml', import.meta.url);
const expectedGroups = {
  'reference-images': ['reference-images'],
  'mobile-planner': ['cad-mobile-planner', 'cad-assembly-documents'],
  'b3d-import': ['cad-b3d-expanded-tree', 'cad-b3d-native-mesh', 'cad-b3d-catalog-mesh', 'cad-workshop-b3d'],
  'b3d-details': ['cad-b3d-edge-treatment', 'cad-b3d-extrusion', 'cad-b3d-bend-reference', 'cad-b3d-reference-curves'],
  'skp-import': ['cad-skp-image-2017', 'cad-skp-image-2026', 'cad-skp-attributes-2017',
    'cad-skp-house-2017', 'cad-skp-house-2026'],
  'skp-scenes-2017': ['cad-skp-annotation-order-2017', 'cad-skp-feature-pack-2017', 'cad-skp-house-plus-2017'],
  'skp-scenes-2026': ['cad-skp-annotation-order-2026', 'cad-skp-feature-pack-2026', 'cad-skp-house-plus-2026'],
  'skp-projective': ['cad-skp-pin-one-2017', 'cad-skp-pin-fixed-distort-2017',
    'cad-skp-pin-one-2026', 'cad-skp-pin-fixed-distort-2026'],
  'skp-usdz': ['cad-skp-quick-look'],
  storage: ['cad-mobile-import', 'cad-resumable-upload', 'cad-republish', 'cad-library-stages', 'cad-objects-recreate'],
  viewer: ['cad-texture-folder', 'cad-part-tree', 'cad-view-tools', 'cad-ar-b3d', 'cad-ar-skp', 'cad-pwa', 'cad-mobile-chrome'],
  measurements: ['cad-measurements-skp', 'cad-skp-single-line', 'cad-skp-radius', 'cad-skp-section-2017', 'cad-skp-section-2026',
    'cad-measurements-b3d', 'cad-authored-dimensions-b3d'],
  labels: ['cad-labels', 'cad-label-scan'],
  'production-core': ['cad-production-sheet', 'cad-production-checks', 'cad-part-drawings', 'cad-cutting', 'cad-approval-sketch'],
  assembly: ['cad-assembler-session', 'cad-assembly-push'],
  'assembly-documents': ['cad-assembly-document-volumes'],
  'assembly-offline': ['cad-assignments'],
};
const combined = {
  'skp-projective-usdz': ['skp-projective', 'skp-usdz'],
  'measurements-labels': ['measurements', 'labels'],
  'assembly-and-documents': ['assembly', 'assembly-documents'],
};
const matrixSuites = Object.keys(expectedGroups)
  .filter(group => !Object.values(combined).flat().includes(group))
  .concat(Object.keys(combined));
const legacyGroups = {
  'ai-planner': ['reference-images', 'mobile-planner'],
  'skp-scenes': ['skp-scenes-2017', 'skp-scenes-2026'],
  'skp-projective': ['skp-projective'],
  'skp-usdz': ['skp-usdz'],
  measurements: ['measurements'],
  production: ['production-core', 'labels'],
  assembly: ['assembly'],
  'assembly-documents': ['assembly-documents'],
};

test('Относит каждый отчёт браузерного сценария к одному набору', async () => {
  const [script, workflow, pullRequest] = await Promise.all([scriptUrl, workflowUrl, pullRequestWorkflowUrl]
    .map(url => readFile(url, 'utf8')));
  const entries = Array.from(script.matchAll(/^\s*browser_case ([a-z0-9-]+) ([a-z0-9-]+) \S+/gmu),
    ([, group, report]) => [group, report]);
  assert.ok(/if run_suite reference-images; then\s+time_case reference-images env PERO_ACCEPTANCE_INVITE_FILE="\$tmp\/invite" node scripts\/web-live-check\.mjs[\s\\]+--base-url "\$base_url" --mode ci --digest "\$digest" --output "\$output"/u.test(script),
    'reference-images запускает прежнюю проверку с изображениями и передаёт digest.');
  assert.match(script, /run_suite storage \|\| exit 0[\s\S]*?\$output\/cad-mobile-import\.json[\s\S]*?docker rm -f "\$web"/u);
  entries.push(['reference-images', 'reference-images'], ['storage', 'cad-objects-recreate']);
  const reports = entries.map(([, report]) => report);
  assert.equal(reports.length, 57);
  assert.equal(new Set(reports).size, reports.length);
  for (const [group, expected] of Object.entries(expectedGroups)) {
    const actual = entries.filter(([set]) => set === group).map(([, report]) => report);
    assert.deepEqual(actual.sort(), [...expected].sort(), group);
  }
  assert.ok(entries.every(([group]) => Object.hasOwn(expectedGroups, group)));
  for (const [name, source] of [['release', workflow], ['pull request', pullRequest]]) {
    const matrix = /^ {8}suite: \[([^\]]+)\]$/mu.exec(source)?.[1]?.split(/,\s*/u);
    assert.equal(matrix?.length, 14, name);
    assert.deepEqual(matrix.sort(), [...matrixSuites].sort(), name);
  }
  assert.doesNotMatch(script, /\bnode\s+"?scripts\/acceptance\/browser\/(?!\$script\.mjs)[^\s]+\.mjs/u);
});

test('Проверяет runtime того же образа один раз перед reference-images', async () => {
  const workflow = await readFile(workflowUrl, 'utf8');
  const steps = workflow.split(/^      - /mu).slice(1);
  const runtime = steps.filter(part => /\bcheck-web-runtime\.sh\b/u.test(part));
  const browser = steps.filter(part => /\brun-web-acceptance\.sh\b/u.test(part));
  assert.equal(runtime.length, 1);
  assert.equal(browser.length, 1);
  assert.ok(steps.indexOf(runtime[0]) < steps.indexOf(browser[0]));
  assert.match(runtime[0], /^        if: matrix\.suite == 'reference-images'$/mu);
  assert.doesNotMatch(browser[0], /^        if: /mu);
  for (const step of [...runtime, ...browser]) {
    assert.match(step, /WEB_IMAGE: \$\{\{ steps\.pull\.outputs\.image \}\}/u);
    assert.doesNotMatch(step, /continue-on-error/u);
  }
  assert.match(browser[0], /VERIFIED_WEB_DIGEST: \$\{\{ needs\.image\.outputs\.digest \}\}/u);
});

test('Разводит экспорт документов узла и большой ZIP по существующим группам', async () => {
  const script = await readFile(scriptUrl, 'utf8');
  assert.match(script, /if run_suite storage[\s\S]*?run_suite mobile-planner[\s\S]*?pero-b3d-export \/tmp\/reference-tumba\.b3d/u);
  assert.match(script, /^browser_case mobile-planner cad-assembly-documents cad-assembly-documents \\\r?\n +--check core --file "\$tmp\/reference-tumba\.b3d"$/mu);
  assert.match(script, /if run_suite assembly-documents; then[\s\S]*?\{ panels: 75, references: 0, omittedCuts: 0 \}/u);
  assert.match(script, /^browser_case assembly-documents cad-assembly-document-volumes cad-assembly-documents \\\r?\n +--check volumes --large-file "\$tmp\/assembly-large\.b3d"$/mu);
});

test('Проверяет маршрутизацию один раз в общей проверке контрактов CI', async () => {
  const [workflow, browserSetup] = await Promise.all([
    new URL('../../.github/workflows/checks.yml', import.meta.url),
    new URL('./setup-web-browser.sh', import.meta.url),
  ].map(url => readFile(url, 'utf8')));
  const invocation = /scripts\/ci\/test_web_acceptance_suites\.mjs/gu;
  assert.equal(Array.from(workflow.matchAll(invocation)).length, 1);
  assert.doesNotMatch(browserSetup, invocation);
});

const bash = process.env.PERO_CI_BASH ?? (process.platform !== 'win32' ? 'bash' : undefined);

test('Исполняет прежние наборы через CLI и запускает каждый отчёт один раз в матрице и all', { skip: !bash }, async () => {
  const script = await readFile(scriptUrl, 'utf8');
  const boundary = script.indexOf('\nport=');
  assert.ok(boundary > 0, 'Не найдено начало запуска стека.');
  const groups = Object.keys(expectedGroups);
  const plans = {
    all: groups,
    ...Object.fromEntries(matrixSuites.map(suite => [suite, combined[suite] ?? [suite]])),
    ...legacyGroups,
  };
  const shell = [
    'selection="$1"',
    'groups="$2"',
    'shift 2',
    'for requested in "$@"; do',
    '  (',
    '    source <(printf "%s\\n" "$selection") fixture-image sha256:test ./not-created "$requested"',
    '    printf "%s" "$requested"',
    '    for group in $groups; do',
    '      if run_suite "$group"; then printf "\\t%s" "$group"; fi',
    '    done',
    '    printf "\\n"',
    '  ) || exit "$?"',
    'done',
  ].join('\n');
  const result = spawnSync(bash, ['--noprofile', '--norc', '-c', shell, 'fixture', script.slice(0, boundary),
    groups.join(' '), ...Object.keys(plans)], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const actual = Object.fromEntries(result.stdout.trim().split(/\r?\n/u).map(line => {
    const [suite, ...matches] = line.split('\t');
    return [suite, matches.sort()];
  }));
  const expected = Object.fromEntries(Object.entries(plans).map(([suite, matches]) => [suite, [...matches].sort()]));
  assert.deepEqual(actual, expected);
  const assemblyReports = actual['assembly-and-documents'].flatMap(group => expectedGroups[group]);
  assert.deepEqual(assemblyReports, ['cad-assembler-session', 'cad-assembly-push', 'cad-assembly-document-volumes']);
  const matrix = matrixSuites.flatMap(suite => actual[suite].flatMap(group => expectedGroups[group]));
  const all = actual.all.flatMap(group => expectedGroups[group]);
  assert.equal(new Set(matrix).size, matrix.length);
  assert.deepEqual(matrix.sort(), all.sort());
});

test('Отклоняет неизвестный набор до запуска стека', { skip: !bash }, () => {
  const script = fileURLToPath(scriptUrl).replaceAll('\\', '/');
  const result = spawnSync(bash, ['--noprofile', '--norc', '-c', String.raw`
    mktemp() { return 73; }
    source "$1" 'pero-test:ci' 'sha256:test' 'output-must-not-be-created' 'unknown-suite'
  `, 'fixture', script], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 64, result.stderr || result.error?.message);
  assert.match(result.stderr, /unknown.*suite/iu);
});
