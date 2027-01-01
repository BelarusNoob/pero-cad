import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {withStudio} from './studio-compose.mjs';
const file=readFileSync(new URL('./staging.compose.yaml',import.meta.url),'utf8');
const image='sha256:'+'1'.repeat(64);

test('подключает расчёт к staging, без доступа к Docker, ключам ИИ и сети из ВМ',()=>{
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

test('явно подключает основной сайт и его закрытую библиотеку, не меняет службы и адреса',()=>{
  const base=readFileSync(new URL('./compose.yaml',import.meta.url),'utf8').replaceAll('\r','');
  const prod=withStudio(base,image,'production');
  assert.match(prod,/^name: pero-cad\nservices:/);
  assert.match(prod,/PERO_STUDIO_ENABLED: "1"/);
  assert.match(prod,/studio-361\/designs:\/run\/pero-designs:ro/);
  assert.ok(prod.includes('./studio-361/run:/run/pero:ro'));
  assert.ok(prod.includes('./secrets/studio.env'));
  assert.ok(prod.includes('10.203.0.115:8787:8787'));
  assert.equal(prod.split('volumes:\n  cadobjects:').length,2);
  assert.doesNotMatch(prod,/studio-315|cad-staging|docker\.sock|privileged:/);
  assert.doesNotMatch(prod.split('  studio-worker:\n')[1],/secrets\/web.env/);
  assert.throws(()=>withStudio(file,image,'production'));
  assert.throws(()=>withStudio(prod,image,'production'));
  assert.throws(()=>withStudio(base,image,'other'));
});
