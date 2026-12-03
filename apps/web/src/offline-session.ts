import type { OfflineIdentity } from '../../../packages/web-model/src/assembly-offline-contract.js';
import type { Session } from './types';

export function offlineAssemblerIdentity(session?: Session): OfflineIdentity | undefined {
  if (!session?.authenticated || session.demoSession || session.role !== 'assembler' || session.mustChangePassword || !session.organization) return;
  const key = session.offlineAssemblerKey;
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/u.test(key)) return;
  return { key, organization: session.organization };
}

export function restoreOfflineAssembler(identity: OfflineIdentity): Session {
  return { authenticated: true, demoAvailable: false, role: 'assembler', organization: identity.organization, offlineAssemblerKey: identity.key };
}
