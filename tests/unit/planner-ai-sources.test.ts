import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PlannerAiSource, PlannerAiSourceKind } from '../../packages/web-model/src/planner-ai-source-types.js';
import { PlannerAiSources } from '../../apps/web/src/PlannerAiSources.js';
import type { PlannerAiSourcesProps } from '../../apps/web/src/PlannerAiSources.js';

const source = (kind: PlannerAiSourceKind, name: string, pageCount = 1): PlannerAiSource => ({ id: kind, kind,
  name, pageCount, mimeType: pageCount === 1 ? 'image/png' : 'application/pdf', byteLength: 100, sha256: '0'.repeat(64),
  originalUrl: `/api/web/cad/sources/${kind}/original`,
});

const props: PlannerAiSourcesProps = { values: {}, onChange: vi.fn(), upload: vi.fn(), renderPage: vi.fn(), onExpired: vi.fn() };
const html = (override: Partial<PlannerAiSourcesProps> = {}) => renderToStaticMarkup(createElement(MantineProvider, null,
  createElement(PlannerAiSources, { ...props, ...override })));

describe('Три независимых вложения для команды конструктора', () => {
  it('показывает три компактных действия с доступными названиями ролей', () => {
    const markup = html();
    expect(markup).toContain('aria-label="Вложения к команде"');
    for (const [label, action] of [['План помещения', 'Прикрепить план'], ['Схема мебели', 'Прикрепить схему'],
      ['Референс', 'Прикрепить референс']]) {
      expect(markup).toContain(`aria-label="${label}"`);
      expect(markup).toContain(`aria-label="${action}"`);
    }
    expect(markup.match(/type="file"/gu)?.length).toBe(3);
    expect(markup).not.toContain('<canvas');
  });

  it('отображает готовый план, выбор страницы схемы и ошибку референса одновременно', () => {
    const plan = source('room-plan', 'план.png');
    const floorplan = { id: 'plan-image', sourceId: plan.id, page: 1, widthPx: 620, heightPx: 800, sha256: '1'.repeat(64),
      previewUrl: '/api/web/cad/sources/room-plan/preview' };
    const diagram = source('furniture-diagram', 'мебель.pdf', 4);
    const markup = html({ values: {
      'room-plan': { stage: 'ready', pending: false, name: plan.name, source: plan, rendition: floorplan, page: 1 },
      'furniture-diagram': { stage: 'choosing-page', pending: false, name: diagram.name, source: diagram },
      reference: { stage: 'error', pending: false, name: 'образец.png', error: 'Ошибка референса.' },
    } });
    expect(markup).toContain('data-attachment-stage="ready"');
    expect(markup).toContain('data-attachment-stage="choosing-page"');
    expect(markup).toContain('data-attachment-stage="error"');
    expect(markup).toContain('Ошибка референса.');
    expect(markup).toContain('Выберите страницу');
    expect(markup).toContain(`href="${plan.originalUrl}"`);
    expect(markup).toContain(`href="${diagram.originalUrl}"`);
    expect(markup.match(/<select/gu)?.length).toBe(1);
  });

  it('передаёт блокировку всем трём элементам выбора файла', () => {
    const markup = html({ disabled: true });
    expect(markup.match(/<input[^>]*type="file"[^>]*disabled[^>]*>/gu)?.length).toBe(3);
  });
});
