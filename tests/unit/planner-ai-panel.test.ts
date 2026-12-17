import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PlannerAiPanel } from '../../apps/web/src/PlannerAiPanel.js';
import type { PlannerAiPanelProps } from '../../apps/web/src/PlannerAiPanel.js';
import type { PlannerAiProposal } from '../../packages/web-model/src/planner-ai-types.js';

const plan: PlannerAiProposal = { kind: 'proposal', id: 'preview-1', baseRevisionId: 'current',
  summary: ['Перенести тумбу на заднюю стену.', 'Увеличить ширину выбранного шкафа до 800 мм.'], expiresAt: '2100-01-01T10:00:00Z' };

const props: PlannerAiPanelProps = { baseRevisionId: 'current', request: vi.fn(), onPreview: vi.fn(),
  onApply: vi.fn(), onClose: vi.fn(), onStale: vi.fn(), onExpired: vi.fn(), selectedLabel: 'Шкаф в прихожей' };

const html = (override: Partial<PlannerAiPanelProps> = {}) => renderToStaticMarkup(createElement(MantineProvider, null,
  createElement(PlannerAiPanel, { ...props, ...override })));

describe('Правая панель ИИ в 3D-конструкторе', () => {
  it('показывает отдельные поля, если модель запросила сразу три размера одним вопросом', async () => {
    const { separateMeasurements } = await import('../../apps/web/src/ClarificationDialog.js');
    expect(separateMeasurements([{question:'Укажите ширину, высоту и глубину в миллиметрах.',unit:'mm'}])
      .map(q=>q.question)).toEqual(['Ширина','Высота','Глубина']);
    expect(separateMeasurements([{question:'На сколько изменить ширину?',unit:'mm'}])[0].question)
      .toBe('На сколько изменить ширину?');
  });
  it('в режиме изделия запускает расчёт с одного вложения без комнаты и без текста', () => {
    const markup=html({product:true, hasSources:true});
    expect(markup).toContain('Чат конструктора');
    expect(markup).toMatch(/<button[^>]+type="submit"(?![^>]*disabled)[^>]*aria-label="Отправить задание"/u);
    expect(html({product:true})).toMatch(/<button[^>]+type="submit"[^>]+disabled/u);
  });
  it('восстанавливает выбор блока для отложенного уточнения только из прежней редакции', async () => {
    const { restoreSelection } = await import('../../apps/web/src/question-draft.js');
    const selected = {blockId:'sideboard',partId:'sideboard/front'};
    expect(restoreSelection(selected, ['sideboard'], [])).toEqual(selected);
    expect(restoreSelection(selected, ['other'], [])).toEqual({});
    expect(restoreSelection({openingId:'window'}, [], ['window'])).toEqual({openingId:'window'});
  });
  it('сохраняет задание, вопрос и ответ при уточнении, не подставляет другие варианты', async () => {
    const { continueInstruction } = await import('../../apps/web/src/ClarificationDialog.js');
    const text = continueInstruction('Поставь тумбу.', [
      { question: 'У какой стены?', answer: 'У правой' }, { question: 'Какой отступ?', answer: ' 350 мм ' },
    ]);
    expect(text).toBe('Поставь тумбу.\nУ какой стены? — У правой\nКакой отступ? — 350 мм');
    expect(continueInstruction(text, [{question:'Цвет?',answer:'Дуб'}])).toBe(text+'\nЦвет? — Дуб');
  });

  it('показывает свободную текстовую команду и выбранный объект без второго холста или файловой кнопки', () => {
    const markup = html();
    expect(markup).toContain('ИИ‑помощник');
    expect(markup).toContain('Команда для ИИ');
    expect(markup).toContain('Шкаф в прихожей');
    expect(markup).toContain('Получить предложение');
    expect(markup).toContain('DeepSeek V4.1 Flash');
    expect(markup).toContain('Глубина рассуждения');
    expect(markup).toMatch(/<textarea\b[^>]*class="[^"]*\bmantine-Textarea-input\b/u);
    expect(markup).toMatch(/maxlength="8000"/i);
    expect(markup).not.toContain('type="file"');
    expect(markup).not.toContain('<canvas');
    expect(markup).not.toContain('План помещения 2D');
  });

  it('показывает подтверждение и отмену только для актуального предложения', () => {
    const markup = html({ proposal: plan });
    expect(markup).toContain('Предлагаемые изменения');
    expect(markup).toContain(plan.summary[0]);
    expect(markup).toContain('Применить предложение');
    expect(markup).toContain('Отменить предложение');
    expect(html({ proposal: { ...plan, baseRevisionId: 'older' } })).not.toContain('Применить предложение');
    expect(html({ proposal: { ...plan, expiresAt: '2000-01-01T10:00:00Z' } })).not.toContain('Применить предложение');
  });

  it('показывает причину блокировки и принимает область вложений только из родительского компонента', () => {
    const markup = html({ blockedReason: 'Сохраните планировку перед запросом.',
      attachmentSlot: createElement('input', { type: 'file', 'aria-label': 'Входной чертёж' }),
    });
    expect(markup).toContain('Сохраните планировку перед запросом.');
    expect(markup).toContain('aria-label="Входной чертёж"');
  });
});
