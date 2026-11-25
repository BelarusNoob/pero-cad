/** Keep the user's own approximation approximate, including the common shorthand “≈ 600×720×400”. */
export function approximateDimension(text:string,axis?:'width'|'height'|'depth') {
  const axes={width:/ширин|width/iu,height:/высот|height/iu,depth:/глубин|толщин|depth/iu};
  return text.split(/\n|;|,(?!\d)|\s+(?:а|но)\s+|\.(?!\d)/u).some(clause=>
    /[≈~]|примерн|приблизител|ориентировочн|около|порядка|roughly|around|approx/iu.test(clause) &&
    /\d/u.test(clause) && (!axis||axes[axis].test(clause)||/\d\s*[×xх]\s*\d/iu.test(clause)));
}
