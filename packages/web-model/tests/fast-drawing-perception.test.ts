import { describe, expect, it, vi } from 'vitest';
import { compactDrawingSources, perceiveDrawingCasework } from '../src/fast-drawing-perception.js';
import type { DrawingFacadeEvidence } from '../src/fast-drawing-facades.js';
import type { ModelCall, ProviderMessage } from '../src/go.js';
import type { FastSources } from '../src/fast-sources.js';
import { commandMatchesReceiptSchema } from '../src/provider-receipt.js';
import type { WebTurnInput } from '../src/planner.js';
import { modelError } from '../src/spec.js';

const input: WebTurnInput = { current: null, history: [],
  text: 'Нужен один шкаф с распашными створками по чертежу. Ширина 800, высота 900, глубина 400 мм. Без перегородки.',
  images: ['отделка.jpg', 'фасад.png', 'карточка.png'].map((name, index) => ({ name, sourceImageNumber: index + 1,
    mimeType: index === 0 ? 'image/jpeg' : 'image/png', data: Buffer.from(name).toString('base64') })) };
const sources: FastSources = { roles: ['detail', 'layout', 'specification'], sizes: [{ width: 500, height: 400 }, { width: 640, height: 720 }, { width: 1200, height: 790 }],
  views: [], hints: [], notes: [
    { image: 1, role: 'detail', subject: 'Подписанный образец отделки', transcribed: true, layout: [], measured: [], uncertainty: [],
      requirements: ['Фасад: МДФ Антрацит 18 мм'] },
    { image: 3, role: 'specification', subject: 'Карта шкафа', transcribed: true, layout: [], measured: [], uncertainty: [],
      requirements: ['Корпус: ЛДСП белый 16 мм', 'Спинка: ХДФ белая 3 мм', 'Наполнение: одна общая полка'] },
  ] };
const proof: DrawingFacadeEvidence = { image: 2, bounds: [90, 90, 900, 920],
  leaves: [[101, 101, 330, 905], [333, 101, 530, 905], [533, 101, 891, 905]] };
const roles = () => compactDrawingSources(input, sources, proof)!;
const answer = (content: string): ProviderMessage => ({ role: 'assistant', content });
const toolAnswer = (doors: number): ProviderMessage => ({ role: 'assistant', tool_calls: [{ id: 'choice', type: 'function',
  function: { name: 'furniture_perceive_casework', arguments: JSON.stringify({ doors }) } }] });
const context = (call: (input: ModelCall) => Promise<ProviderMessage>) => ({ session: 'checked-drawing', deadline: Infinity, call });

describe('Короткая сверка фасадного чертежа', () => {
  it('передаёт точный оригинал второго вложения и оставляет границы за независимым чтением', async () => {
    expect(roles()).toEqual([{ image: 1, role: 'detail' }, { image: 2, role: 'drawing' }, { image: 3, role: 'specification' }]);
    const call = vi.fn(async (request: ModelCall) => {
      expect(request.outputValidator?.operation).toBe('furniture_perceive_casework');
      expect(request.outputValidator?.validate(answer('{"doors":2}'))).toBe(false);
      expect(request.outputValidator?.validate(answer('{"doors":3}'))).toBe(true);
      const wire = request.messages[1] as { content: { type: string; text?: string; image_url?: { url: string } }[] };
      expect(wire.content.filter(item => item.image_url)).toEqual([{ type: 'image_url', image_url: {
        url: 'data:image/png;base64,' + input.images[1].data,
      } }]);
      expect(wire.content[0].text).toContain('чертёж №2, холст 640 × 720');
      expect(JSON.stringify(request.messages)).not.toMatch(/readDrawing|writtenRequirements/u);
      expect(request.tools).toEqual([]);
      return answer('{"doors":3}');
    });
    const seen = await perceiveDrawingCasework(input, sources, proof, roles(), context(call));
    expect(call).toHaveBeenCalledTimes(1);
    expect(seen).toMatchObject({ visualImage: 2, sources: roles(), blocks: [{ bbox: proof.bounds,
      faces: proof.leaves.map(bbox => ({ kind: 'door', bbox })) }] });
  });

  it('однократно переходит на инструмент вместо повтора перегруженного ответа и проверяет совпадение', async () => {
    const call = vi.fn<(request: ModelCall) => Promise<ProviderMessage>>().mockResolvedValueOnce(answer('{"visualImage":2}'))
      .mockImplementationOnce(async request => {
        expect(request.forceTool).toBe('furniture_perceive_casework');
        expect(request.outputValidator).toBeUndefined();
        const [instrument] = request.tools;
        expect(commandMatchesReceiptSchema(instrument, '{"doors":2}')).toBe(false);
        expect(commandMatchesReceiptSchema(instrument, '{"doors":3}')).toBe(true);
        expect(request.messages[1]).toBe(call.mock.calls[0][0].messages[1]);
        return toolAnswer(3);
      });
    await expect(perceiveDrawingCasework(input, sources, proof, roles(), context(call))).resolves.toMatchObject({ visualImage: 2 });
    expect(call).toHaveBeenCalledTimes(2);

    call.mockClear().mockResolvedValue(toolAnswer(2));
    await expect(perceiveDrawingCasework(input, sources, proof, roles(), context(call))).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    expect(call).toHaveBeenCalledTimes(2);

    call.mockClear().mockRejectedValue(modelError('PROVIDER_RATE_LIMIT', 'Квота'));
    await expect(perceiveDrawingCasework(input, sources, proof, roles(), context(call))).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMIT' });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('сохраняет полный протокол для фото, нерешённых материалов и сложной физической конструкции', () => {
    expect(compactDrawingSources(input, { ...sources, notes: sources.notes.slice(1), roles: ['appearance', 'layout', 'specification'] }, proof)).toBeUndefined();
    expect(compactDrawingSources(input, { ...sources, notes: sources.notes.slice(0, 1) }, proof)).toBeUndefined();
    expect(compactDrawingSources({ ...input, text: input.text + ' Добавь на дверях фрезерованные ручки.' }, sources, proof)).toBeUndefined();
    expect(compactDrawingSources({ ...input, modelId: 'opencode/other' }, sources, proof)).toBeUndefined();
  });
});
