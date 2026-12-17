import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync,
  type BigIntStats,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDecorCatalog } from './decor-catalog.js';
import {materialOptions,type Material} from './spec.js';

export interface TextureAssetInfo {
  id: string;
  name: string;
  mimeType: 'image/jpeg' | 'image/png';
}

export interface TextureAsset extends TextureAssetInfo {
  bytes: Buffer;
}

interface AssetFile {
  info: TextureAssetInfo;
  path: string;
  digest: string;
}

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_DIMENSION = 4096;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const require = createRequire(import.meta.url);
const woodMeans = new Map<string,readonly number[]>();
export function woodTint(material:Material,base:Material|undefined){
  const image=material.texture?.image;
  if(image!=='oak-veneer'&&image!=='pale-oak-grain')return false;
  // При повторном импорте в сцене могут остаться только производные материалы.
  const catalog=material.baseMaterialId?materialOptions():[];
  const origin=catalog.find(m=>m.id===material.baseMaterialId)??
    catalog.find(m=>m.id===material.sourceMaterialId)??base;
  const explicit=origin&&origin.color.toLowerCase()!==material.color.toLowerCase();
  return image==='oak-veneer'&&!!material.appearanceEstimate||
    !!explicit;
}
/** Средний линейный RGB образца шпона. Считаем по тем же байтам, которые встраиваются в GLB. */
export function woodTextureMean(id:string,bytes:Buffer):readonly number[]|undefined {
  if((id!=='oak-veneer'&&id!=='pale-oak-grain')||!bytes.length||bytes.length>MAX_BYTES)return;
  const hash=sha256(bytes);
  const saved=woodMeans.get(hash);
  if(saved)return saved;
  const job=spawnSync(process.execPath,['-e',`
    const sharp=require(process.argv[1]);
    sharp(require('node:fs').readFileSync(0),{limitInputPixels:4096*4096,failOn:'warning'})
      .removeAlpha().toColourspace('srgb').raw().toBuffer().then(data=>{
        const sums=[0,0,0];
        const linear=Array.from({length:256},(_,i)=>i/255<=.04045?i/255/12.92:((i/255+.055)/1.055)**2.4);
        for(let i=0;i<data.length;i++)sums[i%3]+=linear[data[i]];
        process.stdout.write(JSON.stringify(sums.map(x=>3*x/data.length)));
      }).catch(()=>{process.exitCode=1;});
  `,require.resolve('sharp')],{input:bytes,encoding:'utf8',timeout:5000,maxBuffer:1024,windowsHide:true,stdio:['pipe','pipe','ignore']});
  if(job.status!==0)return;
  const values:unknown=JSON.parse(job.stdout);
  if(!Array.isArray(values)||values.length!==3||values.some(v=>!Number.isFinite(v)||v<=0||v>1))return;
  if(woodMeans.size>=32)woodMeans.clear();
  woodMeans.set(hash,values);
  return values;
}

// Для светлой тонировки нужна более светлая основа. Исходный образец в GLB сохраняется.
export function lightWoodTexture(bytes:Buffer,mean:readonly number[],target:readonly number[]){
  if(!bytes.length||bytes.length>MAX_BYTES||target.every(channel=>channel===1))return;
  const lift=target.map((goal,i)=>goal<=mean[i]?0:1-(1-goal)*.9/(1-mean[i]));
  const job=spawnSync(process.execPath,['-e',`
    const sharp=require(process.argv[1]);
    const lifts=JSON.parse(process.argv[2]);
    const table=lifts.map(lift=>Array.from({length:256},(_,i)=>{
      const v=i/255;
      const raw=v<=.04045?v/12.92:((v+.055)/1.055)**2.4;
      const x=raw+(1-raw)*lift;
      return Math.round(255*(x<=.0031308?12.92*x:1.055*x**(1/2.4)-.055));
    }));
    (async()=>{
      const {data,info}=await sharp(require('node:fs').readFileSync(0),{limitInputPixels:4096*4096,failOn:'warning'})
        .removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
      for(let i=0;i<data.length;i++)data[i]=table[i%3][data[i]];
      process.stdout.write(await sharp(data,{raw:info}).png().toBuffer());
    })().catch(()=>{process.exitCode=1;});
  `,require.resolve('sharp'),JSON.stringify(lift)],{input:bytes,timeout:5000,maxBuffer:MAX_BYTES,windowsHide:true,stdio:['pipe','pipe','ignore']});
  return job.status===0&&job.stdout.length?job.stdout:undefined;
}
const builtinFiles = [
  { id: 'oak-veneer', name: 'Дубовый шпон' },
  { id: 'cast-concrete', name: 'Литой бетон' },
  { id: 'pale-oak-grain', name: 'Выбеленный дуб, прямое волокно' },
  { id: 'light-travertine-grain', name: 'Светлый травертин, направленные прожилки' },
].map(({ id, name }) => ({ id, name, path: fileURLToPath(new URL('../assets/' + id + '.jpg', import.meta.url)) }));
const builtinPaths = new Set(builtinFiles.map(({ path }) => path));
const fileCache = new Map<string, { stamp: string; file?: AssetFile }>();

function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function stamp(stats: BigIntStats) {
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':');
}

function checkedStat(path: string) {
  // lstat skips symbolic links and other special files. The opened handle is checked again.
  const stats = lstatSync(path, { bigint: true });
  if (!stats.isFile() || stats.size === 0n || stats.size > BigInt(MAX_BYTES)) return undefined;
  return stats;
}

