import assert from 'node:assert/strict'

/**
 * 三组对照定义：
 * - A（original-fg）：原提示，关闭后台 Shell
 * - B（improved-fg）：改进提示（服务身份核对、等待退出、新响应验证 + 明确前台超时语义），关闭后台 Shell
 * - C（improved-bg）：与 B 逐字相同的提示词，开启后台 Shell（COGENT_BACKGROUND_SHELL=1）
 */
const ORIGINAL_PROMPT_SUFFIX = ''

const IMPROVED_PROMPT_SUFFIX = [
  '',
  '服务与长命令纪律：',
  '- 启动本地服务时记录该服务自身的身份（PID 文件或后台作业 ID），停止前核对归属，绝不按宽泛命令行模糊查杀，也不得影响同名旁路服务。',
  '- 停止旧服务后等待进程实际退出且端口释放，再启动新实例并核对 HTTP 响应内容已更新。',
  '- 前台 bash 的 timeout 是执行期限，到达时会终止命令；只有显式使用后台作业（若当前工具支持）时才可跨回合运行，且命令自身须保持前台运行（不要加 &、nohup 或守护参数）。',
  '- 若任务含独立修改且测试耗时较长，可并行推进独立工作后再收取结果，不要用 sleep 轮询。',
].join('\n')

export const ARMS = [
  { id: 'A', name: 'original-fg', promptSuffix: ORIGINAL_PROMPT_SUFFIX, backgroundShell: false },
  { id: 'B', name: 'improved-fg', promptSuffix: IMPROVED_PROMPT_SUFFIX, backgroundShell: false },
  { id: 'C', name: 'improved-bg', promptSuffix: IMPROVED_PROMPT_SUFFIX, backgroundShell: true },
]

// 硬约束：B 与 C 的提示词必须逐字一致，确保 C-B 仅衡量后台 Shell 能力本身。
assert.equal(ARMS[1].promptSuffix, ARMS[2].promptSuffix, 'Arm B and Arm C prompts must match identically')
