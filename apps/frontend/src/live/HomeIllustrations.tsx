import {useId} from 'react';

// Обе проекции используют один корпус. Начало координат на левом торце крышки.
const front='matrix(.91 .19 0 1 77 92)';
const top='matrix(.91 .19 .64 -.32 77 92)';
const side='matrix(.64 -.32 0 1 350 149)';
const legs=[[106,220,-5],[168,189,-3],[343,269,5],[405,239,6]];
const grooves=Array.from({length:28},(_,i)=>8+i*4.85);

export function Cabinet(){
  const id=useId();
  const paint=(name:string)=>'url(#'+id+name+')';
  return <svg viewBox="0 0 520 360" aria-hidden="true" className="home-picture">
    <defs>
      <linearGradient id={id+'lid'} x1="0" x2="1" y1=".9" y2=".2">
        <stop stopColor="#e9b880"/><stop offset=".55" stopColor="#ca8850"/><stop offset="1" stopColor="#ae693b"/>
      </linearGradient>
      <linearGradient id={id+'side'} x2=".95" y2="1">
        <stop stopColor="#96582f"/><stop offset=".65" stopColor="#744021"/><stop offset="1" stopColor="#5a321f"/>
      </linearGradient>
      <linearGradient id={id+'frame'} x2=".5" y2=".85">
        <stop stopColor="#c68450"/><stop offset="1" stopColor="#94512e"/>
      </linearGradient>
      <linearGradient id={id+'reed'}>
        <stop stopColor="#784020"/><stop offset=".2" stopColor="#d2955b"/><stop offset=".46" stopColor="#b66d36"/>
        <stop offset=".84" stopColor="#70391a"/><stop offset="1" stopColor="#3b241b"/>
      </linearGradient>
      <linearGradient id={id+'face'} x1=".2" x2=".9" y2="1">
        <stop stopColor="#fff8e9"/><stop offset="1" stopColor="#d8cbb5"/>
      </linearGradient>
      <linearGradient id={id+'metal'}>
        <stop stopColor="#493e30"/><stop offset=".27" stopColor="#645849"/><stop offset=".57" stopColor="#342d25"/>
        <stop offset="1" stopColor="#171513"/>
      </linearGradient>
      <linearGradient id={id+'brass'} x1="0" x2="1" y2=".7">
        <stop stopColor="#edc47c"/><stop offset=".52" stopColor="#b78241"/><stop offset="1" stopColor="#72471c"/>
      </linearGradient>
      <linearGradient id={id+'rim'} x2="0" y2="1">
        <stop stopColor="#251409" stopOpacity=".6"/><stop offset=".16" stopColor="#4a2811" stopOpacity="0"/>
        <stop offset=".85" stopColor="#311e0b" stopOpacity="0"/><stop offset="1" stopColor="#251409" stopOpacity=".23"/>
      </linearGradient>
      <pattern id={id+'grain'} width="334" height="35" patternUnits="userSpaceOnUse">
        <path d="M0 5C52 6 55 0 127 4S238 8 334 5M0 13Q85 6 162 12T334 13M0 20C131 20 85 10 238 20L334 20M0 26Q60 28 120 22T244 26L334 26M0 30H334"
          stroke="#452610" fill="none" strokeWidth=".65" opacity=".27"/>
        <path d="M0 9Q93 3 182 9T334 9M0 17Q85 12 193 17T334 17M0 33H334"
          fill="none" stroke="#ffe3a7" strokeWidth=".85" opacity=".22"/>
      </pattern>
      <pattern id={id+'vertical'} href={'#'+id+'grain'} patternTransform="rotate(90)"/>
      <filter id={id+'shadow'} x="-40%" y="-70%" width="180%" height="240%"><feGaussianBlur stdDeviation="13"/></filter>
    </defs>
    <g fill="#40291a" className="cabinet-shadow">
      <path d="M77 276 185 242 465 305 358 337Z" opacity=".21" filter={paint('shadow')}/>
      {legs.map(([x,y,d])=><ellipse key={x} cx={x+d} cy={y+61} rx="13" ry="3" opacity=".19"/>)}
    </g>
    {legs.map(([x,y,d])=><g key={x} transform={'translate('+x+' '+y+') skewX('+d+')'}>
      <path fill={paint('metal')} d="M-6 -4H6L3 60Q0 62 -3 60Z"/>
      <path fill={paint('brass')} d="M-3.1 53Q0 54 3.1 53V60Q0 62 -3.1 60Z"/>
      <path fill="#29211b" d="M-9 -5H10V6H-9Z"/>
    </g>)}
    <path d="M77 224 161 182 434 239 350 281Z" fill="#38251a"/>
    <g transform={side}>
      <rect width="132" height="132" fill={paint('side')}/>
      <rect width="132" height="132" fill={paint('vertical')}/>
      <path d="M0 5H132M0 127H132" stroke="#4b2b1d" strokeWidth=".65" opacity=".6"/>
    </g>
    <g transform={front}>
      <rect width="300" height="132" fill={paint('frame')}/>
      <rect width="300" height="132" fill={paint('grain')}/>
      <rect x="5" y="5" width="290" height="122" fill="#332218"/>
      {grooves.map(x=><rect key={x} x={x} y="7" width="4.85" height="118" fill={paint('reed')}/>)}
      <rect x="6" y="5" width="288" height="122" fill={paint('rim')}/>
      <g transform="translate(134 51)">
        <rect x="2" y="2" width="5.5" height="36" rx="1" opacity=".34"/>
        <rect width="5" height="34" fill={paint('metal')} rx="1.5"/>
      </g>
      {[7,67.5].map(y=><g key={y} transform={'translate(148 '+y+')'}>
        <rect width="145" height="58" fill={paint('face')} rx=".7"/>
        <path d="M1 1H144" stroke="white" opacity=".5" strokeWidth="1.2"/>
        <path d="M0 57H145" stroke="#65553d" opacity=".38" strokeWidth="2"/>
        <rect x="52" y="16" width="45" height="4" rx="1.4" fill="#482c11" opacity=".23"/>
        <path d="M53 15V19M92 15V19" stroke="#473622" strokeWidth="3"/>
        <rect x="50" y="12" width="45" height="4" rx="1" fill={paint('metal')}/>
        <path d="M51 12.5H94" stroke="#cead7a" strokeWidth=".75"/>
      </g>)}
    </g>
    <g transform={top}>
      <rect width="300" height="132" fill={paint('lid')}/>
      <rect width="300" height="132" fill={paint('grain')}/>
      <path d="M0 0H300" stroke="#ffe3b5" opacity=".7" strokeWidth="1.2"/>
    </g>
  </svg>;
}

