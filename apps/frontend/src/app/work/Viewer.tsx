import {useEffect,useRef,type ReactNode,type RefObject} from 'react';
import {Box,FileUp,LoaderCircle,TriangleAlert,X} from 'lucide-react';
import type {WorkStore} from '../data/work';
import {Button,IconButton} from '../ui';
import './Viewer.css';

export function ViewerStart({choose,browse}:{choose?:()=>void;browse:()=>void}){
  return <div className="viewer-start">
    <FileUp size={32} aria-hidden="true"/>
    <h2>Откройте файл B3D или SKP</h2>
    <p>Перетащите файл сюда или выберите изделие из списка.</p>
    <div>{choose&&<Button variant="primary" onClick={choose}>Выбрать файл</Button>}
      <Button onClick={browse}>Мои изделия</Button></div>
    <small>До 250 МиБ. SKP доступен для статичного осмотра. В B3D можно проверить доступные движения.</small>
    <small>Для просмотра студия сохранит копию файла на сервере.</small>
  </div>;
}

export function ViewerMessage({reading,dragging,error,cancel,choose,retry,close}:{
  reading:boolean;dragging?:boolean;error:string;cancel:()=>void;choose:()=>void;retry?:()=>void;close:()=>void;
}){
  if(reading||dragging)return <div className="viewer-drop" role="status">
    {reading?<LoaderCircle className="lc-spin" size={30}/>:<Box size={32}/>}
    <strong>{reading?'Открываем файл…':'Перетащите модель сюда'}</strong>
    <span>БАЗИС B3D или SketchUp SKP до 250 МиБ</span>
    {reading&&<Button onClick={cancel}>Отменить</Button>}
  </div>;
  if(!error)return null;
  return <div role="alert" className="viewer-error">
    <IconButton label="Закрыть ошибку просмотра" icon={<X size={15}/>} onClick={close}/>
    <strong>Файл не открылся</strong>
    <p>{error}</p>
    <div>{retry&&<Button size="sm" onClick={retry}>Повторить</Button>}
      <Button variant="primary" size="sm" onClick={choose}>Другой файл</Button></div>
  </div>;
}

export function RenderFailure({webgl,retry}:{webgl:boolean;retry:()=>void}){
  return <div className="model-failure" role="alert">
    <TriangleAlert size={22} aria-hidden="true"/>
    <strong>{webgl?'WebGL 2 недоступен':'Не удалось показать модель'}</strong>
    <span>{webgl?'Включите аппаратное ускорение в браузере или откройте студию в браузере с поддержкой WebGL 2.':
      'Проверьте содержимое файла и повторите открытие.'}</span>
    <Button onClick={retry}>Повторить</Button>
  </div>;
}

export function Viewer({enabled,work,input,children,tabPanel}:{
  enabled:boolean;work:WorkStore;input:RefObject<HTMLInputElement|null>;children:ReactNode;tabPanel?:boolean;
}){
  const retry=useRef<File|undefined>(undefined);
  const {dragging,importing,importError}=work.state.get();
  function open(file?:File){
    if(!enabled||!file||importing)return;
    retry.current=file;
    void work.upload(file);
  }
  useEffect(()=>{
    if(!enabled&&(dragging||importing||importError)){work.cancelUpload();work.set({importError:'',dragging:false});}
    if(!enabled||!importing&&!importError)retry.current=undefined;
  },[enabled,work,dragging,importing,importError]);
  return <section className="live-visual" id="work-model" role={tabPanel?'tabpanel':undefined}
    aria-labelledby={tabPanel?'work-model-tab':undefined} onDragOver={e=>{
    if(!e.dataTransfer.types.includes('Files'))return;
    e.preventDefault();
    if(enabled&&!dragging&&!importing)work.set({dragging:true});
  }} onDragLeave={e=>{
    if(dragging&&(!(e.relatedTarget instanceof Node)||!e.currentTarget.contains(e.relatedTarget)))work.set({dragging:false});
  }} onDrop={e=>{
    e.preventDefault();
    if(!enabled)return;
    work.set({dragging:false});
    open(e.dataTransfer.files[0]);
  }}>
    {enabled&&<>
      <input type="file" hidden ref={input} aria-label="Файл B3D или SKP" accept=".b3d,.skp"
        onChange={e=>{open(e.currentTarget.files?.[0]);e.currentTarget.value='';}}/>
      <ViewerMessage reading={importing} dragging={dragging} error={importError}
        choose={()=>input.current?.click()} cancel={work.cancelUpload}
        retry={retry.current?()=>open(retry.current):undefined}
        close={()=>work.set({importError:''})}/>
    </>}
    {children}
  </section>;
}
