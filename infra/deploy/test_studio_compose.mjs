import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {withStudio} from './studio-compose.mjs';
const file=readFileSync(new URL('./staging.compose.yaml',import.meta.url),'utf8');
const image='sha256:'+'1'.repeat(64);

test('подключает расчёт только к staging, без доступа к Docker, ключам ИИ и сети из ВМ',()=>{
  const text=withStudio(file,image);
  assert.match(text,/PERO_STUDIO_ENABLED: "1"/);
  assert.ok(text.includes('./studio-315/designs:/run/pero-designs:ro'));
  assert.ok(text.includes('command: ["node", "--import", "tsx", "studio/server/staging.ts"]'));
  assert.doesNotMatch(text,/docker\.sock|privileged:/);
  const vm=text.split('  studio-vm:\n')[1].split('  studio-worker:\n')[0];
  assert.ok(vm.includes(image));
  assert.match(vm,/user: "65532:65532"/);
  assert.match(text.split('  studio-worker:\n')[1],/group_add: \["65532"\]/);
  assert.match(vm,/network_mode: none/);
  assert.doesNotMatch(vm,/env_file|secrets|cadobjects|:ro|ports:/);
  assert.throws(()=>withStudio(text,image));
  assert.throws(()=>withStudio(file,'latest'));
  assert.throws(()=>withStudio(readFileSync(new URL('./compose.yaml',import.meta.url),'utf8'),image));
});
