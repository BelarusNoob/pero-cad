import { useCallback, useState } from 'react';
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

type AssemblyAccess = {
  listed?: ReadonlySet<string>;
  denied: ReadonlySet<string>;
  blockedRevisions: ReadonlySet<string>;
};

const unknownAccess: AssemblyAccess = { denied: new Set(), blockedRevisions: new Set() };
const assignmentRevisionKey = (id: string, revisionId: string) => `${id}/${revisionId}`;

export function useOfflineAssemblyAccess(accountKey: string | undefined) {
  const [known, setKnown] = useState<{ accountKey: string; access: AssemblyAccess }>();
  const access = known && known.accountKey === accountKey ? known.access : unknownAccess;
  const updateAccess = useCallback((update: (previous: AssemblyAccess) => AssemblyAccess) => {
    if (!accountKey) return;
    setKnown(previous => {
      const current = previous?.accountKey === accountKey ? previous.access : unknownAccess;
      const access = update(current);
      return access === current ? previous : { accountKey, access };
    });
  }, [accountKey]);

  const onListRead = useCallback((assignments: readonly { id: string }[]) => {
    updateAccess(previous => ({ ...previous, listed: new Set(assignments.map(item => item.id)) }));
  }, [updateAccess]);
  const onAccessRead = useCallback((id: string, allowed: boolean) => {
    updateAccess(previous => {
      if (!allowed) return previous.denied.has(id) ? previous : { ...previous, denied: new Set(previous.denied).add(id) };
      if (!previous.denied.has(id) && previous.listed?.has(id) !== false) return previous;
      const denied = new Set(previous.denied);
      denied.delete(id);
      return { ...previous, denied, listed: previous.listed && new Set(previous.listed).add(id) };
    });
  }, [updateAccess]);
  const onAssetDenied = useCallback((id: string, revisionId: string) => {
    const key = assignmentRevisionKey(id, revisionId);
    updateAccess(previous => previous.blockedRevisions.has(key) ? previous :
      { ...previous, blockedRevisions: new Set(previous.blockedRevisions).add(key) });
  }, [updateAccess]);
  const mayRead = useCallback((id: string, revisionId: string) =>
    !access.denied.has(id) && access.listed?.has(id) !== false && !access.blockedRevisions.has(assignmentRevisionKey(id, revisionId)), [access]);

  return { onListRead, onAccessRead, onAssetDenied, mayRead };
}

export type OfflineAssemblyAccess = ReturnType<typeof useOfflineAssemblyAccess>;
