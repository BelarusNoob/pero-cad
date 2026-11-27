import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { repairAppearanceOnOriginal } from '../src/fast-appearance-repair.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { ProviderMessage } from '../src/go.js';
import type { StepContext } from '../src/model-steps.js';

const previous: FastPerception = {
  visualImage: 2,
  sources: [{ image: 1, role: 'drawing' }, { image: 2, role: 'appearance' }],
  blocks: [
    { id: 'left', name: 'Левая часть', kind: 'composition', bbox: [45, 150, 360, 950],
      dimensions: { widthMm: 1650, heightMm: 2400, depthMm: 400, sourceImage: 1 },
      faces: [{ kind: 'mirror', bbox: [60, 250, 155, 905] }] },
    { id: 'right', kind: 'cabinet', bbox: [535, 150, 950, 950],
      dimensions: { widthMm: 2160, heightMm: 2400, depthMm: 460, sourceImage: 1 }, faces: [] },
  ],
  accessories: [{ id: 'shelf', parentId: 'left', kind: 'shelf', bbox: [175, 250, 348, 268], depthMm: 250, thicknessMm: 30 }],
  finishes: { body: 'ЛДСП' }, inventory: { shelves: 3 },
};

const reply = () => ({ visualImage: 1, coordinates: 'normalized-1000', blocks: [
  { id: 'right', kind: 'cabinet', bbox: [536, 149, 949, 932], faces: [{ kind: 'door', bbox: [537, 151, 948, 243], count: 4, repeat: 'x' }] },
  { id: 'left', kind: 'composition', bbox: [46, 149, 363, 932], faces: [{ kind: 'door', bbox: [60, 250, 155, 898] }] },
], accessories: [{ id: 'shelf', parentId: 'left', kind: 'shelf', bbox: [177, 252, 348, 269] }] });
const response = (value: unknown): ProviderMessage => ({ role: 'assistant', content: JSON.stringify(value) });

async function originals() {
  const drawing = await sharp({ create: { width: 90, height: 110, channels: 3, background: 'white' } }).png().toBuffer();
  const target = await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#aea599' } }).jpeg().toBuffer();
  return { images: [
    { mimeType: 'image/png' as const, data: drawing.toString('base64') },
    { mimeType: 'image/jpeg' as const, data: target.toString('base64') },
  ] };
}

