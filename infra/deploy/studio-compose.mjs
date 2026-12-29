import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

// Явная установка на проверенном стенде. Старая конфигурация остаётся доступной для отката.
export function withStudio(file,image){
  const area='  web:\n    environment:\n';
  if(!/^sha256:[a-f0-9]{64}$/.test(image)||!file.startsWith('name: pero-cad-staging\nservices:\n') ||
      file.includes('studio-')||file.includes('PERO_STUDIO_ENABLED')||file.split(area).length!==2)
    throw Error('Проверьте исходную конфигурацию staging и закреплённый образ ВМ.');
  return file.trimEnd().replace(area,area+'      PERO_STUDIO_ENABLED: "1"\n      BAZIS_SKP_IMPORTER: /usr/local/bin/pero-skp-import\n')+`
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
      - ./studio-315/run:/run/pero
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
      - ./secrets/web.env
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
      - ./studio-315/designs:/run/pero-designs:ro
      - ./studio-315/run:/run/pero:ro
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
`;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  process.stdout.write(withStudio(readFileSync(new URL('./staging.compose.yaml',import.meta.url),'utf8').replaceAll('\r',''),process.argv[2]));
