export { planWebTurn } from './planner.js';
export type { DimensionReviewCommand, DimensionReviewDraft, DimensionGroup, DimensionSource, DimensionValue } from './dimension-review-types.js';
export { generalReviewIsLocal } from './dimension-general.js';
export { needsDimensionReviewImages, readDimensionCorrections } from './dimension-review-edits.js';
export { designWebFurniture } from './design-web-furniture.js';
export { localRevisionEdit, planLocalRevisionEdit } from './local-revision-edit.js';
export { applyPartDecor, type PartDecorRequest } from './part-appearance-edit.js';
export { reviewedCaseworkInput } from './dimension-casework.js';
export { measuredHandleDraft, measuredHandleReply, measuredHandleSide } from './measured-handle-review.js';
export { approvesCaseworkDoorPair, needsCaseworkSource, requestsCaseworkConstruction } from './casework-construction-edit.js';
export { requestsReferenceRepair } from './appearance-review.js';
export { hasWrittenDeskUnderframe } from './compound-desk-underframe-evidence.js';
export { verifyCompoundFiles, type CompoundPhotoPlan } from './compound-design.js';
export type { CaseworkInput } from './fast-casework.js';
export { normalizePhotoReviewGroups, normalizeStoredPhotoReview } from './photo-review-calibration.js';
export { revisionReferenceImages, isRetryText, isPureEstimateApproval } from './reference-context.js';
export { kitchenRevisionEvidence, requestedKitchenEvidenceRevision } from './kitchen-revision-evidence.js';
export type { KitchenRevisionEvidence } from './kitchen-revision-evidence.js';
export {listWebModels,DEFAULT_WEB_MODEL} from './model-catalog.js';
export {
  createDecorCatalog, decorSlug, decorTextureParams, defaultDecorCatalog,
  type DecorCatalog, type DecorCategory, type DecorEntry, type DecorImage, type DecorLook,
  type DecorPage, type DecorPageQuery, type DecorRecord,
} from './decor-catalog.js';
export type { WebTurnInput, WebTurnResult, WebTurnExecution } from './planner.js';
export { compileFastCasework, type FastCaseworkView } from './fast-casework.js';
export type { FastCaseworkCheck } from './fast-casework-verify.js';
export { withProviderReceipts } from './provider-receipt.js';
export { reviewBuiltArtifact, type ArtifactReview } from './review-built-artifact.js';
export { checkpointKey, withTurnCheckpoints } from './validated-step-cache.js';
export { clarificationFrameSchema, compoundClarificationReference, type ClarificationFrame } from './clarification-reference.js';
export { compoundPhotoScaleQuestion, compoundScaleReading, isPhotoScaleClarification } from './reference-context.js';
export { cadSchemaDiagnostic } from './cad-schema-diagnostic.js';
export type { ProviderCallReceipt } from './provider-receipt.js';
export type {WebActivity,WebStage,ActivityReporter} from './activity.js';
export {
  changeWebMaterial,
  demoWebSpec,
  finishOptions,
  materialOptions,
  webSpecSchema,
} from './spec.js';
export type { WebSpec, Scene, ScenePanel } from './spec.js';
export {
  calculateProductionSheet, type ProductionSheet, type ProductionPanelRow, type ProductionMaterialRow,
  type ProductionSheetTotals,
} from './production-sheet.js';
export { calculateProductionChecks } from './production-checks.js';
export type { ProductionChecks, ProductionCheckKind, ProductionCheckStatus, ProductionFinding } from './production-checks-types.js';
export { createPartDrawing, listPanelDrawings } from './part-drawing.js';
export { renderPartDrawingSvg } from './part-drawing-svg.js';
export type { PanelDrawing, PanelDrawingEntry, PanelDrawingView } from './part-drawing-types.js';
export { createAssemblyDocumentPlan, createAssemblyDocumentRenderer, renderAssemblyViewSvg } from './assembly-documents.js';
export { DrawingFormatLimit, DrawingFormatUnavailable, renderDrawingPng, renderDrawingsPdf } from './drawing-formats.js';
export type {
  AssemblyDocumentPlan, AssemblyDocumentScope, AssemblyDocumentView, AssemblyPackageFormat, DrawingFileFormat,
} from './assembly-document-types.js';
export { photoPreviewView } from './verify-photo-projection.js';
export { loadPublishedRates } from './estimate.js';
import { estimateScene, type RateSnapshot } from './estimate.js';
import { compileScene } from './scene.js';
import { makeGlb } from './glb.js';
import { verifyGlbParts } from './verify-glb.js';
import { verifySharedSides } from './shared-sides.js';
import { deriveMotions } from './motion.js';
import { libraryInstance } from './library.js';
import type { Scene, WebSpec } from './spec.js';

export const PREVIEW_VERSION = 4;
export { makeGlb };
export { listTextureAssets } from './texture-library.js';
export function previewScene(scene: Scene, spec: WebSpec): Scene {
  if (scene.motions) return scene;
  const inferred = deriveMotions(scene, spec);
  const library = (spec.assemblies ?? []).flatMap(
    (a) => libraryInstance(a).motions ?? [],
  );
  const parts = new Set(
    library.flatMap((m) => m.tracks.flatMap((t) => t.partIds)),
  );
  return {
    ...scene,
    motions: [
      ...inferred.filter(
        (m) => !m.tracks.some((t) => t.partIds.some((id) => parts.has(id))),
      ),
      ...library,
    ],
  };
}

export function compileWebModel(spec: WebSpec, rates?: RateSnapshot | null) {
  verifySharedSides(spec.modules);
  const scene = compileScene(spec);
  const glb=makeGlb(scene);
  verifyGlbParts(glb,scene);
  return {
    scene,
    estimate: estimateScene(scene, spec, rates ?? undefined),
    glb,
  };
}
