import { describe, expect, it } from 'vitest';
import { validKitchenCandidate } from '../../apps/web/src/PlannerKitchenAssistant.js';
import type { PlannerKitchenCandidate, PlannerProject } from '../../apps/web/src/planner-api.js';

const project: PlannerProject = { id: 'project', kind: 'planner', name: 'Моя кухня', updatedAt: '2026-12-01T10:00:00Z', revision: {
  id: 'current', number: 2, createdAt: '2026-12-01T10:00:00Z', snapshot: {
    schemaVersion: 1, room: { widthMm: 4000, depthMm: 3000, heightMm: 2750, wallThicknessMm: 120, openings: [] },
  },
} };

const proposal: PlannerKitchenCandidate = { kind: 'kitchen', baseRevisionId: 'current', shape: 'straight',
  legs: [{ wall: 'back', lengthMm: 2900, offsetMm: 0, reservedMm: 0 }],
  blocks: [{ id: 'sink', templateId: 'sink-base', templateVersion: 1, wall: 'back', offsetMm: 100, elevationMm: 0,
    dimensions: { widthMm: 600, heightMm: 900, depthMm: 620 } }],
};

describe('Совместимость ИИ-компоновки кухни с общим каталогом', () => {
  it('принимает кухонный блок из прежнего набора и отклоняет посторонний тип в предложении', () => {
    expect(validKitchenCandidate(proposal, project)).toBe(true);
    const cupboard: PlannerKitchenCandidate = { ...proposal, blocks: [{ ...proposal.blocks[0], templateId: 'wardrobe-mirror' }] };
    expect(validKitchenCandidate(cupboard, project)).toBe(false);
  });
});
