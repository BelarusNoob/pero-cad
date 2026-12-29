type Bounds={min:readonly number[];max:readonly number[]};

// Сравниваем проекции на мировые оси до открывания фасадов.
// Нулевое значение может означать касание либо перекрытие габаритов.
export function spacing(a:Bounds,b:Bounds){
  const [width,height,depth]=[0,1,2].map(i=>Math.max(0,b.min[i]-a.max[i],a.min[i]-b.max[i]));
  return {width,height,depth,distance:Math.hypot(width,height,depth)};
}
