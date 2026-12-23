export {
  mountShipboxFeedback,
  type FeedbackNotification,
  type FeedbackOpenTarget,
  type FrontendErrorMeta,
  type ShipboxFeedbackHandle,
  type ShipboxFeedbackOptions,
  type ShipboxFeedbackState,
  type WidgetPhase,
} from './widget.ts';
export {
  createWidgetI18n,
  EN_STRINGS,
  resolveWidgetLocale,
  ZH_STRINGS,
  type WidgetI18n,
  type WidgetLocale,
  type WidgetLocaleOption,
  type WidgetStrings,
} from './i18n.ts';
export {
  installDiagnosticsCollector,
  type CriticalErrorEvent,
  type CriticalErrorListener,
  type DiagnosticsCollector,
  type DiagnosticsCollectorOptions,
} from './diagnostics.ts';
export {
  createErrorBeacon,
  type ErrorBeacon,
  type ErrorBeaconOptions,
} from './error-beacon.ts';
export {
  CAPTURE_OVERALL_TIMEOUT_MS,
  captureViewportCanvas,
  captureViewportWithMeta,
  extractAnchorsForAnnotation,
  renderAnnotatedDataUrl,
  renderThumbDataUrl,
  type CaptureFailureReason,
  type ViewportCaptureOutcome,
} from './capture.ts';
export type {
  AssetSummary,
  ConsoleErrorEntry,
  ElementAnchor,
  FailedRequestEntry,
  FeedbackAnnotation,
  FeedbackContext,
  FeedbackDiagnostics,
  FeedbackEvidenceInput,
  FeedbackKind,
  FeedbackSubmissionInput,
  FeedbackViewport,
  ReporterThreadDetail,
  ReporterThreadSummary,
} from '../../core/src/types.ts';
