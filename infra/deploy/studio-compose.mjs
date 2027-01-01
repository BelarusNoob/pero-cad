import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

// Сначала соберите копию, затем проверьте её через docker compose config.
export function withStudio(file,image,target='staging'){
  file=file.replaceAll('\r\n','\n');
  const production=target==='production';
  const project=production?'pero-cad':'pero-cad-staging';
  const directory=production?'studio-361':'studio-315';
  const section='\n  web:\n',area='\n    environment:\n';
  const services=file.indexOf('\nvolumes:\n');
  if(!['staging','production'].includes(target)||!/^sha256:[a-f0-9]{64}$/.test(image)||
     !file.startsWith('name: '+project+'\nservices:\n')||file.includes('studio-')||file.includes('PERO_STUDIO_ENABLED')||
     file.split(section).length!==2||file.slice(file.indexOf(section)).split(area).length!==2||production!==(services>=0))
    throw Error('Проверьте выбранное окружение, исходную конфигурацию и закреплённый образ ВМ.');
  const head=file.slice(0,services<0?file.length:services).trimEnd();
  const at=head.indexOf(area,head.indexOf(section))+area.length;
  const web=head.slice(0,at)+'      PERO_STUDIO_ENABLED: "1"\n      BAZIS_SKP_IMPORTER: /usr/local/bin/pero-skp-import\n'+head.slice(at);
  return web+`
  studio-vm:
    image: ${image}
    pull_policy: never
    restart: unless-stopped
    init: true
    user: "65532:65532"
    read_only: true
    network_mode: none
    security_opt: ["no-new-privileges:true"]
    cap_drop: ["ALL"]
    mem_limit: 2g
    memswap_limit: 2g
    pids_limit: 128
    cpus: 2
    environment:
      PERO_STUDIO_KERNEL_ID: ${image}
    tmpfs:
      - /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777
    volumes:
      - ./${directory}/run:/run/pero
    healthcheck:
      test: ["CMD-SHELL", "test -S /run/pero/kernel.sock"]
      interval: 5s
      timeout: 3s
      retries: 10
  studio-worker:
    image: \${CAD_WEB_IMAGE:?}
    command: ["node", "--import", "tsx", "studio/server/staging.ts"]
    restart: unless-stopped
    init: true
    user: "1000:1000"
    group_add: ["65532"]
    stop_grace_period: 30s
    security_opt: ["no-new-privileges:true"]
    cap_drop: ["ALL"]
    read_only: true
    mem_limit: 1024m
    env_file:
      - ./secrets/${production?'studio':'web'}.env
      - ./secrets/go.env
    environment:
      PERO_STUDIO_KERNEL_ID: ${image}
      PERO_STUDIO_ENABLED: "1"
      BAZIS_CAD_OBJECT_ROOT: /var/lib/pero-cad/objects
      BAZIS_B3D_EXPORTER: /usr/local/bin/pero-b3d-export
    tmpfs:
      - /tmp:rw,noexec,nosuid,nodev,size=128m,mode=1777
    volumes:
      - cadobjects:/var/lib/pero-cad/objects
      - ./${directory}/designs:/run/pero-designs:ro
      - ./${directory}/run:/run/pero:ro
    depends_on:
      studio-vm:
        condition: service_healthy
      web:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "node", "-e", "require('node:fs').accessSync('/tmp/pero-studio-ready')"]
      interval: 5s
      timeout: 4s
      retries: 12
`+(production?file.slice(services+1):'');
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const target=process.argv[3]??'staging';
  const source=process.argv[4]??new URL(target==='production'?'./compose.yaml':'./staging.compose.yaml',import.meta.url);
  process.stdout.write(withStudio(readFileSync(source,'utf8').replaceAll('\r',''),process.argv[2],target));
}
