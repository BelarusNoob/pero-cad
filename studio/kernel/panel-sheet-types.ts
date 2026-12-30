export type PanelSizes={
  contourMm:[number,number];finishedMm:[number,number]|null;
  coreMm:[number,number]|null;blankMm:[number,number]|null;
  basis:'plain'|'trim-assumed'|'unresolved';note:string;
};
export type PanelBand={
  segment:number;material:string|null;thicknessMm:number;widthMm:number|null;
  clip:boolean|null;allowanceMm:number|null;overhungMm:number|null;
  lengthMm:number;holes:number|null;
};
export type PanelDecor={
  id:string;rotationDeg:number;scaleMm:number;scaleMmY:number;fallbackColor?:string;
  product?:{manufacturer:string;article:string;decor:string};
};

export type PanelCard={
  panelId:number;sourceId:string|null;name:string;material:string|null;thicknessMm:number;
  textureDirection:number|null;textureAngleRad:number|null;grain?:'u'|'v';decor?:PanelDecor;segmentCount:number;
  bands:PanelBand[];catalogHoles:number|null;edgeHoles:number|null;sizes?:PanelSizes;
};
export type PanelSheet={coverage:'checked'|'partial'|'unavailable';panels:PanelCard[]};

// Только проверенные пары значений. Версию профиля подтверждает читатель B3D.
// Повторное сохранение в БАЗИСе может округлить угол до одинарной точности.
export function grainAxis(direction:number|null,angleRad:number|null):PanelCard['grain']{
  if(direction===1&&angleRad!==null&&Math.abs(angleRad-Math.PI/2)<=1e-6)return 'u';
  if(direction===2&&angleRad===null)return 'v';
}

function productText(value:unknown):value is string{
  // В наименованиях декора встречается один разделитель между словами.
  // Исключаем пути, адреса и управляющие символы, включая скрытые переводы строк.
  return typeof value==='string'&&value.length<=200&&!!value.trim()&&
    !/[\p{C}\p{Zl}\p{Zp}:\\<>|?*@]|\.\.|(?:^|\s)\/|\/.*[/.]|www\./iu.test(value);
}

const scale=(n:number)=>Number.isFinite(n)&&n>=.001&&n<=1_000_000;

// Один контракт для полей из B3D и для дополнительной карточки в браузере.
// Из метаданных наружу выходят только перечисленные значения.
export function panelDecor(value:unknown):PanelDecor|undefined{
  const row=value as PanelDecor;
  if(!row||typeof row.id!=='string'||!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(row.id)||
    !Number.isFinite(row.rotationDeg)||row.rotationDeg<0||row.rotationDeg>=360||
    !scale(row.scaleMm)||!scale(row.scaleMmY))return;
  const {id,rotationDeg,scaleMm,scaleMmY,fallbackColor,product}=row;
  // Остаток отрицательного полного оборота равен -0, на экране нужен 0°.
  const result:PanelDecor={id,rotationDeg:Math.abs(rotationDeg),scaleMm,scaleMmY};
  if(typeof fallbackColor==='string'&&/^#[a-fA-F0-9]{6}$/u.test(fallbackColor))result.fallbackColor=fallbackColor;
  if(product&&productText(product.manufacturer)&&productText(product.article)&&productText(product.decor)){
    result.product={manufacturer:product.manufacturer.trim(),article:product.article.trim(),decor:product.decor.trim()};
  }
  return result;
}