function readBounded(path: string, expected: BigIntStats): Buffer | undefined {
  let fd: number | undefined;
  try {
    const fileFlags = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK;
    fd = openSync(path, constants.O_RDONLY | fileFlags);
    const before = fstatSync(fd, { bigint: true });
    const expectedStamp = stamp(expected);
    if (!before.isFile() || stamp(before) !== expectedStamp) return undefined;
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return undefined;
      offset += count;
    }
    return stamp(fstatSync(fd, { bigint: true })) === expectedStamp ? bytes : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// The GLB builder and edit compiler are synchronous. Decode changed files once with
// the application's existing image decoder, in a bounded child process.
const decode = `
const { readFileSync } = require('node:fs');
const sharp = require(process.argv[1]);
const max = Number(process.argv[2]);
(async () => {
  const input = readFileSync(0);
  const image = sharp(input, { limitInputPixels: max * max, failOn: 'warning' });
  const { format, width, height, pages } = await image.metadata();
  if ((format !== 'png' && format !== 'jpeg') || !width || !height ||
      width > max || height > max || (pages ?? 1) !== 1) {
    process.exitCode = 1;
    return;
  }
  await image.raw().toBuffer();
  process.stdout.write(format);
})().catch(() => { process.exitCode = 1; });
`;

function validImage(bytes: Buffer, mimeType: TextureAssetInfo['mimeType']) {
  if (mimeType === 'image/png' && !bytes.subarray(0, PNG.length).equals(PNG)) return false;
  if (mimeType === 'image/jpeg' && (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255)) return false;
  const result = spawnSync(process.execPath, ['-e', decode, require.resolve('sharp'), String(MAX_DIMENSION)], {
    input: bytes, encoding: 'utf8', timeout: 5_000, maxBuffer: 1024, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  return result.status === 0 && result.stdout === (mimeType === 'image/png' ? 'png' : 'jpeg');
}

function candidate(path: string, name: string, mimeType: TextureAssetInfo['mimeType'], builtinId?: string): AssetFile | undefined {
  try {
    const stats = checkedStat(path);
    if (!stats) {
      fileCache.delete(path);
      return undefined;
    }
    const fingerprint = stamp(stats);
    const cached = fileCache.get(path);
    if (cached?.stamp === fingerprint) return cached.file;
    const bytes = readBounded(path, stats);
    if (!bytes) return undefined;
    if (!validImage(bytes, mimeType)) {
      fileCache.set(path, { stamp: fingerprint });
      return undefined;
    }
    const digest = sha256(bytes);
    const file = { path, digest, info: { id: builtinId ?? 'texture-' + digest.slice(0, 40), name, mimeType } };
    fileCache.set(path, { stamp: fingerprint, file });
    return file;
  } catch {
    return undefined;
  }
}

function externalFiles(): AssetFile[] {
  const configured = process.env.PERO_TEXTURE_DIR?.trim();
  const livePaths = new Set<string>();
  const unique = new Map<string, AssetFile>();
  if (configured) {
    try {
      const root = realpathSync(configured);
      const files = readdirSync(root, { withFileTypes: true })
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of files) {
        const match = /^([\p{L}\p{N}][\p{L}\p{N} _.-]{0,95})\.(png|jpe?g)$/iu.exec(entry.name);
        if (!entry.isFile() || !match) continue;
        const path = join(root, entry.name);
        if (builtinPaths.has(path)) continue;
        livePaths.add(path);
        const file = candidate(path, match[1].trim(), match[2].toLowerCase() === 'png' ? 'image/png' : 'image/jpeg');
        if (file && !unique.has(file.info.id)) unique.set(file.info.id, file);
      }
    } catch {
      // A missing or inaccessible optional catalog leaves the built-in textures available.
    }
  }
  for (const path of fileCache.keys())
    if (!builtinPaths.has(path) && !livePaths.has(path)) fileCache.delete(path);
  return [...unique.values()];
}

export function listTextureAssets(): TextureAssetInfo[] {
  const builtins = builtinFiles.flatMap(({ id, name, path }) => {
    const file = candidate(path, name, 'image/jpeg', id);
    return file ? [file] : [];
  });
  return [...builtins, ...externalFiles()].map(({ info }) => ({ ...info }));
}

export function getTextureAsset(id: string): TextureAsset | undefined {
  const builtin = builtinFiles.find((entry) => entry.id === id);
  const decor = !builtin && /^facade-[a-z0-9-]{1,56}$/.test(id) ? defaultDecorCatalog().find(id) : undefined;
  const decorPath = decor ? defaultDecorCatalog().texturePath(decor.id) : undefined;
  const file = builtin ? candidate(builtin.path, builtin.name, 'image/jpeg', builtin.id) :
    decor && decorPath ? candidate(decorPath, `${decor.name} ${decor.code}`, 'image/jpeg', decor.id) :
    /^texture-[a-f0-9]{40}$/.test(id) ? externalFiles().find(({ info }) => info.id === id) : undefined;
  if (!file) return undefined;
  try {
    const stats = checkedStat(file.path);
    const bytes = stats ? readBounded(file.path, stats) : undefined;
    if (bytes && sha256(bytes) === file.digest) return { ...file.info, bytes };
  } catch {
    // A replaced asset cannot be served under an older content-addressed identifier.
  }
  return undefined;
}
