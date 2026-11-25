const handle = /руч(?:к\p{L}*|ек)|захват|зацеп|выемк|профиль[^.!?]{0,24}пальц|finger[- ]?(?:grip|pull)/iu;
const corner = /(?:скругл|закругл|округл|радиус|radius|rounded\s+corner)/iu;
const reference = /референс|фото|снимк|изображен|образец|reference|photo/iu;
const editVerbs = /(?:исправ|передел|измен|сдела|увелич|уменьш|доработ|нужн|должн|хоч[уеи]|надо|не\s+похож|неверн|невозможн)/iu;
const drawer = /ящик|drawer/iu;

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
