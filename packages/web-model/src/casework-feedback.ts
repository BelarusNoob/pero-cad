const handle = /руч(?:к\p{L}*|ек)|захват|зацеп|выемк|профиль[^.!?]{0,24}пальц|finger[- ]?(?:grip|pull)/iu;
const corner = /(?:скругл|закругл|округл|радиус|radius|rounded\s+corner)/iu;
const reference = /референс|фото|снимк|изображен|образец|reference|photo/iu;
const editVerbs = /(?:исправ|передел|измен|сдела|увелич|уменьш|доработ|нужн|должн|хоч[уеи]|надо|не\s+похож|неверн|невозможн)/iu;
const drawer = /ящик|drawer/iu;

type FaceKind = 'door' | 'drawer' | 'flap' | 'fixed' | 'open';
type Position = { x?: 'left' | 'right'; y?: 'top' | 'bottom' };
export type CaseworkFeatureAddress = { position: Position; face?: 'door'|'drawer'; single?: true; ambiguous?: true };
export type CaseworkTopologyFeedback = {
  fronts: { from: FaceKind; to: FaceKind; count?: number; position: Position; replaceOverhang?: true }[];
  fixtures: { from: 'hooks'; to: 'light'; count?: number; position: Position }[];
  shoe: boolean;
  unhandled?: string[];
  pullAddress?: CaseworkFeatureAddress;
  shoeAddress?: CaseworkFeatureAddress;
};

const nouns = {
  drawer: /ящик\p{L}*|\bdrawers?\b/iu,
  flap: /откидн\p{L}*\s+(?:фасад|створк|двер)|\bflaps?\b/iu,
  door: /двер\p{L}*|створк\p{L}*|\bdoors?\b/iu,
  fixed: /(?:глух|неподвиж|фиксирован|декоратив)\p{L}*\s+(?:панел|фасад|полос)|\bfixed\s+(?:panel|front)/iu,
  open: /(?:открыт\p{L}*|без\s+двер\p{L}*)\s+(?:отсек|ниш|полк|секци|про[её]м)|\bopen\s+(?:bay|section)/iu,
  hooks: /крюч\p{L}*|вешал\p{L}*|\bhooks?\b/iu,
  light: /светильн\p{L}*|ламп\p{L}*|(?:встроенн|врезн|вмонтирован)\p{L}*\s+подсвет|\b(?:lights?|lamps?)\b/iu,
} satisfies Record<FaceKind | 'hooks' | 'light', RegExp>;
const numbers: Record<string, number> = { один:1, одна:1, одну:1, два:2, две:2, три:3, четыре:4, пять:5, шесть:6, семь:7, восемь:8, девять:9, десять:10 };
const firstKind = (text: string) => (Object.entries(nouns) as [keyof typeof nouns, RegExp][])
  .map(([kind, pattern]) => ({kind, match: pattern.exec(text)})).filter(row => row.match)
  .sort((a,b) => a.match!.index - b.match!.index || b.match![0].length - a.match![0].length)[0];
const footwear = /обувниц|(?:полк\p{L}*|отсек\p{L}*)\s+(?:для\s+)?обув|обувн\p{L}*\s+(?:полк|отсек)|shoe\s+(?:shelf|bay)/iu;
const shelf = /полк\p{L}*|полок|\bshel(?:f|ves)\b/iu;

