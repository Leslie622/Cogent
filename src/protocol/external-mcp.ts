/** 对外工具面与Host授权共用的唯一委托清单，不能从write档推导任意管理能力。 */
export const EXTERNAL_MCP_TOOLS = {
  cogent_status: { method: 'initialize', write: false },
  cogent_projects_list: { method: 'project.list', write: false },
  cogent_sessions_list: { method: 'session.list', write: false },
  cogent_session_messages: { method: 'session.messages', write: false },
  cogent_models_list: { method: 'models.list', write: false },
  cogent_inspect_entries: { method: 'inspect.entries', write: false },
  cogent_session_create: { method: 'session.create', write: true },
  cogent_session_submit: { method: 'agent.submit', write: true },
  cogent_session_abort: { method: 'agent.abort', write: true },
  cogent_approval_respond: { method: 'approval.respond', write: true },
  cogent_question_respond: { method: 'question.respond', write: true },
  cogent_plan_respond: { method: 'plan.respond', write: true },
  cogent_session_set_permission: { method: 'session.setPermission', write: true },
  cogent_session_set_plan_mode: { method: 'session.setPlanMode', write: true }
} as const

export function externalMcpAllows(method: string, allowWrites: boolean): boolean {
  return Object.values(EXTERNAL_MCP_TOOLS).some(spec => spec.method === method && (!spec.write || allowWrites))
}
