import type { Connection, Profile } from './types.js';

function object(value:unknown){
  if(value && typeof value==='object' && !Array.isArray(value))return value as Record<string,unknown>;
}

// В Go идентификатор и имя команды могут приходить частями. Pi использует первое
// непустое значение. Оставляем ему разбор аргументов и передаём имена целиком при завершении.
export function goStream(profile:Profile,connection:Connection){
  const calls=new Map<number,{id:string;name:string}>();
  let valid=true,covered=false;
  const effort=(row:Record<string,unknown>|undefined)=>{
    if(!row)return;
    const value=object(row.reasoning)?.effort;
    if((row.reasoning_effort!==undefined && row.reasoning_effort!==profile.reasoning) ||
       (value!==undefined && value!==profile.reasoning))valid=false;
  };
  function observe(data:Record<string,unknown>){
    const choices=Array.isArray(data.choices)?data.choices:[];
    const choice=object(choices[0]);
    const delta=object(choice?.delta);
    const counts=object(data.usage??choice?.usage);
    if(choices.length>1 || choice?.index!==undefined && choice.index!==0)valid=false;
    for(const entry of [data,choice,delta,object(choice?.message),counts])effort(entry);
    if(counts)covered=counts.cost===0;
    if(counts?.cost!=null && counts.cost!==0){
      valid=false;
      connection.onPaidResponse?.();
    }
    if(!choice)return;
    if(Array.isArray(delta?.tool_calls)){
      for(const row of delta.tool_calls){
        const part=object(row);
        const index=part?.index??0;
        if(!part || typeof index!=='number' || !Number.isSafeInteger(index) || index<0){valid=false;continue;}
        const fn=object(part.function);
        const call=calls.get(index)??{id:'',name:''};
        if(typeof part.id==='string' && part.id!==call.id)call.id+=part.id;
        if(typeof fn?.name==='string' && fn.name!==call.name)call.name+=fn.name;
        calls.set(index,call);
        part.index=index;
        delete part.id;
        if(fn)delete fn.name;
      }
    }
    if(choice.finish_reason && calls.size){
      const ids=new Set<string>();
      const ending=delta??{};
      const parts=Array.isArray(ending.tool_calls)?ending.tool_calls:[];
      for(const [index,{id,name}] of calls){
        if(!id.trim() || !name.trim() || ids.has(id))valid=false;
        ids.add(id);
        parts.push({index,id,type:'function',function:{name,arguments:''}});
      }
      ending.tool_calls=parts;
      choice.delta=ending;
      // Pi не должен вызывать команду без подтверждённого завершения передачи её аргументов.
      if(choice.finish_reason!=='tool_calls')valid=false;
    }
  }
  return {observe,get valid(){
    if(!covered)connection.onPaidResponse?.();
    return covered&&valid;
  }};
}
