/** Layer 4 Runtime boundary: parameter degradation and retry attribution hooks. */
export {
  canonicalContextWindowValue,
  CONTEXT_WINDOW_LABELS,
  isQoderSdkWorkerRemoved,
  isRetryableStartupArgError,
  modelEffortSuffix,
  qoderContextWindowArg,
  resolveContextDegradation,
  resolveEffortDegradation,
  resolveProviderCapabilities,
  type ParamDegradation,
  type ParamResolution,
  type ProviderCapabilitySpec,
} from "../../../shared/capabilities.js"
export {
  cliErrorHeadline,
  describeCliError,
  formatRetryAfter,
  normalizeCliInvocationError,
  parseCliInvocationError,
} from "../../../shared/cli-error.js"
