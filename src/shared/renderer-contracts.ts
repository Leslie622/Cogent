/** Renderer业务形状直接消费协议/IPC唯一合同；不再维护手工镜像。 */
export type { SessionSelection, AppliedSessionSelection } from '../protocol'
import type { METHOD_ACCESS, ProtocolMethods, ProtocolEvents, ChatMessage as ProtocolChatMessage, CustomProviderDef, ProviderOverrideDef } from '../protocol'
export type { SessionSummary, PermissionMode, ProjectSummary, TodoItem, SkillScope, SkillOrigin, SubmittedSkillRef, PluginSourceKind, PluginManifestFormat, PluginDiagnostic, PluginSkillComponent, PluginMcpComponent, PluginSurface, PluginDescriptor, PluginListResult, PluginDetail, SkillDiagnosticItem, SkillSummary, InspectEntryKind, InspectEntrySummary, InspectEntryDetail, ToolCallRecord, MessageUsage, SessionContextResult, SessionContextItemResult, SessionContextTextResult, SessionContextImageResult, SessionContextReplyResult, ContextPart, ContextPartKind, ContextItem, ContextPoint, ContextPiece, ContextPieceRole, ContextReplyGroup, ProviderSummary, RewindComposerInput, ThinkingLevelMap, ThinkingFormat, DiscoveredModel, ModelSummary, ThinkingLevel, ThinkingLevelWithOff, ModelDef, ThinkingBudgetsOverride, SubagentActivity, SubagentCallRecord, SubagentState, SubagentStatus, SubagentOrigin, SubagentTurnOrigin, ShellJobStatus, ShellJobSummary, ShellOutputResult, ShellTurnOrigin, TurnOrigin, AgentDefinitionSummary, AgentDefinitionScope, AgentColor, AgentConfig, AgentModelOverride, AgentLimits, AgentReadResult, AgentSaveParams, ProviderCompatDef, CompactionParamsOverride, CustomProviderDef, ProviderOverrideDef } from '../protocol'
export type { HtmlRenderReference } from '../protocol'
export type { RetryState, RetryStatus, RetryScope, RetryCategory, CompactionReason } from '../protocol'
export type { SecretDelivery, SecretFieldParam, SecretRequestedEvent, SecretRespondAnswer, SecretResolveStatus } from '../protocol'
export { AGENT_LIMIT_BOUNDS, AGENT_COLORS, AGENT_MAX_TURNS_CAP, AGENT_INSTANCE_NAME_PATTERN, AGENT_DEFINITION_NAME_PATTERN, SKILL_TYPE_PREFIX } from '../protocol'
export type { McpExposure, McpServerDef, McpServerSummary, McpServerRuntimeStatus, McpToolInfo, McpPendingTrustFile, McpElicitationRequest } from './mcp'
export type { UsageBucket, UsageFilters, UsageSummaryParams, UsageTotals, UsageBucketRow, UsageSeriesKind, UsageSeriesPoint, UsageSeries, UsageModelSpeed, UsageDay, UsageSummaryResult, UsageSessionsParams, UsageSessionRow, UsageSessionBreakdownItem, UsageSessionDayPoint, UsageSessionShape, UsageSessionToolStat, UsageSessionToolWeek, UsageSessionSkillStat, UsageSessionsOverview, UsageSessionsResult } from '../protocol'
export type { SettingsFile as AppSettingsFile, NotifyToastPayload, StorageUsageEntry, StorageUsageResult } from './ipc'
export type EngineMethod = { [M in keyof typeof METHOD_ACCESS]: typeof METHOD_ACCESS[M]['rendererAllowed'] extends true ? M : never }[keyof typeof METHOD_ACCESS]
export type EngineMethodParams = { [M in EngineMethod]: ProtocolMethods[M]['params'] }
export type EngineMethodResult = { [M in EngineMethod]: ProtocolMethods[M]['result'] }
type RendererEvents = ProtocolEvents & { 'host.disconnected': { message: string } }
export type EngineEvent = { [M in keyof RendererEvents]: { method: M; params: RendererEvents[M]; sequence?: number; jsonrpc?: '2.0' } }[keyof RendererEvents]
export interface ChatMessage extends ProtocolChatMessage { type?: undefined; placeholder?: boolean; compactionInRun?: boolean }
export interface CustomProvidersPayload { providers: CustomProviderDef[]; overrides: ProviderOverrideDef[] }