describe('Уточнение разметки исходного холста', () => {
  it('посылает только JPEG №2 как локальный №1 и сохраняет исходные номера и глубины без повторного масштабирования', async () => {
    const input = await originals();
    const call = vi.fn<StepContext['call']>(async request => {
      const answer = response(reply());
      expect(request.outputValidator?.validate(answer)).toBe(true);
      return answer;
    });
    const snapshot = structuredClone(previous);
    const result = await repairAppearanceOnOriginal(input, { width: 1280, height: 720 }, { session: 'ref', deadline: Infinity, call },
      [], previous, 'Исправь верхний ряд.');
    expect(call).toHaveBeenCalledTimes(1);
    const [request, stage, policy] = call.mock.calls[0];
    expect(stage).toBe('reference');
    expect(policy).toBe('split');
    expect(request).toMatchObject({ retryConnection: false, outputValidator: { operation: 'furniture_perceive_casework' } });
    expect((request.messages[0] as { content: string }).content).toContain('coordinates="normalized-1000"');
    const sent = (request.messages[1] as { content: Array<{ type: string; text?: string }> }).content;
    expect(sent.slice(1)).toEqual([{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + input.images[1].data } }]);
    expect(sent[0].text).toContain('Приложенный кадр №1 — исходное изображение №2');
    const anchor = JSON.parse(sent[0].text!.split('Предыдущие видимые поля:\n')[1]);
    expect(anchor.canvas).toEqual({ visualImage: 1, sourceImage: 2, coordinates: 'normalized-1000', pixels: { width: 1280, height: 720 } });
    expect(anchor.blocks[0].bbox).toEqual(previous.blocks[0].bbox);
    expect(result.visualImage).toBe(2);
    expect(result.sources).toEqual(snapshot.sources);
    expect(result.blocks.map(block => block.id)).toEqual(['left', 'right']);
    expect(result.blocks.map(block => block.dimensions)).toEqual(snapshot.blocks.map(block => block.dimensions));
    expect(result.blocks[1].bbox).toEqual([536, 149, 949, 932]);
    expect(result.blocks[1].faces[0]).toMatchObject({ kind: 'door', count: 4 });
    expect(result.accessories[0]).toMatchObject({ bbox: [177, 252, 348, 269], depthMm: 250, thicknessMm: 30 });
    expect(result.finishes).toEqual(snapshot.finishes);
    expect(result.inventory).toEqual(snapshot.inventory);
    expect(previous).toEqual(snapshot);
  });

  it.each([
    { ...reply(), coordinates: 'pixels' }, { ...reply(), coordinates: undefined }, { ...reply(), visualImage: 2 },
    { ...reply(), blocks: reply().blocks.map(block => ({ ...block, bbox: [0, 10, 1100, 720] })) },
    { ...reply(), accessories: [] },
  ])('отклоняет неоднозначную шкалу и потерю доказанного размера без дополнительного вызова', async invalid => {
    const input = await originals();
    const call = vi.fn<StepContext['call']>(async () => response(invalid));
    await expect(repairAppearanceOnOriginal(input, { width: 1280, height: 720 }, { session: 'ref', deadline: Infinity, call },
      [], previous, 'Уточни верхние створки.')).rejects.toMatchObject({ code: 'MODEL_INVALID' });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('при частичном ответе сохраняет связанные и подписанные детали других корпусов',async()=>{
    const data=reply();
    const call=vi.fn<StepContext['call']>(async()=>response({...data,partial:true,blocks:[data.blocks[0]],accessories:[]}));
    const result=await repairAppearanceOnOriginal(await originals(),{width:1280,height:720},{session:'ref',deadline:Infinity,call},
      [],previous,'Уточни только верх правого корпуса.');
    expect(result.blocks[0]).toEqual(previous.blocks[0]);
    expect(result.accessories).toEqual(previous.accessories);
    expect(result.blocks[1].faces[0]).toMatchObject({kind:'door',count:4});
  });

  it('сохраняет привязанное лицевое поле при объекте в необязательном пояснении', async () => {
    const data = reply();
    const block = data.blocks[0];
    const faces = [...block.faces, { kind: 'fixed', bbox: [536, 899, 949, 932], basis: { support: 'plinth' } }];
    const result = await repairAppearanceOnOriginal(await originals(), { width: 1280, height: 720 }, {
      session: 'ref', deadline: Infinity,
      call: async request => {
        const answer = response({ ...data, partial: true, blocks: [{ ...block, faces }], accessories: [] });
        expect(request.outputValidator?.validate(answer)).toBe(true);
        return answer;
      },
    }, [], previous, 'Уточни лицевые поля правого корпуса.');
    expect(result.blocks[1].faces[1]).toMatchObject({ kind: 'fixed', bbox: [536, 899, 949, 932] });
    expect(result.blocks[1].mounting).toBeUndefined();
    expect(result.accessories).toEqual(previous.accessories);
  });

  it('при уточнении нижнего ряда одного блока сохраняет его верхние двери, ручку и габарит',async()=>{
    const base=structuredClone(previous);
    const block=base.blocks[1];
    block.faces=[{kind:'door',bbox:[550,165,910,712],pull:{kind:'bar',bbox:[880,380,890,640]}},
      {kind:'fixed',bbox:[550,716,910,897]}];
    const correction={visualImage:1,coordinates:'normalized-1000',partial:true,blocks:[{id:block.id,kind:block.kind,
      bbox:[536,154,944,918],faces:[{kind:'drawer',bbox:[550,716,910,805]},{kind:'drawer',bbox:[550,805,910,897]}]}],accessories:[]};
    const call=vi.fn<StepContext['call']>(async()=>response(correction));
    const result=await repairAppearanceOnOriginal(await originals(),{width:1280,height:720},{session:'ref',deadline:Infinity,call},
      [],base,'Уточни только нижние фасады.');
    expect(result.blocks[1].bbox).toEqual(block.bbox);
    expect(result.blocks[1].faces).toEqual([block.faces[0],...correction.blocks[0].faces]);
  });

  it('привязывает реечную панель, размеченную как блок, и сохраняет указанные за ней дочерние элементы',async()=>{
    const answer={visualImage:1,coordinates:'normalized-1000',partial:true,blocks:[{id:'new-slat',kind:'panel',bbox:[172,160,350,760],
      faces:[{kind:'fixed',bbox:[172,160,350,760],note:'Панель с вертикальными рейками'}]}],
      accessories:[{id:'rail',parentId:'new-slat',kind:'hook-rail',count:4,bbox:[177,302,339,337]}]};
    const call=vi.fn<StepContext['call']>(async()=>response(answer));
    const result=await repairAppearanceOnOriginal(await originals(),{width:1280,height:720},{session:'ref',deadline:Infinity,call},
      [],previous,'Уточни реечную панель и крючки.');
    expect(result.blocks).toEqual(previous.blocks);
    expect(result.accessories).toContainEqual({id:'new-slat',parentId:'left',kind:'slats',bbox:[172,160,350,760]});
    expect(result.accessories.find(item=>item.id==='rail')).toMatchObject({kind:'hooks',parentId:'new-slat',count:4});
  });
});
