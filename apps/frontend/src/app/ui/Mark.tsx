import {memo, useLayoutEffect, useRef} from 'react';
import './Mark.css';

export type MarkMode = 'idle' | 'analyze' | 'split' | 'build' | 'check';
type Point = [number, number];
type Pose = [rotation:number, top:number, right:number, left:number, trace:number];
const rest:Pose = [0,0,0,0,0];
const quarter = Math.PI / 2;
const smooth = (x:number) => x <= 0 ? 0 : x >= 1 ? 1 : x*x*(3-2*x);
const line = (points:Point[]) => 'M'+points.map(p=>p.map(n=>+n.toFixed(3)).join(' ')).join('L');

// Ортографическая проекция. При повороте через ребро меняется ближайшая вершина.
function project([rotation,top,right,left]:Pose) {
  const c=Math.cos(Math.PI/4+rotation), s=Math.sin(Math.PI/4+rotation);
  const half=(17-Math.max(top,right,left)*4.65)/2;
  const side=half*Math.sqrt(1.5);
  function point(x:number,y:number,z:number):Point {
    x*=s>=0?1:-1;
    z*=c>=0?1:-1;
    return [side*(c*x-s*z),half*((s*x+c*z)/Math.SQRT2-y)];
  }
  const hub=point(1,1,1);
  const a=point(-1,1,-1), b=point(1,1,-1), d=point(1,-1,-1);
  const e=point(1,-1,1), f=point(-1,-1,1), g=point(-1,1,1);
  const outline=line([a,b,d,e,f,g])+'Z';
  if (!top&&!right&&!left) return {shape:outline+line([g,hub,b])+line([hub,e]),outline};
  function face(points:Point[],normal:Point,distance:number) {
    const gap=5.3*distance;
    return line(points.map(([x,y])=>[x+normal[0]*gap,y+normal[1]*gap]))+'Z';
  }
  return {
    outline,
    shape:face([a,b,hub,g],[0,-1],top)
      +face([b,d,e,hub],[c*Math.sqrt(1.5),s/Math.SQRT2],right)
      +face([g,hub,e,f],[-s*Math.sqrt(1.5),c/Math.SQRT2],left),
  };
}
const still=project(rest);

function pose(mode:MarkMode,ms:number):Pose {
  if (mode==='analyze') return [quarter*smooth(ms%2100/2100),0,0,0,0];
  if (mode==='split'||mode==='build') {
    const t=ms%1580;
    const part=(i:number)=>mode==='split'
      ?smooth((t-i*65)/385)*(1-smooth((t-970+i*50)/355))
      :smooth(t/250)*(1-smooth((t-310-i*145)/385));
    return [0,part(2),part(1),part(0),0];
  }
  if (mode==='check') return [0,0,0,0,ms%1840/1840];
  return rest;
}

export const Mark=memo(function Mark({size=24,mode='idle'}:{size?:number;mode?:MarkMode}){
  const mark=useRef<SVGSVGElement>(null);
  const wire=useRef<SVGPathElement>(null);
  const trace=useRef<SVGPathElement>(null);
  const last=useRef<Pose>(rest);
  useLayoutEffect(()=>{
    const svg=mark.current!, path=wire.current!, edge=trace.current!;
    function draw(frame:Pose){
      const {shape,outline}=frame===rest?still:project(frame);
      path.setAttribute('d',shape);
      const t=frame[4], pulse=smooth(t*10)*smooth((1-t)*10);
      path.style.opacity=String(1-.58*pulse);
      edge.style.opacity=String(pulse);
      if(pulse){
        edge.setAttribute('d',outline);
        edge.setAttribute('stroke-dashoffset',String(14-100*t));
      }
      last.current=frame;
    }
    if(mode==='idle'){
      if(last.current!==rest)draw(rest);
      return;
    }
    const reduced=matchMedia('(prefers-reduced-motion: reduce)');
    let ms=0, prev=0, raf=0, visible=false;
    // У куба четыре равнозначных угла. Переходим к ближайшему без обратного оборота.
    const origin=last.current.slice();
    if(origin[0]>Math.PI/4)origin[0]-=quarter;
    function tick(now:number){
      if(prev)ms+=Math.min(now-prev,65);
      prev=now;
      const next=pose(mode,ms);
      if(ms<170){
        const weight=smooth(ms/170);
        for(let i=0;i<next.length;i++)next[i]=origin[i]+(next[i]-origin[i])*weight;
      }
      draw(next);
      raf=requestAnimationFrame(tick);
    }
    function sync(){
      cancelAnimationFrame(raf);
      prev=0;
      if(reduced.matches)draw(rest);
      else if(visible&&!document.hidden)raf=requestAnimationFrame(tick);
    }
    const seen=new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;sync();});
    seen.observe(svg);
    reduced.addEventListener('change',sync);
    document.addEventListener('visibilitychange',sync);
    return ()=>{
      cancelAnimationFrame(raf);
      seen.disconnect();
      reduced.removeEventListener('change',sync);
      document.removeEventListener('visibilitychange',sync);
    };
  },[mode]);
  const width=Math.min(3.1,Math.max(1.7,66/size));
  return <svg ref={mark} className="ui-mark" width={size} height={size}
    data-mode={mode} viewBox="-20 -20 40 40" aria-hidden="true" focusable="false">
    <g fill="none" stroke="currentColor" strokeWidth={width} strokeLinejoin="round" strokeLinecap="round">
      <path ref={wire} d={still.shape}/>
      <path ref={trace} d={still.outline} opacity="0" pathLength="100" strokeDasharray="28 72" strokeWidth={width*1.12}/>
    </g>
  </svg>;
});
