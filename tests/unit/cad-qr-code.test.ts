import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { QrCode, qrCodeSvg } from '../../apps/web/src/QrCode';

const target = 'https://cad.peromebel.by/#review=' + 'a'.repeat(48);

it('рисует самостоятельный QR с тихой зоной и доступным названием', () => {
  const markup = renderToStaticMarkup(createElement(QrCode, { value: target, label: 'QR обзора' }));
  expect(markup).toContain('role="img"');
  expect(markup).toContain('aria-label="QR обзора"');
  expect(markup).toContain('shape-rendering="crispEdges"');
  expect(markup).toMatch(/<path[^>]+d="M4 4h7v1h-7z/u);
  expect(markup).toContain('fill="#fff"');
});

it('скачивает тот же вектор без встраивания гостевой ссылки в разметку', () => {
  const image = qrCodeSvg(target);
  const other = qrCodeSvg(target.replace(/a$/u, 'b'));
  expect(image).toContain('xmlns="http://www.w3.org/2000/svg"');
  expect(image).toMatch(/<path[^>]+d="M4 4h7v1h-7z/u);
  expect(image).not.toContain(target);
  expect(other).not.toBe(image);
});
