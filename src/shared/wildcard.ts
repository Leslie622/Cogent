/** MCP工具暴露模式只支持星号；双指针匹配避免把用户模式编译成指数回溯正则。 */
export function wildcardMatches(pattern: string, value: string): boolean {
  let token = 0, index = 0, star = -1, retry = 0
  while (index < value.length) {
    if (token < pattern.length && pattern[token] === value[index]) { token++; index++; continue }
    if (pattern[token] === '*') { star = token++; retry = index; continue }
    if (star >= 0) { token = star + 1; index = ++retry; continue }
    return false
  }
  while (pattern[token] === '*') token++
  return token === pattern.length
}
