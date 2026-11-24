import { lookup } from 'node:dns/promises';

const id = 'glm-5.3-flash';
const base = 'https://opencode.ai/inference/go/v1/';
const key = process.env.OPENCODE_GO_API_KEY;
if (!key) throw Error('OpenCode server key is missing in the web container.');
const address = await lookup('opencode.ai');
async function get(path, authenticated = false) {
  const headers = { 'User-Agent': 'pero-cad-release/1.0' };
  if (authenticated) headers.Authorization = 'Bearer ' + key;
  const res = await fetch(base + path, {headers, redirect:'error', signal:AbortSignal.timeout(25000)});
  if (!res.ok) throw Error('OpenCode '+path+' returned HTTP '+res.status);
  return res.json();
}
const [usage, catalog] = await Promise.all([get('usage', true), get('models')]);
const quotas = Object.fromEntries(Object.entries(usage.usage ?? {}).map(([name,meter])=>[name,meter.status]));
const model = catalog.data?.find(m => m.id === id);
if (!['rolling','weekly','monthly'].every(m => quotas[m] === 'ok')) throw Error('OpenCode allowance is unavailable.');
if (!['image/jpeg','image/png'].every(type => model?.modalities?.input?.includes(type))) throw Error('GLM vision model unavailable.');
console.log(JSON.stringify({source:'production-web',dnsFamily:address.family,tls:true,model:id,limits:model.limit,quotas}));
