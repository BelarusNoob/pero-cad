import {reviewFile} from '../agent/geometry.js';

// Единственный вход — сохранённый B3D, без истории диалога, программы и адресов файлов.
try{
  const chunks:Buffer[]=[];
  let length=0;
  for await(const chunk of process.stdin){
    length+=chunk.length;
    if(length>32*1024*1024)throw Error();
    chunks.push(chunk);
  }
  process.stdout.write(JSON.stringify(reviewFile(Buffer.concat(chunks))));
}catch{process.exitCode=1;}
