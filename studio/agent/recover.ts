import type { UsageLedger } from '../usage/ledger.js';
import type { SessionKey } from './journal.js';

export async function reconcileInterrupted(ledger:UsageLedger,scope:SessionKey,
  entries:readonly {event:Record<string,unknown>}[]){
  const interrupted=new Set<string>();
  for(const {event} of entries){
    if(event.kind==='end' && typeof event.jobId==='string' &&
       (event.status==='unknown' || event.status==='cancelled' || event.status==='failed')){
      interrupted.add(event.jobId);
    }
  }
  if(interrupted.size)await ledger.closeInterrupted(scope.workspaceId,scope.itemId,[...interrupted]);
}
