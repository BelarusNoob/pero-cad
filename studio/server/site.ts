// Веб-сайт и отдельный исполнитель выбирают очередь по конфигурации сервера.
// URL запроса и переданные клиентом параметры на выбор не влияют.
const sites=[
  {origin:'https://cad-staging.peromebel.by',workspaceId:'pero-staging'},
  {origin:'https://cad.peromebel.by',workspaceId:'pero-production'},
] as const;

export type SiteWorkspace=(typeof sites)[number]['workspaceId'];

export function studioSite(publicUrl:string){
  return sites.find(site=>publicUrl===site.origin||publicUrl===site.origin+'/');
}

export function isSiteWorkspace(workspaceId:string){
  return sites.some(site=>site.workspaceId===workspaceId);
}
