/** Host 与模型编辑器共用的离线能力判断。能力声明、协议适配与凭据可用性分别判断。 */
export const DEEPSEEK_SEARCH_PROVIDER_ID = 'deepseek-official'
export const DEEPSEEK_SEARCH_DEFAULT_MODEL = 'deepseek-flash'

export function isOfficialDeepSeekBaseUrl(baseUrl?: string, api?: string): boolean {
  if (!baseUrl) return false
  let url: URL
  try { url = new URL(baseUrl) } catch { return false }
  if (url.origin !== 'https://api.deepseek.com' || url.username || url.password || url.search || url.hash) return false
  const path = url.pathname.replace(/\/$/, '')
  if (path === '' || path === '/v1') return api === undefined || api === 'openai-completions'
  if (path === '/anthropic' || path === '/anthropic/v1') return api === undefined || api === 'anthropic-messages'
  return false
}

/** 首批核对过工具版本与结算方式的模型。未适配的网关可保存声明，不能据此转发凭据。 */
export function hasDeepSeekSearchAdapter(model: { id: string; baseUrl?: string; api?: string }): boolean {
  return (model.id === DEEPSEEK_SEARCH_DEFAULT_MODEL || model.id === 'deepseek-v4-pro') &&
    isOfficialDeepSeekBaseUrl(model.baseUrl, model.api)
}
