import type { PlannerAiSourceKind } from '../../../packages/web-model/src/planner-ai-source-types';
import { PlannerAiAttachment } from './PlannerAiAttachment';
import type { PlannerAiAttachmentProps, PlannerAiAttachmentState } from './PlannerAiAttachment';
import './planner-ai-sources.css';

export interface PlannerAiSourcesProps extends Pick<PlannerAiAttachmentProps, 'renderPage' | 'disabled' | 'onExpired'> {
  values: Partial<Record<PlannerAiSourceKind, PlannerAiAttachmentState>>;
  onChange(kind: PlannerAiSourceKind, value: PlannerAiAttachmentState | undefined): void;
  upload(kind: PlannerAiSourceKind, file: File, signal: AbortSignal): ReturnType<PlannerAiAttachmentProps['upload']>;
}

const sourceKinds = ['room-plan', 'furniture-diagram', 'reference'] as const satisfies readonly PlannerAiSourceKind[];

export function PlannerAiSources({ values, onChange, upload, renderPage, disabled, onExpired }: PlannerAiSourcesProps) {
  return <div className="planner-ai-sources" role="group" aria-label="Вложения к команде">
    {sourceKinds.map(kind => <PlannerAiAttachment key={kind} kind={kind} value={values[kind]} compact
      onChange={value => onChange(kind, value)} upload={(file, signal) => upload(kind, file, signal)}
      renderPage={renderPage} disabled={disabled} onExpired={onExpired} />)}
  </div>;
}
