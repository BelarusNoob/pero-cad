export type LibraryBox = {
  min: number[];
  max: number[];
  thickness: number;
  role: string;
  stock: string;
  rectangular: boolean;
  edges: number;
  cuts: number;
};
export type ConstructionCard = {
  id:string;
  source:string;
  kind:'b3d'|'skp';
  family:string;
  scope:'assembly'|'component'|'model';
  completed:boolean;
  materialized?:boolean;
  coverage:'panels'|'partial';
  width:number;
  height:number;
  depth:number;
  boxes:LibraryBox[];
  materials:string[];
  tags:string[];
  examples:number;
  pattern:string;
};
export type ConstructionQuery = {
  query?:string; width?:number; height?:number; depth?:number; thickness?:number;
  exclude?:readonly string[];
};
const words = (s:string) => s.toLowerCase().replace(/ё/g,'е').match(/[а-яa-z0-9]+/gu) ?? [];
export function searchConstructions(cards:readonly ConstructionCard[], params:ConstructionQuery) {
  const hidden = new Set(params.exclude ?? []);
  const tokens = words(params.query ?? '').filter(t=>t.length>1);
  return cards.flatMap(card => {
    if (hidden.has(card.source) || hidden.has(card.pattern) || hidden.has(card.id)) return [];
    if (params.thickness && !card.boxes.some(b=>Math.abs(b.thickness-params.thickness!) < .05)) return [];
    const attrs = words([card.family,...card.tags,...card.materials,card.kind].join(' '));
    if (tokens.some(t=>!attrs.some(a=>a.startsWith(t) || (t.length >= 5 && a.startsWith(t.slice(0,-1)))))) return [];
    let score = (card.completed ? 3 : 0) + (card.coverage==='panels'?2:0) + Math.min(Math.log2(card.examples),2);
    for(const axis of ['width','height','depth'] as const) {
      const expected=params[axis];
      if (expected && expected>0) score-=10*Math.abs(Math.log(Math.max(.1,card[axis])/expected));
    }
    if (tokens.some(t=>card.family.toLowerCase().startsWith(t))) score+=4;
    return [{card,score}];
  }).sort((a,b)=>b.score-a.score || a.card.id.localeCompare(b.card.id)).map(hit=>hit.card);
}
