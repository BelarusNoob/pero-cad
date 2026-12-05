import { ActionIcon, Button, Checkbox, Text, TextInput, Tree, useTree } from '@mantine/core';
import { Check, ChevronRight, EyeOff, Search } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { buildPartTree, filterPartTree } from './part-tree';
import type { PartTreeNode } from './part-tree';
import type { Part, Scene } from './types';

function partialBranches(nodes: PartTreeNode[], visible: ReadonlySet<string>) {
  const result = new Set<string>();
  function visit(node: PartTreeNode): boolean {
    if (node.kind === 'part') return !visible.has(node.part.id);
    let hidden = false;
    for (const child of node.children) if (visit(child)) hidden = true;
    if (hidden) result.add(node.value);
    return hidden;
  }
  for (const root of nodes) visit(root);
  return result;
}

function branchesHiddenByEnvironment(nodes: PartTreeNode[], hiddenEnvironment: ReadonlySet<string>) {
  const result = new Set<string>();
  function visit(node: PartTreeNode): boolean {
    if (node.kind === 'part') return hiddenEnvironment.has(node.part.id);
    let hidden = true;
    for (const child of node.children) if (!visit(child)) hidden = false;
    if (hidden) result.add(node.value);
    return hidden;
  }
  for (const root of nodes) visit(root);
  return result;
}

export function PartTree({ scene, compact, selected, visible, hiddenParts, hiddenGroups, hiddenEnvironment, onSelect, onPartVisibility, onGroupVisibility }: {
  scene: Scene;
  compact: boolean;
  selected?: string;
  visible: ReadonlySet<string>;
  hiddenParts: ReadonlySet<string>;
  hiddenGroups: ReadonlySet<string>;
  hiddenEnvironment?: ReadonlySet<string>;
  onSelect: (part: Part, opener: HTMLButtonElement) => void;
  onPartVisibility: (id: string, shown: boolean) => void;
  onGroupVisibility: (id: string, shown: boolean) => void;
}) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [manualExpansion, setManualExpansion] = useState<Record<string, boolean>>();
  const nodes = useMemo(() => buildPartTree(scene), [scene]);
  const result = useMemo(() => filterPartTree(nodes, query), [nodes, query]);
  const partVisibility = useMemo(() => partialBranches(nodes, visible), [nodes, visible]);
  const hiddenBranches = useMemo(() => hiddenEnvironment?.size ? branchesHiddenByEnvironment(nodes, hiddenEnvironment) : undefined,
    [nodes, hiddenEnvironment]);
  const searching = !!query.trim();
  const tree = useTree({
    expandedState: searching ? result.expanded : manualExpansion ?? result.expanded,
    onExpandedStateChange: next => { if (!searching) setManualExpansion(next); },
  });
  const drawerEscape = compact ? { 'data-mantine-stop-propagation': 'true' } : undefined;

  return <div className="viewer-part-tree" data-compact={compact || undefined}>
    <TextInput aria-label="Поиск деталей" placeholder="Номер или название" value={query} size="sm"
      leftSection={<Search size={16} aria-hidden="true" />} {...drawerEscape}
      onChange={event => setQuery(event.currentTarget.value)} />
    {result.nodes.length === 0 ? <p className="muted" role="status">Детали не найдены.</p> :
      <Tree aria-label="Дерево деталей" data={result.nodes} tree={tree} levelOffset="sm" className="part-tree"
        expandOnClick={false} expandOnSpace={false} allowRangeSelection={false} onKeyDown={event => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          if (!(event.target instanceof HTMLElement) || event.target.getAttribute('role') !== 'treeitem') return;
          const value = event.target.dataset.value;
          if (!value) return;
          event.preventDefault();
          if (value.startsWith('part:')) event.target.querySelector<HTMLButtonElement>('[data-part-select]')?.click();
          else if (!searching) tree.toggleExpanded(value);
        }} renderNode={({ node, expanded, elementProps }) => {
          const item = node as PartTreeNode;
          if (item.kind === 'part') {
            const shown = visible.has(item.part.id);
            const locallyShown = !hiddenParts.has(item.part.id);
            const hiddenWithEnvironment = hiddenEnvironment?.has(item.part.id);
            const numberId = `${id}-${item.ordinal}`;
            const active = selected === item.part.id;
            return <div {...elementProps} className={elementProps.className + ' part-tree-row'}>
              <Button type="button" className="part-tree-select" data-part-select size={compact ? 'sm' : 'xs'} px={8}
                variant={active ? 'light' : 'subtle'} justify="space-between"
                aria-label={item.part.name} aria-describedby={numberId} aria-pressed={active} disabled={!shown} {...drawerEscape}
                rightSection={active ? <Check size={14} aria-hidden="true" /> : !shown ? <EyeOff size={14} aria-hidden="true" /> : undefined}
                onClick={event => { event.stopPropagation(); onSelect(item.part, event.currentTarget); }}>
                <span className="part-tree-item">
                  <small id={numberId} className="part-tree-number" title={`№${item.number}`}>№{item.number}</small>
                  <span>{item.part.name}</span>
                </span>
              </Button>
              <label className="part-tree-visibility" onClick={event => event.stopPropagation()}>
                <Checkbox size={compact ? 'sm' : 'xs'} checked={locallyShown && !hiddenWithEnvironment}
                  indeterminate={locallyShown && !shown && !hiddenWithEnvironment} disabled={hiddenWithEnvironment}
                  aria-label={`Показывать деталь ${item.part.name}`} {...drawerEscape}
                  onChange={event => onPartVisibility(item.part.id, event.currentTarget.checked)} />
              </label>
            </div>;
          }
          const groupId = item.groupId;
          const hiddenWithEnvironment = hiddenBranches?.has(item.value);
          const locallyShown = groupId !== undefined && !hiddenGroups.has(groupId);
          return <div {...elementProps} className={elementProps.className + ' part-tree-row part-tree-branch'}>
            <ActionIcon type="button" variant="subtle" size={compact ? 44 : 34} className="part-tree-toggle"
              aria-label={(expanded ? 'Свернуть ' : 'Раскрыть ') + item.label} aria-expanded={expanded}
              disabled={searching} {...drawerEscape} onClick={event => {
                event.stopPropagation();
                tree.toggleExpanded(item.value);
              }}><ChevronRight size={16} aria-hidden="true" /></ActionIcon>
            <Text component="span" size={compact ? 'sm' : 'xs'} c={hiddenWithEnvironment ? 'dimmed' : undefined}
              className="part-tree-branch-name">{item.label}</Text>
            {groupId !== undefined && <label className="part-tree-visibility" onClick={event => event.stopPropagation()}>
              <Checkbox size={compact ? 'sm' : 'xs'} checked={locallyShown && !hiddenWithEnvironment}
                indeterminate={locallyShown && partVisibility.has(item.value) && !hiddenWithEnvironment} disabled={hiddenWithEnvironment}
                aria-label={`Показывать группу ${item.label}`} {...drawerEscape}
                onChange={event => onGroupVisibility(groupId, event.currentTarget.checked)} />
            </label>}
          </div>;
        }} />}
  </div>;
}
