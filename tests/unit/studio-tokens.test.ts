import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

const css = readFileSync(resolve('apps/frontend/src/style.css'), 'utf8');

// Блок объявлений после селектора до закрывающей скобки.
const block = (selector: string) => {
  const at = css.indexOf(selector + ' {');
  expect(at, 'нет селектора ' + selector).toBeGreaterThanOrEqual(0);
  return css.slice(at, css.indexOf('}', at));
};
const light = block(':root');
const dark = block('.app.dark');

const tokens: Record<string, [string, string]> = {
  '--bg': ['#faf9f7', '#282825'],
  '--paper': ['#ffffff', '#31312e'],
  '--side': ['#f7f6f3', '#21211f'],
  '--soft': ['#efeee9', '#373733'],
  '--ink': ['#252521', '#efeee9'],
  '--muted': ['#77766f', '#b3b0a7'],
  '--line': ['#e6e5df', '#484844'],
  '--accent': ['#bc5835', '#ec956b'],
  '--ac-good': ['#40705a', '#91c6aa'],
  '--ac-bad': ['#9c4c33', '#efa78c'],
};

test('десять токенов DESIGN.md объявлены для светлой и тёмной темы', () => {
  for (const [name, [day, night]] of Object.entries(tokens)) {
    expect(light).toContain(`${name}: ${day};`);
    expect(dark).toContain(`${name}: ${night};`);
  }
  expect(dark).toContain('color-scheme: dark');
  expect(light).toContain('color-scheme: light');
});

test('тени панелей, кнопка отправки, фон сцены и смеси сообщений — токенами', () => {
  expect(light).toContain('--shadow-panel: 0 6px 26px #201d1312, 0 1px 5px #201d1305;');
  expect(dark).toContain('--shadow-panel: 0 8px 35px #0e0e0a40;');
  expect(light).toContain('--send: #c26341;');
  expect(light).toContain('--send-hover: #a34a2b;');
  // Эллиптический градиент сцены: центр 42 % / 38 %, светлая тема.
  expect(light).toContain('--scene-a: #fcfbf8;');
  expect(light).toContain('--scene-b: #f5f4ef;');
  expect(light).toContain('--scene-c: #efeee9;');
  expect(dark).toContain('--scene-a: #393b3b;');
  expect(dark).toContain('--scene-b: #2c2d2e;');
  expect(dark).toContain('--scene-c: #232425;');
});

test('базовая типографика 14/1,45 Segoe UI, заголовки и ответы Georgia', () => {
  expect(css).toMatch(/:root \{[^}]*font:\s*14px\/1\.45 'Segoe UI',\s*Arial,\s*sans-serif;/u);
  expect(css).toContain("--font-serif: Georgia, 'Times New Roman', serif;");
});

test('контур клавиатурного фокуса — 2 px акцентом с отступом 3', () => {
  const at = css.indexOf(':focus-visible');
  expect(at).toBeGreaterThanOrEqual(0);
  const rule = css.slice(css.lastIndexOf('}', at) + 1, css.indexOf('}', at));
  expect(rule).toContain('outline: 2px solid var(--accent);');
  expect(rule).toContain('outline-offset: 3px;');
  for (const selector of ['button', 'input', 'textarea', 'a']) expect(rule).toContain(selector + ':focus-visible');
});

test('при снижении анимации декоративные переходы отключаются', () => {
  const at = css.indexOf('@media (prefers-reduced-motion: reduce)');
  expect(at).toBeGreaterThanOrEqual(0);
  const rule = css.slice(at, css.indexOf('}', at));
  // Важно: без важности правило нулевой специфичности проигрывает поздним сокращениям transition.
  for (const declaration of [
    'transition-duration: 0.01ms !important;', 'animation-duration: 0.01ms !important;',
    'animation-iteration-count: 1 !important;', 'scroll-behavior: auto !important;',
  ]) expect(rule).toContain(declaration);
});

test('прежние имена переменных остаются псевдонимами новых токенов', () => {
  const aliases = {
    '--page': '--bg', '--stage': '--scene-b', '--surface': '--paper', '--text': '--ink',
    '--sub': '--muted', '--active': '--soft', '--shadow': '--shadow-panel',
  };
  const shared = block(':root,\n.app.dark');
  for (const [alias, token] of Object.entries(aliases)) {
    expect(shared).toContain(`${alias}: var(${token});`);
    expect(light).not.toContain(`${alias}:`);
  }
  // Ни одного прежнего литерального значения в корневом блоке.
  expect(light).not.toMatch(/#(fffefa|f4f3ef|e4e2dc|282722|716f68|eceae3|bb5535)\b/iu);
});

test('производные переменные объявлены только на области, включающей тёмную тему', () => {
  // var() внутри пользовательского свойства подставляется на том элементе, где оно объявлено:
  // объявленные только на :root, они наследуются внутрь .app.dark уже светлыми значениями.
  const derived = ['--page', '--stage', '--surface', '--text', '--sub', '--active', '--shadow', '--own-bubble', '--answer-selected'];
  for (const name of derived) {
    const declarations = [...css.matchAll(new RegExp(name + ':', 'gu'))];
    expect(declarations.length, name).toBeGreaterThan(0);
    for (const { index } of declarations) {
      const open = css.lastIndexOf('{', index);
      const selector = css.slice(Math.max(css.lastIndexOf('}', index), css.lastIndexOf('{', open - 1)) + 1, open).trim();
      expect(selector, name + ' объявлен в «' + selector + '»').toContain('.app.dark');
    }
  }
  expect(sharedBlock()).toContain('--own-bubble: color-mix(in srgb, var(--ink) 5.5%, var(--bg));');
  expect(sharedBlock()).toContain('--answer-selected: color-mix(in srgb, var(--accent) 8%, var(--paper));');
  // Подписи габаритов и миниатюры закрашивают фон сцены тем же цветом, что и токен --stage.
  const dimensions = readFileSync(resolve('apps/frontend/src/scene/dimensions.ts'), 'utf8');
  expect(dimensions).toContain("dark ? '#2c2d2e' : '#f5f4ef'");
  const capture = readFileSync(resolve('apps/frontend/src/scene/screen-capture.ts'), 'utf8');
  expect(capture).toContain("|| '#f5f4ef'");
});

function sharedBlock() {
  return block(':root,\n.app.dark');
}
