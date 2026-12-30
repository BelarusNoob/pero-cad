import {reviewFile} from '../agent/geometry.js';
import {auditBoring} from '../kernel/boring-audit.js';

// Единственный вход — сохранённый B3D, без истории диалога, программы и адресов файлов.
try{
  const chunks:Buffer[]=[];
  let length=0;
  for await(const chunk of process.stdin){
    length+=chunk.length;
    if(length>32*1024*1024)throw Error();
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks);
  process.stdout.write(JSON.stringify(process.argv[2]==='boring'?auditBoring(bytes):reviewFile(bytes)));
}catch{process.exitCode=1;}
