import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';

const assignment = {
  id: '60af58a7-ff4a-453c-afd9-550e39d547d3',
  projectId: 'project/one',
  projectName: 'Кухня',
  revision: { id: 'revision/one', number: 2 },
  assignedAt: '2026-12-02T08:30:00Z',
  assembler: { id: 'assembler/one', email: 'assembler@example.test' },
};

afterEach(() => vi.unstubAllGlobals());

it('добавляет назначения к общим действиям импорта с точной выбранной редакцией', async () => {
  const source = await readFile(new URL('../../apps/web/src/CadImport.tsx', import.meta.url), 'utf8');
  expect(source).toMatch(/const assignmentRevision = assignmentsEnabled[^\n]*\bselectedRevision\b/u);
  expect(source).toMatch(/const projectActions =[\s\S]*?\{assignmentRevision &&[\s\S]*?Назначения сборщиков/u);
  expect(source).toMatch(/const actions =[\s\S]*?\{projectActions\(closeOwnerActions\)\}[\s\S]*?const mobileActions[\s\S]*?\{actions\}/u);
  expect(source).toMatch(/const compactModelActions:[\s\S]*?project:[\s\S]*?\{projectActions\(/u);
  expect(source).toMatch(/const desktopActions =[\s\S]*?\{projectActions\(closeOwnerActions\)\}/u);
  expect(source).toMatch(/<ModelAssignments\b[^>]*revision=\{assignmentRevision\}[^>]*trackRequest=\{trackAssignmentRequest\}/u);
});

it('читает, создаёт и отзывает назначения по закрытым маршрутам проекта', async () => {
  const { ownerAssignmentApi } = await import('../../apps/web/src/ModelAssignments.js');
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ assignments: [assignment] }))
    .mockResolvedValueOnce(Response.json({ assignment }, { status: 201 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  const path = '/api/web/cad/projects/project%2Fone/assignments';

  await expect(ownerAssignmentApi.list(assignment.projectId, signal)).resolves.toEqual([assignment]);
  await expect(ownerAssignmentApi.assign(assignment.projectId, {
    assemblerId: assignment.assembler.id, revisionId: assignment.revision.id,
  }, signal)).resolves.toEqual(assignment);
  await expect(ownerAssignmentApi.revoke(assignment.projectId, assignment.id, signal)).resolves.toBeUndefined();

  expect(fetch.mock.calls).toEqual([
    [path, expect.objectContaining({ cache: 'no-store', signal })],
    [path, expect.objectContaining({ method: 'POST', signal,
      body: JSON.stringify({ assemblerId: assignment.assembler.id, revisionId: assignment.revision.id }) })],
    [`${path}/${assignment.id}`, expect.objectContaining({ method: 'DELETE', signal })],
  ]);
});

it('строит ссылку назначения от корня сайта с одним идентификатором назначения', async () => {
  const { assignmentLink } = await import('../../apps/web/src/ModelAssignments.js');
  expect(assignmentLink(assignment.id, 'https://cad.example.test/?cad=project#review=other')).toBe(
    `https://cad.example.test/?assignment=${assignment.id}`,
  );
});