function featureAddress(clauses: string[], feature: RegExp): CaseworkFeatureAddress | undefined {
  const relevant=clauses.filter(clause=>feature.test(clause)&&!/^\s*(?:сохран|остав|не\s+(?:меняй|трогай))/u.test(clause));
  const addresses=relevant.flatMap(clause=>{
    const left=/слева|лев\p{L}*\s+(?:(?:верхн|нижн)\p{L}*\s+)?(?:секци|отсек|зон|двер|створк|ящик|крыл|полк|шкаф|модул|блок)/u.test(clause);
    const right=/справа|прав\p{L}*\s+(?:(?:верхн|нижн)\p{L}*\s+)?(?:секци|отсек|зон|двер|створк|ящик|крыл|полк|шкаф|модул|блок)/u.test(clause);
    const top=/наверху|вверху|свер[хз]у|верхн\p{L}*\s+(?:(?:лев|прав)\p{L}*\s+)?(?:секци|отсек|зон|двер|створк|ящик|полк|шкаф|модул|блок)/u.test(clause);
    const bottom=/внизу|снизу|нижн\p{L}*\s+(?:(?:лев|прав)\p{L}*\s+)?(?:секци|отсек|зон|двер|створк|ящик|полк|шкаф|модул|блок)/u.test(clause);
    const single=/(?:только|лишь)\s+(?:у\s+|на\s+|для\s+)?(?:одн\p{L}*\s+|1\s+)|у\s+одн\p{L}*\s+(?:двер|створк|ящик)|(?:лев|прав)\p{L}*\s+(?:дверц[еы]|створк[еи]|ящик[ае])(?!\p{L})/u.test(clause);
    const index=/номер\p{L}*\s*\d|№\s*\d|\bid\s*[:=]|(?:перв|втор|трет|четверт|средн)\p{L}*\s+(?:(?:лев|прав|верхн|нижн)\p{L}*\s+)?(?:секци|отсек|двер|створк|ящик|полк)/u.test(clause);
    const exact=/(?:только|лишь)\s+(?:у|на|в)\s+/u.test(clause);
    if(!left&&!right&&!top&&!bottom&&!single&&!exact&&!index)return [];
    const position:Position={...(left!==right&&{x:left?'left':'right'}),...(top!==bottom&&{y:top?'top':'bottom'})};
    const drawerOnly=nouns.drawer.test(clause)&&!nouns.door.test(clause), doorOnly=nouns.door.test(clause)&&!nouns.drawer.test(clause);
    const address:CaseworkFeatureAddress={position,...(drawerOnly||doorOnly?{face:drawerOnly?'drawer':'door'}:{}),
      ...(single||(left||right)&&(top||bottom)?{single:true}:{}),
      ...(left&&right||top&&bottom||index||exact&&!position.x&&!position.y&&!single?{ambiguous:true}:{})};
    return [address];
  });
  const [first,...rest]=addresses;
  if(!first)return;
  return addresses.length!==relevant.length||rest.some(address=>JSON.stringify(address)!==JSON.stringify(first))?{position:{},ambiguous:true}:first;
}

