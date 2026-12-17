import { ActionIcon, Alert, Button, Checkbox, Group, Loader, Paper, Text } from '@mantine/core';
import { Box, Download, Paperclip, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { type PlannerAiProposal } from '../../../packages/web-model/src/planner-ai-types';
import { ApiError, errorText } from './api';
import { plannerApi, type PlannerProject } from './planner-api';
import { PlannerAiPanel } from './PlannerAiPanel';
import { ConstructionLibrary, type ReuseDimensions } from './ConstructionLibrary';
import { readQuestionDraft, saveQuestionDraft } from './question-draft';
import { useCadMutation } from './use-cad-mutation';
import type { SessionExpired } from './use-cad-read';
import './product-studio.css';

type Page = { name:string; id:string; src:string };
type Props = {
  initial:PlannerProject;
  navigation?:ReactNode;
  onExpired:SessionExpired;
  renderModel:(current:PlannerProject,preview:PlannerAiProposal|undefined,ready:()=>void,missing:()=>void)=>ReactNode;
};

export function ProductStudio({initial,navigation,onExpired,renderModel}:Props) {
  const [project,setProject]=useState(initial);
  const {revision,id}=project;
  const product=revision.snapshot.product!;
  const [files,setFiles]=useState<Page[]>(()=>readQuestionDraft<Page[]>('product:'+initial.revision.id)??[]);
  const [preview,setPreview]=useState<PlannerAiProposal>();
  const [useExamples,setUseExamples]=useState(true);
  const [reusing,setReusing]=useState(false);
  const reuse=useRef<AbortController>(undefined);
  const brief=useRef('');
  const [pane,setPane]=useState<'model'|'chat'>(product.spec ? 'model' : 'chat');
  const pending=useRef<PlannerAiProposal>(undefined);
  const [ready,setReady]=useState<string>();
  const [error,setError]=useState('');
  const [uploading,setUploading]=useState(false);
  const input=useRef<HTMLInputElement>(null);
  const upload=useRef<AbortController>(undefined);
  const mutation=useCadMutation(onExpired);
  useEffect(()=>()=> {
    upload.current?.abort();
    reuse.current?.abort();
    if (pending.current) void plannerApi.discardProposal(id,pending.current.id).catch(()=>undefined);
  },[id]);
  useEffect(()=>{saveQuestionDraft('product:'+revision.id,files.length ? files:undefined)},[files,revision.id]);

  async function attach(incoming:File[]) {
    if(upload.current||!incoming.length)return;
    const controller=new AbortController();
    const signal=controller.signal;
    upload.current=controller;
    setUploading(true);
    setError('');
    try {
      for(const file of incoming) {
        const {source,rendition}=await plannerApi.uploadSource(id,'reference',file,signal);
        for(let i=1;i<=source.pageCount;i++) {
          const page=(i===1 && rendition) || await plannerApi.renderSource(id,source.id,i,signal);
          signal.throwIfAborted();
          const item={id:page.id,name:source.name+(source.pageCount>1?' · с. '+i:''),src:page.previewUrl};
          setFiles(previous=>previous.some(p=>p.id===item.id) ? previous : [...previous,item]);
        }
      }
    } catch (e) {
      if(e instanceof ApiError && e.status===401)onExpired(e);
      else if(!signal.aborted)setError(errorText(e));
    } finally {
      upload.current=undefined;
      setUploading(false);
    }
  }

  function show(next?:PlannerAiProposal) {
    if(pending.current && next?.id!==pending.current.id)void plannerApi.discardProposal(id,pending.current.id).catch(()=>undefined);
    pending.current=next;
    if (next) setPane('model');
    setReady(undefined);
    setPreview(next);
  }
  async function showConstruction(input:ReuseDimensions) {
    if(reuse.current)return;
    const pendingRequest=new AbortController();
    reuse.current=pendingRequest;setReusing(true);
    try {
      const result=await plannerApi.commandProposal(id,{baseRevisionId:revision.id,instruction:brief.current.trim()||'Пример конструкции',
        renditions:files.map(item=>item.id),reuse:input,useExamples:true},pendingRequest.signal);
      if(result.kind!=='proposal')throw new Error(result.message);
      if(!pendingRequest.signal.aborted)show(result);
    } finally { reuse.current=undefined;setReusing(false); }
  }
  async function apply(proposal:PlannerAiProposal) {
    if(proposal.id!==preview?.id || ready!==proposal.id)return false;
    const updated=await mutation.save({id,proposal:proposal.id},(key,signal)=>plannerApi.applyProposal(id,proposal.id,key,signal));
    if(!updated)return false;
    // Удаляем превью после получения новой редакции. При обрыве связи сохраняем ключ повтора.
    show(undefined);
    setPane('model');
    saveQuestionDraft('product:'+revision.id);
    setFiles([]);setError('');setProject(updated);
    return true;
  }
  const context=JSON.stringify(files.map(file=>file.id));
  const thread=useRef<HTMLDivElement>(null);
  useEffect(()=>{const el=thread.current;if(el)el.scrollTop=el.scrollHeight},[revision.id]);
  return <main className="product-studio">
    <Group className="product-top" justify="space-between" gap="xs">
      {navigation}
      <Text fw={650} truncate>{product.spec?.name ?? project.name}</Text>
      {useExamples&&<ConstructionLibrary onExpired={onExpired} onUse={showConstruction} disabled={uploading||reusing||mutation.busy}/>}
      {product.spec && !preview && <Button component="a" variant="default" size="compact-sm" download
        href={plannerApi.b3d(id,revision.id)} leftSection={<Download size={15} />}>Скачать B3D</Button>}
      {preview && <Text size="sm" c="dimmed">Предпросмотр</Text>}
    </Group>
    <div className="product-mobile-nav">
      <Button size="compact-sm" variant={pane==='chat'?'filled':'default'} onClick={()=>setPane('chat')}>Чат</Button>
      <Button size="compact-sm" variant={pane==='model'?'filled':'default'} onClick={()=>setPane('model')}>Модель</Button>
      {preview && pane==='model' && <Button size="compact-sm" variant="default" onClick={()=>setPane('chat')}>К предложению</Button>}
    </div>
    <div className="product-grid" data-pane={pane}>
      <section className="workspace-panel cad-review-view product-stage" aria-label="Модель изделия">
        {preview || product.spec ? renderModel(project,preview,()=>setReady(preview?.id),()=>{
          setError('Предпросмотр устарел. Повторите задание.'); show(undefined);
        }):<div className="product-empty"><Box size={46} strokeWidth={1.25} />
          <h2>Здесь появится 3D-модель</h2>
          <p>Прикрепите изображения или опишите изделие в чате. План помещения не требуется.</p></div>}
      </section>
      <PlannerAiPanel key={revision.id} product baseRevisionId={revision.id} contextKey={context}
        onInstruction={text=>{brief.current=text;}}
        proposal={preview} applying={mutation.busy} previewReady={!!preview&&ready===preview.id}
        hasSources={!!files.length} blockedReason={uploading?'Готовим изображения и страницы…':reusing?'Пересчитываем узел…':undefined}
        onExpired={onExpired} onStale={()=>setError('Редакция изменилась. Обновите страницу.')} onClose={()=>undefined}
        onPreview={show} onApply={apply}
        request={(instruction,signal,profile)=>plannerApi.commandProposal(id,{
          baseRevisionId:revision.id,instruction,profile,renditions:files.map(item=>item.id),useExamples,
          continuePreview:pending.current?.pendingQuestion?pending.current.id:undefined,
        },signal)}
        renderMatches={items=>useExamples&&items.length>0&&<details>
          <summary>Похожие узлы · {items.length}</summary>
          {items.map(item=><div key={item.id}>
            <ConstructionLibrary onExpired={onExpired} initialId={item.id} label={item.label} onUse={showConstruction} disabled={mutation.busy||reusing}/>
            <Text size="xs" c="dimmed">{item.reason}</Text>
          </div>)}
        </details>}
        historySlot={<>
          {product.visual&&<details className="product-checks">
            <summary>{product.visual.verdict==='match'?'Сверено с заданием':'Сверьте с исходником'} · Исправления {product.visual.corrections}</summary>
            {[...product.visual.observations,...product.visual.differences].map((note,i)=>
              <Text key={i} size="sm" mt={4}>{note}</Text>)}
          </details>}
          {product.checks && <div className="product-checks">
            <Text size="sm" fw={600}>{product.checks.modelStatus==='checked'?'Конструкция проверена':'Конструкция требует проверки'}</Text>
            <Text size="sm">Готовность к цеху · {product.checks.productionReadiness==='incomplete'?'неполные данные':'нужна приёмка технолога'}</Text>
            <details><summary>Проверки · Панели {product.checks.panelCount} · Механизмы {product.checks.motionCount}</summary>
              {[...product.checks.blocking,...product.checks.review,...product.checks.productionNotes].map((note,i)=>
                <Text size="sm" key={i} mt={6}>{note}</Text>)}
              {product.checks.clearances.map(item=><Text key={item.first+'-'+item.second} size="xs" mt={4}>
                {item.first} / {item.second} · {item.gapMm} мм
              </Text>)}
            </details>
          </div>}
          {!!product.turns.length && <div ref={thread} className="product-history scrollable" role="log" aria-label="История изделия">
            {product.turns.map((turn,i)=><div key={i}>
              <Text fw={600} size="xs">Вы</Text><Text size="sm">{turn.request}</Text>
              <Text fw={600} size="xs" mt="xs">Конструктор</Text><Text size="sm">{turn.reply}</Text>
            </div>)}
          </div>}
          {product.parameters && <details>
            <summary>Размеры и основания</summary>
            {Object.entries(product.parameters).filter(([key,value])=>typeof value.value==='number' && (key.startsWith('overall.')||value.source==='calculated'||value.scope))
              .map(([key,value])=><Text key={key} size="sm">
                {value.scope==='module'&&<>{product.spec?.modules.find(m=>m.id===key.split('.')[0])?.name} · </>}
                {value.scope==='block'&&<>{value.drawing?.label} · </>}
                {({'width':'Ширина','height':'Высота','depth':'Глубина'} as Record<string,string>)[value.scope||key.startsWith('overall.')?key.split('.')[1]:key]??key}
                {' · '}{value.value} мм · {value.basis}
              </Text>)}
          </details>}
          {!!revision.snapshot.sourceInputs?.length && <details><summary>Исходные материалы · {revision.snapshot.sourceInputs.length}</summary>
            {revision.snapshot.sourceInputs.map((ref,i)=><p key={ref.renditionId}><a download
              href={'/api/web/cad/planner/projects/'+encodeURIComponent(id)+'/sources/'+encodeURIComponent(ref.sourceId)+'/original'}>
              Файл {i+1} · стр. {ref.page}</a></p>)}
          </details>}
          {error && <Alert color="red" role="alert">{error}</Alert>}
        </>}
        attachmentSlot={<>
          <Checkbox size="xs" label="Искать аналоги в базе PERO" checked={useExamples} disabled={!!preview}
            onChange={e=>setUseExamples(e.currentTarget.checked)}/>
          <input ref={input} hidden type="file" multiple accept="image/png,image/jpeg,application/pdf"
            aria-label="Фото и чертежи изделия" onChange={event=>{
              const selected=Array.from(event.currentTarget.files??[]);event.currentTarget.value='';void attach(selected);
            }}/>
          <Group gap="xs">
            <Button type="button" variant="default" size="compact-sm" leftSection={<Paperclip size={15}/>}
              disabled={uploading||!!preview} onClick={()=>input.current?.click()}>Фото или PDF</Button>
            {uploading && <Button type="button" variant="subtle" size="compact-sm" leftSection={<Loader size="xs"/>}
              onClick={()=>upload.current?.abort()}>Остановить</Button>}
          </Group>
          {files.map(item=><Paper key={item.id} className="product-source" withBorder p={5}>
            <img width={44} height={38} alt="" src={item.src}/>
            <Text size="xs" truncate>{item.name}</Text>
            <ActionIcon type="button" variant="subtle" aria-label={'Убрать '+item.name} disabled={!!preview}
              onClick={()=>setFiles(items=>items.filter(p=>p.id!==item.id))}><X size={15}/></ActionIcon>
          </Paper>)}
        </>}/>
    </div>
  </main>;
}
