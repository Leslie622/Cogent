/** Renderer业务形状直接消费协议/IPC唯一合同；不再维护手工镜像。 */
import type { METHOD_ACCESS, ProtocolMethods, ProtocolEvents, ChatMessage as ProtocolChatMessage, CustomProviderDef, ProviderOverrideDef } from '../protocol'
export type { SessionSummary, PermissionMode, ProjectSummary, TodoItem, SkillScope, SkillOrigin, SubmittedSkillRef, PluginSourceKind, PluginManifestFormat, PluginDiagnostic, PluginSkillComponent, PluginMcpComponent, PluginSurface, PluginDescriptor, PluginListResult, PluginDetail, SkillDiagnosticItem, SkillSummary, InspectEntryKind, InspectEntrySummary, InspectEntryDetail, ToolCallRecord, MessageUsage, SessionContextResult, SessionContextItemResult, SessionContextTextResult, SessionContextImageResult, SessionContextReplyResult, ContextPart, ContextPartKind, ContextItem, ContextPoint, ContextPiece, ContextPieceRole, ContextReplyGroup, ProviderSummary, ThinkingLevelMap, ThinkingFormat, DiscoveredModel, ModelSummary, ThinkingLevel, ThinkingLevelWithOff, ModelDef, ThinkingBudgetsOverride, ProviderCompatDef, CompactionParamsOverride, CustomProviderDef, ProviderOverrideDef } from '../protocol'
export type { McpExposure, McpServerDef, McpServerSummary, McpServerRuntimeStatus, McpToolInfo, McpPendingTrustFile, McpElicitationRequest } from './mcp'
export type { UsageBucket, UsageFilters, UsageSummaryParams, UsageTotals, UsageBucketRow, UsageSeriesKind, UsageSeriesPoint, UsageSeries, UsageModelSpeed, UsageDay, UsageSummaryResult, UsageSessionsParams, UsageSessionRow, UsageSessionsResult, UsageExportParams, UsageExportResult } from '../protocol'
export type { SettingsFile as AppSettingsFile, NotifyToastPayload, StorageUsageEntry, StorageUsageResult } from './ipc'
export type EngineMethod = { [M in keyof typeof METHOD_ACCESS]: typeof METHOD_ACCESS[M]['rendererAllowed'] extends true ? M : never }[keyof typeof METHOD_ACCESS]
export type EngineMethodParams = { [M in EngineMethod]: ProtocolMethods[M]['params'] }
export type EngineMethodResult = { [M in EngineMethod]: ProtocolMethods[M]['result'] }
type RendererEvents = ProtocolEvents & { 'host.disconnected': { message: string } }
export type EngineEvent = { [M in keyof RendererEvents]: { method: M; params: RendererEvents[M]; sequence?: number; jsonrpc?: '2.0' } }[keyof RendererEvents]
export interface ChatMessage extends ProtocolChatMessage { type?: undefined; placeholder?: boolean; compactionInRun?: boolean }
export interface CustomProvidersPayload { providers: CustomProviderDef[]; overrides: ProviderOverrideDef[] }