/** Read positive replacements. A quantity describing the previous revision is attached to its source role. */
export function readCaseworkTopologyFeedback(text: string): CaseworkTopologyFeedback {
  const fronts: CaseworkTopologyFeedback['fronts'] = [], fixtures: CaseworkTopologyFeedback['fixtures'] = [];
  const normalized = text.normalize('NFKC').toLowerCase().replaceAll('ё','е');
  const operation = /(?:добавь|убери|перенеси|сдвинь|замени|поменяй|перекрас|выкрась|просверл|высверл|выреж|поверни|переделай|измени|расширь|сузь|углуби|укороти|обрежь)/iu;
  const paragraphs = normalized.split(/[;!?\n]+|\.(?!\d)|(?:,\s*|\s+)и\s+(?=(?:добавь|убери|перенеси|сдвинь|замени|поменяй|перекрас|просверл|высверл|выреж|поверни|переделай|измени))/u);
  const handled = new Set<string>();
  for (const clause of paragraphs) {
    if (/^(?:\s*)(?:сохран|не\s+(?:меняй|заменяй|трогай))\p{L}*/u.test(clause)) continue;
    const replacement = /(?:^|\s)замени(?:те)?\s+(.+?)\s+на\s+(.+)$/u.exec(clause) ??
      /(?:^|\s)вместо\s+(.+?)\s+(?:поставь|установи|сделай)\p{L}*\s+(.+)$/u.exec(clause);
    let parts = replacement ? replacement.slice(1) : clause.split(/\s+(?:это\s+(?:на\s+самом\s+деле\s+)?|на\s+самом\s+деле\s+|долж(?:ен|на|ны|но)\s+быть\s+|хотя\s+там\s+|а\s+там\s+|замени\p{L}*\s+на\s+|(?:сдела|передела)\p{L}*\s+в\s+)/u);
    if (parts.length === 1) {
      const instead = clause.split(/\s+вместо\s+/u);
      if (instead.length === 2) parts = [instead[1], instead[0]];
      else if (/(?:полноценн|отдельн|закрыт)\p{L}*\s+(?:отделен|отсек|секци)\p{L}*\s+с\s+(?:двер|створк)/u.test(clause)) parts = ['', clause];
    }
    if (parts.length !== 2 || /^\s*не\s/u.test(parts[1])) continue;
    const [old, desired] = parts;
    const to = firstKind(desired)?.kind;
    const from = firstKind(old)?.kind ?? (to === 'door' && (/отделен|отсек|секци/u.test(desired) || /вверху|свер[хз]у|верхн|справа|слева/u.test(old)) ? 'open' : undefined);
    if (!from || !to || from === to) continue;
    const position: Position = {
      ...(/справа|прав\p{L}*\s+(?:сторон|секци|отсек|створк)|\bright\b/u.test(clause) ? {x:'right' as const} :
        /слева|лев\p{L}*\s+(?:сторон|секци|отсек|створк)|\bleft\b/u.test(clause) ? {x:'left' as const} : {}),
      ...(/свер[хз]у|вверху|верхн\p{L}*|навис\p{L}*|\bupper\b/u.test(clause) ? {y:'top' as const} : /снизу|внизу|нижн\p{L}*|\blower\b/u.test(clause) ? {y:'bottom' as const} : {}),
    };
    const quantity = (fragment: string) => {
      const noun = firstKind(fragment)?.match;
      if (!noun) return;
      const named = new RegExp(`(?:^|\\s)(\\d{1,2}|${Object.keys(numbers).join('|')})\\s+(?:[\\p{L}-]+\\s+){0,2}$`, 'u').exec(fragment.slice(0,noun.index));
      if (!named) return;
      const count = numbers[named[1]] ?? Number(named[1]);
      return count > 0 && count <= 60 ? count : undefined;
    };
    const count = quantity(old) ?? quantity(desired);
    if (from === 'hooks' && to === 'light') {fixtures.push({ from, to, count, position });handled.add(clause);}
    else if (from !== 'hooks' && from !== 'light' && to !== 'hooks' && to !== 'light') {
      const replaceOverhang=from==='open'&&to==='door'&&/навис|козыр[её]к|козырьк/u.test(old)&&!/остав|сохран|не\s+убира/u.test(old);
      fronts.push({ from, to, count, position, ...(replaceOverhang&&{replaceOverhang:true}) });handled.add(clause);
    }
  }
  const shoe = footwear.test(normalized) && /(?:референс|фот|не\s+соответств|неверн|исправ|передела|поменя|должн)/iu.test(normalized);
  const otherFeature = /материал|(?:поменя|измени|замени)\p{L}*\s+(?:цвет|декор)|выкрас|перекрас|просверл|высверл|врез\p{L}*\s+отверст|размер\p{L}*\s+корпус|(?:ширин|высот|глубин)\p{L}*\s+(?:корпус|шкаф|издели)|радиус|подвес|цокол|карман\p{L}*\s+глубин/iu;
  const unhandled=paragraphs.filter(clause=>{
    const requested=clause.trim();
    if(handled.has(clause)||!requested||/^(?:сохран|остав|не\s+(?:меняй|трогай|заменяй))/u.test(requested))return false;
    if(otherFeature.test(requested)&&operation.test(requested))return true;
    if(footwear.test(requested)&&/убер|удал|перенес|укорот|удлин|расшир|суз|выреж/iu.test(requested))return true;
    if(!operation.test(requested))return false;
    return !(footwear.test(requested)||handle.test(requested)&&reference.test(requested));
  }).map(clause=>clause.trim().slice(0,160));
  const pullAddress=featureAddress(paragraphs,handle),shoeAddress=featureAddress(paragraphs,shoe?footwear:shelf);
  for(const clause of paragraphs.filter(clause=>shelf.test(clause)&&!footwear.test(clause)&&
    /исправ|поправ|передел|измен|поменя|убер|сдвин|передвин|замени/iu.test(clause)&&featureAddress([clause],shelf))){
    const detail=clause.trim().slice(0,160);
    if(!unhandled.includes(detail))unhandled.push(detail);
  }
  return { fronts, fixtures, shoe, ...(unhandled.length&&{unhandled}),...(pullAddress&&{pullAddress}),...(shoeAddress&&{shoeAddress}) };
}

