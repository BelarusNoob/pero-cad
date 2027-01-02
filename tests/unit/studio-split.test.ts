import {createElement,createRef} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Split,splitSize,splitAt,splitKey} from '../../apps/frontend/src/app/ui/Split.js';

it('измеряет долю после вычета навигации и учитывает левую границу рабочей области',()=>{
  const width=1366-44;
  expect(splitSize(width).width).toBeCloseTo(width*.335);
  expect(splitAt({left:266,width:1100},706)).toBeCloseTo(.4);
  expect(splitAt({left:44,width},44+width*.43)).toBeCloseTo(.43);
});

it('ограничивает ширину чата в процентах и пикселях при перетаскивании и смене размера окна',()=>{
  expect(splitSize(1400,0).width).toBeCloseTo(378);
  expect(splitSize(1400,1).width).toBeCloseTo(756);
  expect(splitSize(781-44).width).toBe(353);
  expect(splitSize(1100,.27).width).toBe(353);
  expect(splitSize(1920,.54).width).toBe(950);
  expect(splitSize(4096).width).toBe(950);
  expect(splitAt({left:44,width:1400},0)).toBeCloseTo(.27);
  expect(splitAt({left:44,width:1400},3000)).toBeCloseTo(.54);
});

it('двигается на два процентных пункта от видимой границы и останавливается на пределах',()=>{
  expect(splitKey(1400,.335,'ArrowRight')).toBeCloseTo(.355);
  expect(splitKey(1400,.335,'ArrowLeft')).toBeCloseTo(.315);
  expect(splitKey(800,.335,'ArrowRight')).toBeCloseTo(353/800+.02);
  expect(splitKey(1400,.275,'ArrowLeft')).toBeCloseTo(.27);
  expect(splitKey(1400,.535,'ArrowRight')).toBeCloseTo(.54);
  expect(splitKey(1400,.4,'Tab')).toBeUndefined();
});

it('объявляет вертикальный разделитель с управлением с клавиатуры',()=>{
  const html=renderToStaticMarkup(createElement(Split,{area:createRef<HTMLElement>(),controls:'chat'}));
  expect(html).toContain('role="separator"');
  expect(html).toContain('aria-label="Ширина чата"');
  expect(html).toContain('aria-orientation="vertical"');
  expect(html).toContain('aria-controls="chat"');
  expect(html).toMatch(/tabindex="0"/i);
});
