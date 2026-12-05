import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PlannerAiRendition, PlannerAiSource } from '../../packages/web-model/src/planner-ai-source-types.js';
import { PlannerAiAttachment } from '../../apps/web/src/PlannerAiAttachment.js';
import type { PlannerAiAttachmentProps } from '../../apps/web/src/PlannerAiAttachment.js';

const pdf: PlannerAiSource = { id: 'pdf', kind: 'room-plan', name: 'План.pdf', mimeType: 'application/pdf',
  pageCount: 3, byteLength: 300, sha256: '0'.repeat(64), originalUrl: '/api/web/cad/sources/pdf/original' };
const page: PlannerAiRendition = { id: 'page-2', sourceId: pdf.id, page: 2, widthPx: 620, heightPx: 800,
  sha256: '1'.repeat(64), previewUrl: '/api/web/cad/sources/pdf/pages/2' };
const props: PlannerAiAttachmentProps = { onChange: vi.fn(), upload: vi.fn(), renderPage: vi.fn(), onExpired: vi.fn() };
const html = (override: Partial<PlannerAiAttachmentProps> = {}) => renderToStaticMarkup(createElement(MantineProvider, null,
  createElement(PlannerAiAttachment, { ...props, ...override })));

describe('Файл плана в правой панели ИИ', () => {
  it('показывает один файловый элемент с PDF и JPEG/PNG без будущих ролей', () => {
    const markup = html();
    expect(markup).toContain('Прикрепить план');
    expect(markup).toContain('image/jpeg');
    expect(markup).toContain('image/png');
    expect(markup).toContain('application/pdf');
    expect(markup.match(/type="file"/gu)?.length).toBe(1);
    expect(markup).not.toContain('Прикрепить схему');
    expect(markup).not.toContain('Прикрепить референс');
  });

  it('оставляет многостраничный PDF без выбранной страницы, сохраняя исходник', () => {
    const markup = html({ value: { name: pdf.name, source: pdf, stage: 'choosing-page', pending: false } });
    expect(markup).toContain('Страница');
    expect(markup).toMatch(/<select\b[^>]*class="[^"]*\bmantine-NativeSelect-input\b/u);
    expect(markup).toContain('Выберите страницу');
    expect(markup).toContain('<option value="" selected="">');
    expect(markup).toContain('<option value="3">3</option>');
    expect(markup).toContain(`href="${pdf.originalUrl}"`);
    expect(markup).toContain('Скачать исходник');
    expect(markup).not.toContain('<img');
  });

  it('показывает подготовленное изображение, пропускает выбор для одной страницы и фильтрует ссылки', () => {
    const source: PlannerAiSource = { ...pdf, pageCount: 1, mimeType: 'image/png', name: 'План.png' };
    const rendition = { ...page, page: 1 };
    const ready = { stage: 'ready' as const, pending: false as const, name: source.name, source, rendition, page: 1 };
    const markup = html({ value: ready });
    expect(markup).toContain(`src="${page.previewUrl}"`);
    expect(markup).toContain('Скачать исходник');
    expect(markup).not.toContain('<select');

    const unsafe = html({ value: { ...ready, source: { ...source, originalUrl: '/api/web/../unscoped' },
      rendition: { ...rendition, previewUrl: '//outside.test/private.png' } } });
    expect(unsafe).not.toContain('unscoped');
    expect(unsafe).not.toContain('outside.test');
    expect(unsafe).not.toContain('Скачать исходник');
  });

  it('сохраняет скачивание и повтор подготовки страницы при сбое преобразования', () => {
    const markup = html({ value: { name: pdf.name, source: pdf, stage: 'error', pending: false, page: 2,
      error: 'Не удалось подготовить страницу.' } });
    expect(markup).toContain('Не удалось подготовить страницу.');
    expect(markup).toContain('Повторить подготовку');
    expect(markup).toContain('Скачать исходник');
  });
});
