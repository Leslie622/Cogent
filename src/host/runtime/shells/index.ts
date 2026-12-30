export {
  BackgroundShellService,
  isBackgroundShellEnabled,
  SHELL_AUTO_WAKE_LIMIT,
  SHELL_MAX_JOBS_PER_HOST,
  SHELL_MAX_JOBS_PER_SESSION,
  SHELL_MAX_WAIT_MS,
  SHELL_NOT_FOUND_ERROR,
  SHELL_START_HANDOFF_TIMEOUT_MS,
  SHELL_STOP_WAIT_MS,
  SHELL_TERMINAL_HISTORY_LIMIT,
  type BackgroundShellPorts,
  type ShellDeliveryOutcome,
  type ShellHostPrefixMessage,
  type ShellNotificationState,
  type ShellReadOutputInput,
  type ShellReadOutputResult,
  type ShellStartResult,
  type ShellStopResult,
  type StartBackgroundJobInput
} from './service'
export {
  SHELL_LIST_TOOL,
  SHELL_OUTPUT_TOOL,
  SHELL_STOP_TOOL,
  SHELL_TOOLS,
  createShellTools,
  formatBackgroundStartResult,
  shellToolDeclarations,
  type ShellToolsPort
} from './tools'
export { buildBackgroundShellEnv } from './environment'
export {
  SHELL_ACTIVE_BUFFER_BYTES,
  SHELL_DEFAULT_OUTPUT_BYTES,
  SHELL_MAX_OUTPUT_BYTES,
  SHELL_SETTLED_BUFFER_BYTES,
  ShellOutputBuffer,
  extractLocalPreviewUrls
} from './output-buffer'
export {
  SHELL_HOST_LOG_LIMIT,
  SHELL_LOG_MAX_BACKLOG_BYTES,
  SHELL_LOG_MAX_BYTES,
  ShellStorage,
  type StoredShellJob
} from './storage'
export { SUPERVISOR_SCRIPT } from './supervisor'
