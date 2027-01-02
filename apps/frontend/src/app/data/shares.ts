type Entry={kind:'studio'}|{kind:'guest'}|{kind:'legacy';href:string};

export const clientLinkNotice='Ссылка для клиента пока недоступна. Сервер не поддерживает гостевой доступ к выбранным версиям и комментарии к деталям.';

// Прежний сайт обрабатывает эти три фрагмента через /assets/pero-client-entry.js
// при загрузке страницы. Сохраняем тот же переход при смене фрагмента в открытой вкладке.
export function studioEntry(search:string,hash:string):Entry{
  const fragment=new URLSearchParams(hash.slice(1));
  for(const key of ['confirm-email','review','approval3d']){
    const value=fragment.get(key);
    if(value!==null)return {kind:'legacy',href:'/api/web/client#'+new URLSearchParams([[key,value]])};
  }
  // Маркеры гостевой ссылки не являются полномочиями. В студии пока нет
  // серверного контракта для разрешённых версий, отзыва или комментариев.
  for(const params of [fragment,new URLSearchParams(search)]){
    for(const key of params.keys()){
      if(/^(?:\/?(?:guest|share|client|token))(?:$|[/?#:])/i.test(key))return {kind:'guest'};
    }
  }
  return {kind:'studio'};
}
