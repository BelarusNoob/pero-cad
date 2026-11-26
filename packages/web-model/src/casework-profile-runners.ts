import { modelError, type Module } from './spec.js';

type Runner = NonNullable<NonNullable<Module['drawerBox']>['runner']>;
export type ProfiledRunnerOrder = { family: Runner['family']; length?: number; travel?: number };

const guide = /направляющ\p{L}*|\b(?:runners?|drawer\s+slides?)\b/iu;
const brand = /(?<!\p{L})blum(?!\p{L})/iu;
const dimensions = String.raw`\s*[:=—–-]?\s*(\d+(?:[.,]\d+)?)\s*(мм|см|mm|cm)(?!\p{L})`;

function invalid(text:string):never { throw modelError('MODEL_INVALID',text); }

function distinctLength(records:readonly string[], pattern:RegExp, label:string) {
  const found=new Set(records.flatMap(text=>[...text.matchAll(pattern)]
    .map(([,amount,unit])=>Number(amount.replace(',','.'))*(/^(?:см|cm)$/iu.test(unit)?10:1))));
  if(found.size>1)return invalid('В задании указаны разные '+label+'. Уточните значение для этих направляющих BLUM.');
  return [...found][0];
}

/** Signed lengths and load requirements take precedence over the size of an inferred drawer box. */
export function readProfiledRunnerOrder(authored:string):ProfiledRunnerOrder|undefined {
  const records=authored.split(/[;!?\n]/u).filter(line=>!/^\s*(?:без\s+направляющих|направляющие\s+не\s+нужны)/iu.test(line));
  const rails=records.filter(line=>guide.test(line));
  const blum=rails.filter(line=>brand.test(line));
  if(!blum.length)return;
  const series=new Set(blum.flatMap(line=>[...line.matchAll(/\bblum\s*[:–—-]?\s*(tandem|movento|тандем|мовенто)(?!\p{L})/giu)]
    .map(([,name])=>/movento|мовенто/iu.test(name)?'blum-movento' as const:'blum-tandem' as const)));
  if(series.size>1)return invalid('В задании указаны разные серии направляющих BLUM. Уточните серию для этих ящиков.');
  const sameHardware=rails.filter(line=>!/(?:boyard|hettich)/iu.test(line)||brand.test(line));
  const length=distinctLength(sameHardware,new RegExp(String.raw`(?:длин\p{L}*(?:\s+(?:профил\p{L}*|направляющ\p{L}*))?|номинал\p{L}*|\blength|\bblum(?:\s+(?:tandem|movento|тандем|мовенто))?)`+dimensions,'giu'),
    'длины');
  const travel=distinctLength(records.filter(line=>guide.test(line)||/ящик|\bdrawer/iu.test(line)),
    new RegExp(String.raw`(?:ход(?:\s+(?:ящик\p{L}*|направляющ\p{L}*))?|выдвижение|\btravel)`+dimensions,'giu'),'величины хода');
  if(length!==undefined&&(length<180||length>900)||travel!==undefined&&(travel<=0||travel>900||length!==undefined&&travel>length))
    return invalid('Проверьте номинальную длину и требуемый ход направляющих BLUM. Эти значения не согласуются.');
  const rated=records.filter(line=>guide.test(line)||/(?:нагрузк\p{L}*|грузопод[ъь][её]мност\p{L}*|\bload\b)[^.!?\n]{0,28}(?:ящик|\bdrawers?\b)/iu.test(line));
  if(rated.some(line=>/(?:нагрузк\p{L}*|грузопод[ъь][её]мност\p{L}*|\bload\b)[^.!?\n]{0,55}\d+(?:[.,]\d+)?\s*(?:кг|kg)(?!\p{L})/iu.test(line)))
    return invalid('Для заданной нагрузки приложите монтажную карточку направляющих BLUM с допустимой нагрузкой и длиной.');
  return {family:[...series][0]??'generic',length,travel};
}

export function profiledRunnerLengths(order:ProfiledRunnerOrder, available:number, preferred:number) {
  if(order.length!==undefined)return order.length<=available+.01?[order.length]:[];
  const maximum=Math.min(900,available,Math.max(180,preferred));
  const first=Math.floor(maximum/50)*50;
  const last=Math.floor(maximum);
  const standard=Array.from({length:Math.max(0,Math.floor((first-200)/50)+1)},(_,i)=>first-i*50);
  return (last>=180&&last<200?[last]:standard).filter(length=>order.travel===undefined||length>=order.travel);
}

export function profiledRunnerNote(quantity:number) {
  const noun=quantity%10===1&&quantity%100!==11?'комплект':
    quantity%10>=2&&quantity%10<=4&&!(quantity%100>=12&&quantity%100<=14)?'комплекта':'комплектов';
  return 'По ТЗ — '+quantity+' '+noun+' направляющих BLUM. В модели показаны монтажные профили. Артикул и присадку согласуют отдельно.';
}
