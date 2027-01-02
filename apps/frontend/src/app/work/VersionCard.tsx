import {memo,useState} from 'react';
import {Box} from 'lucide-react';
import type {ChatProps,EventRow} from '../../live/types';
import {itemsEndpoint} from '../data/client';
import {Button} from '../ui';
import {changeLabel,versionDate} from './History';
import './VersionCard.css';

type Props=Pick<ChatProps,'onRevision'|'onPreview'|'itemId'>&{
  revisionId:string;jobId?:string;number:number;entry:EventRow;parent?:number;current:boolean;variant?:string;
};
export function sameCard(a:Props,b:Props){
  return a.itemId===b.itemId&&a.revisionId===b.revisionId&&a.jobId===b.jobId&&a.number===b.number&&
    a.entry===b.entry&&a.parent===b.parent&&a.current===b.current&&a.variant===b.variant&&
    a.onRevision===b.onRevision&&a.onPreview===b.onPreview;
}
export const VersionCard=memo(function VersionCard({itemId,revisionId,jobId,number,entry,parent,current,variant,onRevision,onPreview}:Props){
  const [unavailable,setUnavailable]=useState(false);
  const date=entry.jobId&&versionDate({id:revisionId,seq:entry.seq,jobId:entry.jobId,parentId:null},entry);
  const change=changeLabel(entry);
  const label=variant?'Открыть вариант '+variant+' версии '+number:'Открыть версию '+number;
  return <div className="version-card" aria-current={current?'true':undefined}>
    <span className="version-thumb" aria-hidden="true">
      {unavailable?<Box size={22}/>:<img alt="" loading="lazy" onError={()=>setUnavailable(true)}
        src={itemsEndpoint+'/'+encodeURIComponent(itemId)+'/revisions/'+encodeURIComponent(revisionId)+'/thumbnail'}/>}
    </span>
    <div className="version-description">
      <div><strong>Версия {number}</strong>{date&&<time dateTime={entry.at}>{date}</time>}</div>
      {variant&&<span>Вариант {variant}</span>}
      {change&&<span title={change}>{change}</span>}
      {parent?<small>На основе версии {parent}</small>:!change&&<small>Исходная модель</small>}
    </div>
    <Button size="sm" aria-label={label} onClick={()=>jobId&&onPreview?onPreview({revisionId,jobId}):onRevision(revisionId)}>Открыть</Button>
  </div>;
},sameCard);
