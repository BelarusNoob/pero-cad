import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

// Два настоящих интерфейса с управляемыми ответами. Для проверки не нужны проекты и ключи.
const root = fileURLToPath(new URL('../../../apps/web/', import.meta.url));
const fixture = `
import { createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PlannerAiPanel } from './PlannerAiPanel';
import { Chat } from './Chat';
import { PeroAppearanceProvider } from './appearance';
import '@mantine/core/styles.css';
import './styles.css';
import './mantine-shell.css';
const questions = [
  { question: 'Как открывать шкаф?', options: [
    { label: 'Две распашные двери', description: 'Обе секции можно открыть одновременно.', recommended: true },
    { label: 'Раздвижные двери', description: 'Перед шкафом не требуется место для открывания.' },
  ] },
  { question: 'Какой отступ оставить от стены?', unit: 'mm' },
];
const idle = () => {};
const message = 'Уточните открывание и отступ.';
const project = {id:'p', name:'Шкаф', status:'clarify', revisions:[], messages:[{id:'a', role:'assistant', text:message, questions}]};
function Fixture() {
  const [calls, setCalls] = useState(() => JSON.parse(sessionStorage.getItem('test-calls') || '[]'));
  const [proposal, preview] = useState();
  function record(text) {
    sessionStorage.setItem('test-calls', JSON.stringify([...calls,text]));
    setCalls([...calls,text]);
  }
  return h(PeroAppearanceProvider, null, h('output', {hidden: true}, JSON.stringify(calls)),
    location.search === '?chat' ?
    h(Chat, { project, readOnly:false, accountBusy:false, onSend: async s => record(s.text) }) :
    h(PlannerAiPanel, { baseRevisionId:'r', proposal, onPreview:preview, onApply:idle, onClose:idle,
      request: async (instruction,signal) => {
        if(location.search==='?pending'){
          const item={kind:'proposal',baseRevisionId:'r',expiresAt:new Date(Date.now()+60000).toISOString()};
          record(instruction);
          if(!calls.length)return {...item,id:'waiting',summary:['Черновик изделия'],
            pendingQuestion:{kind:'clarify',message:'Уточните размер',questions:[questions[1]]}};
          signal.addEventListener('abort',()=>{document.body.dataset.cancelled='yes'});
          await new Promise(resolve=>{window.finishProposal=resolve});
          return {...item,id:'late',summary:['Просроченный ответ']};
        }
        if (calls.length && !sessionStorage.getItem('test-retry')) {
          sessionStorage.setItem('test-retry', '1');
          throw new Error('Сеть недоступна');
        }
        record(instruction);
        return calls.length ? {kind:'proposal', baseRevisionId:'r', id:'proposed',
          expiresAt:new Date(Date.now()+60000).toISOString(), summary:['Разместить шкаф']} :
          {kind:'clarify', baseRevisionId:'r', message, questions};
      }}));
}
createRoot(document.getElementById('root')).render(h(Fixture));
`;
const server = await createServer({ root, configFile: false, logLevel: 'error',
  server: { host: '127.0.0.1', port: 0 }, plugins: [{
    name: 'clarification-fixture',
    load(id) { if (id.endsWith('/src/main.tsx')) return fixture; },
  }] });
await server.listen();
const browser = await chromium.launch({ executablePath: process.env.PERO_ACCEPTANCE_CHROME });
try {
  const pending=await browser.newPage({viewport:{width:1280,height:800}});
  pending.setDefaultTimeout(7500);
  await pending.goto(server.resolvedUrls.local[0]+'?pending');
  const button=name=>pending.getByRole('button',{name,exact:true});
  await pending.getByLabel('Команда для ИИ').fill('Изменить полку');
  await button('Получить предложение').click();
  await pending.getByRole('dialog').getByRole('textbox').fill('44');
  assert.equal(await button('Применить предложение').count(),0);
  await button('Ответить').click();
  await pending.waitForFunction(()=>!!window.finishProposal);
  await button('Отменить предложение').click();
  const aborted=await pending.evaluate(()=>{window.finishProposal();return document.body.dataset.cancelled});
  assert.equal(aborted,'yes');
  await pending.locator('[data-ai-state="idle"]').waitFor();
  assert.equal(await button('Применить предложение').count(),0);
  await pending.reload();
  await pending.getByLabel('Команда для ИИ').waitFor();
  assert.equal(await button('Ответить на вопросы').count(),0);
  assert.equal(await pending.getByRole('dialog').count(),0);
  await pending.close();
  console.log('PASS cancel pending preview');
  for (const [width, height, theme, chat] of [[1280,800,'light',false], [320,568,'dark',false], [390,844,'light',true]]) {
    const page = await browser.newPage({ viewport: {width,height} });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
    await page.addInitScript(scheme => localStorage.setItem('pero-theme', scheme), theme);
    await page.route('**/api/web/models', route => route.fulfill({ status:404, json:{} }));
    await page.goto(server.resolvedUrls.local[0] + (chat ? '?chat' : ''));
    const button = name => page.getByRole('button', { name, exact:true });
    const dialog = page.getByRole('dialog');
    const custom = dialog.getByRole('textbox', { name:'Свой ответ' });
    const calls = async () => JSON.parse(await page.locator('output').textContent());
    if (!chat) {
      await page.getByLabel('Команда для ИИ').fill('Добавь шкаф');
      await button('Получить предложение').click();
    }
    await dialog.getByText('Как открывать шкаф?').waitFor();
    assert.ok(await button('Далее').isDisabled());
    await dialog.getByText('Две распашные двери').click();
    if (process.env.PERO_QUESTION_PREVIEW) await page.screenshot({path: process.env.PERO_QUESTION_PREVIEW + '/' + width + '.png'});
    await button('Далее').click();
    const mm = dialog.getByRole('textbox', { name:'Размер, мм' });
    await mm.fill('сто');
    assert.ok(await button('Ответить').isDisabled());
    await mm.fill('35,5');
    await button('Назад').click();
    assert.ok(await dialog.getByRole('radio').first().isChecked());
    await custom.fill('Одна створка с петлями слева');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    await page.reload();
    await button('Ответить на вопросы').click();
    assert.equal(await custom.inputValue(), 'Одна створка с петлями слева');
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await button('Далее').click();
    assert.equal(await mm.inputValue(), '35,5');
    assert.equal((await calls()).length, chat ? 0 : 1);
    await button('Ответить').click();
    await dialog.waitFor({state:'hidden'});
    if (!chat) {
      await page.getByRole('alert').waitFor();
      await page.reload();
      await button('Ответить на вопросы').click();
      assert.equal(await mm.inputValue(), '35,5');
      await button('Ответить').click();
    }
    if (!chat) await button('Применить предложение').waitFor();
    const sent = await calls();
    assert.equal(sent.length, chat ? 1 : 2);
    if (!chat) assert.ok(sent.at(-1).startsWith('Добавь шкаф'));
    assert.match(sent.at(-1), /Одна створка с петлями слева.*35,5 мм/s);
    assert.doesNotMatch(sent.at(-1), /распашные двери/);
    assert.deepEqual(errors, []);
    await page.close();
    console.log('PASS', { width, height, theme, chat });
  }
} finally {
  await browser.close();
  await server.close();
}
