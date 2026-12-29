import { setImmediate } from 'node:timers/promises';
import sharp from 'sharp';
import { beforeEach, expect, it, vi } from 'vitest';
import { renderView } from '../../studio/agent/render.js';
import { Thumbnails } from '../../studio/server/thumbnails.js';

vi.mock('../../studio/agent/render.js',()=>({renderView:vi.fn()}));

const glb=Buffer.from('test-model');
const png=await sharp({create:{width:8,height:5,channels:3,background:'#345678'}}).png().toBuffer();
const render=vi.mocked(renderView);

beforeEach(()=>{render.mockReset().mockResolvedValue(png);});

it('объединяет одновременные запросы редакции и отдаёт её WebP без повторного чтения',async()=>{
  const cache=new Thumbnails();
  const load=vi.fn(async()=>glb);
  const [a,b]=await Promise.all([cache.get('desk/1',load),cache.get('desk/1',load)]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(render).toHaveBeenCalledExactlyOnceWith(glb,'corner');
  expect(a).toEqual(b);
  expect(await sharp(a).metadata()).toMatchObject({width:192,height:150,format:'webp'});
  expect(await cache.get('desk/1',load)).toEqual(a);
  expect(load).toHaveBeenCalledTimes(1);
  await cache.get('desk/2',load);
  expect(render).toHaveBeenCalledTimes(2);
});

it('ограничивает всю работу от распаковки GLB до рендера, включая очередь разных изделий',async()=>{
  const cache=new Thumbnails();
  let active=0,peak=0;
  render.mockImplementation(async()=>{
    await setImmediate();
    active--;
    return png;
  });
  const load=vi.fn(async()=>{
    peak=Math.max(peak,++active);
    await setImmediate();
    return glb;
  });
  const batch=Array.from({length:8},(_,i)=>cache.get('item/'+i,load));
  batch.push(cache.get('item/7',load));
  await Promise.all(batch);
  expect(peak).toBeGreaterThan(0);
  expect(peak).toBeLessThanOrEqual(2);
  expect(active).toBe(0);
  expect(load).toHaveBeenCalledTimes(8);
});

it('освобождает очередь после сбоя и даёт повторить чтение отсутствующей модели',async()=>{
  const cache=new Thumbnails();
  render.mockRejectedValueOnce(new Error('Ошибка рендера'));
  const load=vi.fn(async()=>glb);
  const results=await Promise.allSettled([
    cache.get('missing',async()=>undefined),
    cache.get('broken',load),
    cache.get('broken',load),
    cache.get('other',load),
  ]);
  expect(results[0]).toEqual({status:'fulfilled',value:undefined});
  expect(results[1]).toMatchObject({status:'rejected',reason:new Error('Ошибка рендера')});
  expect(results[2]).toEqual(results[1]);
  expect(results[3]).toMatchObject({status:'fulfilled',value:expect.any(Buffer)});
  expect(await cache.get('missing',load)).toBeInstanceOf(Buffer);
  expect(await cache.get('broken',load)).toBeInstanceOf(Buffer);
  expect(render).toHaveBeenCalledTimes(4);
});

it('хранит до 96 миниатюр и вытесняет наименее востребованную по времени последнего чтения',async()=>{
  const cache=new Thumbnails();
  const load=vi.fn(async()=>glb);
  for(let i=0;i<96;i++)await cache.get(String(i),load);
  await cache.get('0',load);
  await cache.get('96',load);
  await cache.get('0',load);
  expect(load).toHaveBeenCalledTimes(97);
  await cache.get('1',load);
  expect(load).toHaveBeenCalledTimes(98);
});