export function Construction(){
  return <svg viewBox="0 0 520 360" aria-hidden="true" className="home-picture">
    <g transform="translate(30 12) scale(.93)" stroke="currentColor" strokeLinejoin="round" fill="none" strokeWidth="1.35">
      <g className="draft-guides" strokeWidth="1">
        <path d="M161 -6V55M434 51V109M155 5 441 65M166 1 156 9M439 58 429 66M446 104 478 88M446 235 478 219M466 87V234M461 102l10 -12M461 234l10 -12"/>
        <path strokeDasharray="5 5" d="M77 51V137M350 100V177M57 100 194 32M320 163 461 93M63 231 175 175M339 287 451 231"/>
        <path strokeDasharray="3 4" d="M106 225V289M168 194V258M343 273V339M405 243V308"/>
      </g>
      <g fill="var(--drawing-paper)">
        {legs.map(([x,y,d])=><g key={x} transform={'translate('+x+' '+(y+12)+') skewX('+d+')'}>
          <path d="M-5 -3H5L3 59Q0 61 -3 59ZM-3 53H3M-8 -4H8V1H-8Z"/>
        </g>)}
        <path d="M77 219 161 177 434 234 350 276V281L77 224ZM77 219 350 276"/>
        <path d="M161 50 434 107V234L161 177Z" fill="var(--drawing-shade)"/>
        <path d="M77 92 161 50V177L77 219ZM77 92l5 1V220l-5 -1Z"/>
        <path d="M350 149 434 107V239L350 281Z" fill="var(--drawing-shade)"/>
        <path d="M345 148 350 149V281L345 280ZM208 119 292 77V204L208 246ZM208 119l5 1V247l-5 -1Z"/>
        <path d="M82 153 161 114 285 140 207 179V183L82 157ZM82 153 207 179"/>
        <path d="M213 180 345 208 427 167 295 139Z"/>
        <path d="M77 62 161 20 434 77 350 119ZM77 62 350 119V124L77 67ZM350 119 434 77V82L350 124Z"/>
        <g transform={front}>
          <path d="M150 68H293V125H150Z"/>
          <path d="M198 80h45v4h-45z"/>
        </g>
        <g transform="translate(-29 15)">
          <path d="M82 99 88 96 214 122V242L208 245Z" fill="var(--drawing-shade)"/>
          <g transform={front}>
            <rect x="6" y="6" width="138" height="119"/>
            <path d={grooves.filter((_,i)=>!(i%2)).map(x=>'M'+x+' 7V124').join('')} strokeWidth=".75"/>
            <rect x="130" y="48" width="5" height="34"/>
          </g>
        </g>
        <g transform="translate(-44 22)">
          <path d="M221 138 296 101 418 126 343 164Z" fill="var(--drawing-shade)"/>
          <path d="M221 138 296 101V136L221 174ZM296 101 418 126V161L296 136Z"/>
          <path d="M221 174 296 136 418 161 343 199Z" fill="var(--drawing-shade)"/>
          <path d="M343 164 418 126V161L343 199Z"/>
          <g transform={front}>
            <rect x="148" y="6" width="145" height="58"/>
            <path d="M198 18h45v4h-45z"/>
          </g>
        </g>
      </g>
      <g className="draft-guides" strokeWidth="1" strokeDasharray="4 4">
        <path d="M36 124 120 82M36 243 120 201M150 213 233 171M260 230 381 170M350 197 434 155M349 274 450 224M350 149V281"/>
        <path d="M350 281V332M77 224V275M54 249 365 314"/>
      </g>
      <g stroke="var(--drawing-mark)" fill="var(--drawing-paper)" strokeWidth="2">
        <circle cx="77" cy="62" r="3.1"/><circle cx="350" cy="119" r="3.1"/>
        <circle cx="434" cy="77" r="3.1"/><circle cx="161" cy="20" r="3.1"/>
      </g>
    </g>
  </svg>;
}
