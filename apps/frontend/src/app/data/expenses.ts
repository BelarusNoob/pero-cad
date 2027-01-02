export const initialFilters={from:'',to:'',model:'',itemId:'',userId:''};
export type Filters=typeof initialFilters;

export function params(f:Filters){
  const q=new URLSearchParams();
  if(f.from)q.set('from',new Date(f.from+'T00:00').toISOString());
  if(f.to){
    const end=new Date(f.to+'T00:00');
    end.setDate(end.getDate()+1);
    q.set('until',end.toISOString());
  }
  if(f.itemId)q.set('itemId',f.itemId);
  if(f.userId)q.set('userId',f.userId);
  if(f.model){
    const [provider,model]=JSON.parse(f.model);
    q.set('provider',provider);
    q.set('model',model);
  }
  return q.size?'?'+q.toString():'';
}

// Серверный expenseCsv убирает переносы внутри полей и удваивает кавычки.
// Ссылки из выгрузки не открываем. Для перехода используем разрешённые ID из JSON.
function cells(line:string){
  const cells:string[]=[];
  let cell='',quoted=false;
  for(let i=0;i<line.length;i++){
    const c=line[i];
    if(c==='"'){
      if(quoted&&line[i+1]==='"'){cell+='"';i++;}
      else quoted=!quoted;
    }else if(c===';'&&!quoted){cells.push(cell);cell='';}
    else cell+=c;
  }
  if(quoted)throw Error('Незакрытая кавычка');
  return [...cells,cell];
}

export function readAttempts(csv:string){
  const [header,...lines]=csv.replace(/^\uFEFF/,'').split(/\r?\n/);
  const fields=cells(header);
  const keys=['Начало','Пользователь','Изделие','Редакция','Запрошенная модель','Исполнитель','Статус',
    'Входные токены','Выходные токены','Денежный эквивалент','Валюта','Стоимость известна'];
  if(keys.some(key=>!fields.includes(key)))throw Error('Неизвестные столбцы отчёта');
  const columns=new Map(fields.map((key,i)=>[key,i]));
  return lines.filter(Boolean).map(line=>{
    const row=cells(line);
    if(row.length!==fields.length)throw Error('Неполная строка отчёта');
    const get=(name:string)=>row[columns.get(name)??-1]??'';
    const raw=get('Денежный эквивалент');
    const amount=get('Стоимость известна')==='да'&&raw!==''?Number(raw.replace(',','.')):null;
    const time=Date.parse(get('Начало'));
    if(!Number.isFinite(time)||amount!==null&&!Number.isFinite(amount))throw Error('Не удалось прочитать операцию');
    return {time,user:get('Пользователь'),item:get('Изделие'),revision:get('Редакция'),role:get('Исполнитель'),
      model:get('Фактическая модель')||get('Запрошенная модель'),state:get('Статус'),operation:get('Операция'),
      input:get('Входные токены'),output:get('Выходные токены'),currency:get('Валюта'),amount};
  }).sort((a,b)=>b.time-a.time);
}
export type Attempt=ReturnType<typeof readAttempts>[number];

export function dayOf(time:number){
  const date=new Date(time);
  return date.setHours(0,0,0,0);
}

export function chartDays(records:Attempt[]){
  const currencies=new Set(records.filter(r=>r.amount!==null).map(r=>r.currency));
  if(currencies.size>1)return [];
  const days=new Map<number,{time:number;total:number|null;missing:number}>();
  for(const record of records){
    const time=dayOf(record.time);
    const day=days.get(time)??{time,total:null,missing:0};
    if(record.amount===null)day.missing++;
    else day.total=(day.total??0)+record.amount;
    days.set(time,day);
  }
  return [...days.values()].sort((a,b)=>a.time-b.time);
}