/** Complaints can specify an actionable physical change without an imperative verb. */
export function readCaseworkFeedback(text: string) {
  const phrase = text.normalize('NFKC').toLowerCase().replaceAll('ё','е');
  const mentionsHandles = handle.test(phrase);
  const clauses = phrase.split(/[!?;\n]|[.,](?!\d)|\s+(?:но|а|и)\s+(?=(?:ручк|захват|ящик|радиус|скругл|глубин|ширин|сдела|исправ|измени|увелич|уменьш|сохрани|оставь|не\s+меняй))/u);
  const retain = /сохран\p{L}*|не\s+(?:меняй|трогай|изменяй)|без\s+изменени|остав\p{L}*[^.!?]{0,50}(?:прежн|как\s+(?:был|есть))/iu;
  const handleClauses = clauses.filter(part=>handle.test(part));
  const cornerClauses = clauses.filter(part=>corner.test(part));
  const keepHandles = handleClauses.length>0 && handleClauses.every(part=>retain.test(part));
  const keepCorners = cornerClauses.length>0 && cornerClauses.every(part=>retain.test(part));
  const hand = /пальц|пальч|рукой|руками|за\s+что\s+(?:взять|тян|зацеп|откры)|не\s+(?:за\s+что|подцепить|ухватить)|fingertip|fingers?/iu.test(phrase);
  const access = /войти|вход|влез|помещ|мест[ао]|завес|завод|просун|подсун|помест|выемк|зацеп|захват|ухват|подхват|подцеп|потян|тянуть|выдви|откр|pull|reach/iu.test(phrase);
  const onlyDoors = /двер|створ|\bdoors?\b/iu.test(phrase) && !drawer.test(phrase);
  const otherMechanism = /(?:замени\p{L}*\s+на|постав\p{L}*|установ\p{L}*|хочу|нужн\p{L}*|сдела\p{L}*)\s+(?:только\s+)?(?:накладн|скоб|кнопк|push[- ]?to[- ]?open|открывани\p{L}*\s+нажати)|(?:не\s+(?:делай|нужн\p{L}*)|без)\s+(?:выемк|захват|фрезеровк)|(?:не\s+должны|нельзя)\s+(?:просун|попаст|входит)/iu.test(phrase);
  const functionalGrip = hand && access && (mentionsHandles || drawer.test(phrase)) && !onlyDoors && !otherMechanism && !keepHandles;
  let direction: 'larger'|'smaller'|undefined;
  let adjustment:{kind:'times'|'fraction'|'mm';amount:number}|undefined;
  for(const part of cornerClauses.filter(part=>!retain.test(part))){
    const larger=/(?:больше|крупнее|шире|увелич|слишком\s+(?:мал|слаб)|более\s+выраж|larger|bigger)/iu.test(part);
    const smaller=/(?:меньше|уменьш|слишком\s+(?:бол|круп)|smaller)/iu.test(part);
    if(larger===smaller)continue;
    direction=larger?'larger':'smaller';
    const by=/(?:^|\s)на\s+(\d+(?:[.,]\d+)?)\s*(мм|см|mm|cm|%|процент\p{L}*)/iu.exec(part);
    const factor=/\b(?:x|×)\s*(\d+(?:[.,]\d+)?)|(?:^|\s)в\s+(\d+(?:[.,]\d+)?)\s*раз/iu.exec(part);
    if(by){
      const value=Number(by[1].replace(',','.'));
      adjustment=/^(?:%|процент)/iu.test(by[2])?{kind:'fraction',amount:value/100}:
        {kind:'mm',amount:value*(/^(?:см|cm)$/iu.test(by[2])?10:1)};
    }else if(factor||/вдвое|втрое|в\s+полтора\s+раза/iu.test(part)){
      const times = factor ? Number((factor[1]??factor[2]).replace(',','.')) :
        /вдвое/iu.test(part) ? 2 : /втрое/iu.test(part) ? 3 : 1.5;
      if(times>1)adjustment={kind:'times',amount:times};
    }
  }
  return { mentionsHandles, keepHandles, keepCorners, functionalGrip, direction, adjustment,
    matchCorners:cornerClauses.length>0 && !keepCorners && (direction!==undefined || reference.test(phrase) || editVerbs.test(phrase)) };
}
