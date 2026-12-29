import type { KnowledgeItem } from '../../../../scripts/approval3d/knowledge.js';
import {
  isKnowledgeBrief, type KnowledgeBrief, type KnowledgeExample, type KnowledgeFittings, type KnowledgeLimit, type Mechanism,
} from '../../../../scripts/approval3d/knowledge-brief.js';
import type { knowledgeIntent } from './approval3d-knowledge-intent.js';

type Intent = NonNullable<ReturnType<typeof knowledgeIntent>>;

export function example(item: KnowledgeItem, purpose: KnowledgeExample['purpose'], intent: Intent,
  byFamilyOnly = false): KnowledgeExample {
  const limits: KnowledgeLimit[] = ['mountingUnverified'];
  const { familyHint, dimensions, drawer, panels, placements, axisDefinitions, estimated, mechanism } = item;
  const byMotion = mechanism && ['runner', 'hinge', 'lift', 'drop', 'slide'].includes(mechanism.kind) &&
    item.motion && item.motion.kind !== 'complex';
  // Для метки фурнитуры не переносим размеры и постороннее движение всей сборки.
  if (purpose === 'mechanism' && mechanism && !byMotion) {
    return {
      purpose, confidence: 'hint', basis: 'label', scope: item.scope, mechanism,
      limits: [...limits, 'motionUnconfirmed'],
    };
  }
  const axes = ['width', 'height', 'depth'] as const;
  const bySize = purpose === 'product' && !byFamilyOnly && axes.some(key => intent.envelope[key] !== undefined);
  const basis = purpose === 'example' ? 'overview' : purpose === 'mechanism' ? 'motion' :
    purpose === 'drawer' ? 'construction' : bySize ? 'dimensions' : 'family';
  const differences: NonNullable<KnowledgeExample['differences']> = [];
  if (!dimensions) limits.push('sizeUnknown');
  else {
    if (dimensions.orientation === 'assumed') limits.push('orientationUnknown');
    if (purpose === 'product' || purpose === 'example' || (purpose === 'drawer' && !intent.family)) {
      for (const key of axes) {
        if (intent.envelope[key] !== undefined && dimensions[key] !== intent.envelope[key]) differences.push(key);
      }
    }
  }
  if (dimensions?.basis === 'partial' || item.warnings.includes('Образец изучен частично.')) limits.push('partial');
  if (purpose === 'product' && (intent.drawers !== undefined || intent.doors !== undefined)) limits.push('countUnconfirmed');
  if (drawer && (!drawer.gaps || drawer.gaps[0] === null || drawer.gaps[0] !== drawer.gaps[1])) limits.push('gapsUncertain');
  if (purpose === 'mechanism' && intent.travel && item.motion?.travel && item.motion.travel !== intent.travel) {
    differences.push('travel');
  }
  if (differences.length) limits.push('sizeDiffers');
  const result: KnowledgeExample = {
    purpose, scope: item.scope, confidence: purpose === 'example' || byFamilyOnly ? 'hint' : 'candidate',
    basis, limits,
  };
  if (differences.length) result.differences = differences;
  if (familyHint) result.familyHint = familyHint;
  if (dimensions) result.dimensions = dimensions;
  if (drawer) result.drawer = drawer;
  if (mechanism) result.mechanism = mechanism;
  if (purpose === 'mechanism' && item.motion) result.motion = item.motion;
  if (estimated && purpose !== 'example') result.estimated = estimated;
  if (placements !== undefined) result.placements = placements;
  if (axisDefinitions !== undefined) result.axisDefinitions = axisDefinitions;
  if (panels) {
    const groups = panels.groups.slice(0, purpose === 'example' ? 3 : 5);
    result.panels = { read: panels.read, groups, ...(panels.truncated || groups.length < panels.groups.length ? { truncated: true } : {}) };
  }
  return result;
}

export function buildBrief(items: KnowledgeExample[], unmatched: Mechanism[], fittings?: KnowledgeFittings): KnowledgeBrief {
  const result: KnowledgeBrief = {
    version: 1, releaseAllowed: false, status: items.length || fittings?.items.length ? 'supplied' : 'noMatch',
    items, ...(unmatched.length && { unmatched }), ...(fittings && { fittings }),
  };
  // При нехватке места оставляем сравниваемые узлы, сокращая только группы деталей.
  while (Buffer.byteLength(JSON.stringify(result), 'utf8') > 5000) {
    const group = items.map(i => i.panels).filter(p => p !== undefined).sort((a, b) => b.groups.length - a.groups.length)[0];
    if (group && group.groups.length > 1) {
      group.groups.pop();
      group.truncated = true;
      continue;
    }
    const last = items.slice().reverse().find(item => item.panels);
    if (!last) break;
    delete last.panels;
  }
  if (!isKnowledgeBrief(result)) throw new Error('Сводка образцов недоступна.');
  return result;
}
