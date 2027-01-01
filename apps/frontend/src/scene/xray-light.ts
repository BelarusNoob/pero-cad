import {ACESFilmicToneMapping,DirectionalLight,Group,HemisphereLight,Light,
  type GridHelper,type Scene,type WebGLRenderer} from 'three';

// Режим меняет только свет и контраст линий. Ракурс, движение и видимость
// подложки остаются под управлением студии.
export function xrayLight(scene:Scene,renderer:Pick<WebGLRenderer,'toneMapping'|'toneMappingExposure'>,grid:GridHelper){
  const standard=scene.children.filter(child=>child instanceof Light&&child.visible);
  const {toneMapping,toneMappingExposure}=renderer;
  const opacity=grid.material.opacity;
  const light=new Group();
  const top=new DirectionalLight(0xfff3e7,2.2);
  const back=new DirectionalLight(0xd8e7ff,.85);
  const front=new DirectionalLight(0xe6edf7,.72);
  top.position.set(-3,7,5);
  back.position.set(4,1,-3);
  front.position.set(4,2,5);
  light.add(new HemisphereLight(0xf3f6ff,0xbab2a3,1.83),top,back,front);
  light.visible=false;
  scene.add(light);
  return (enabled:boolean)=>{
    if(enabled===light.visible)return;
    for(const source of standard)source.visible=!enabled;
    light.visible=enabled;
    renderer.toneMapping=enabled?ACESFilmicToneMapping:toneMapping;
    renderer.toneMappingExposure=enabled?1.05:toneMappingExposure;
    grid.material.opacity=enabled ? .18 : opacity;
  };
}
