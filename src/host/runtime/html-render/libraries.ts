/**
 * 随包图表库清单（对话内 HTML 可视化）：Host 只把清单里按摘要核验过的库字节内联进页面。
 *
 * 清单与库文件随包放在 resources/html-render/，目录由 Main 经 COGENT_HTML_RENDER_DIR 传入。清单外的
 * 地址、摘要不符或字节含 `</script` 的库一律不可用——失败原因列出可用库，不联网补取，也不读目录里
 * 清单之外的文件。装载一次、进程内不变：库字节因此不随应用升级变化，快照自包含。
 *
 * 库可以带随包桥接脚本（如把页面主题登记成库的主题）：同样按字节数与摘要核验，紧跟在库之后内联；
 * 桥接不可用只影响它自己，库照常可用。
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { HTML_RENDER_LIMITS } from '../../../protocol'

// 只是清单所在目录里的文件名：没有路径分隔与盘符，取不到目录之外的字节
const scriptFileFields = () => ({
  file: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,119}\.js$/),
  bytes: z.number().int().positive().max(HTML_RENDER_LIMITS.libraryBytes),
  sha256: z.string().regex(/^[a-f0-9]{64}$/)
})
const scriptFile = z.object(scriptFileFields())

const manifestSchema = z.object({
  version: z.literal(1),
  libraries: z.array(z.object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
    version: z.string().min(1).max(40),
    ...scriptFileFields(),
    license: z.string().min(1).max(64),
    urls: z.array(z.string().max(512).refine((url) => /^https:\/\/[^\s]+$/.test(url))).min(1).max(32),
    /** 紧跟在库之后内联的桥接脚本；usage 是写进工具说明的用法 */
    bridges: z.array(scriptFile.extend({ usage: z.string().min(1).max(400) })).max(4).optional()
  })).min(1).max(16)
})

/** 随包的桥接脚本：核验过的字节原文与给模型看的用法。 */
export interface HtmlRenderLibraryBridge {
  readonly script: string
  readonly usage: string
}

export interface HtmlRenderLibrary {
  readonly name: string
  readonly version: string
  /** 模型在页面里写的脚本地址；缺省写法是第一项 */
  readonly urls: readonly string[]
  /** 核验过的库字节原文，可整体放进内联 script 元素 */
  readonly script: string
  /** 紧跟在库之后内联的桥接脚本（按清单顺序） */
  readonly bridges: readonly HtmlRenderLibraryBridge[]
}

export class HtmlRenderLibraryCatalog {
  constructor(
    readonly libraries: readonly HtmlRenderLibrary[],
    /** 装载诊断：清单缺失或某个库不可用的原因，随失败原因交给模型 */
    readonly problems: readonly string[]
  ) {}

  /** 目录未传入或尚未装载：没有任何库可用 */
  static readonly empty = new HtmlRenderLibraryCatalog([], [])

  /** 脚本地址 → 库；清单外的地址一律 undefined（不解析重定向、不补全版本）。 */
  resolve(url: string): HtmlRenderLibrary | undefined {
    return this.libraries.find((library) => library.urls.includes(url))
  }

  /** 工具说明与失败原因里的可用库写法：每个库一行，桥接脚本的用法跟在它后面。 */
  describe(): string {
    return this.libraries
      .map((library) => [`${library.name} ${library.version}：<script src="${library.urls[0]}"></script>`, ...library.bridges.map((bridge) => `  ${bridge.usage}`)])
      .map((lines) => lines.join('\n'))
      .join('\n')
  }
}

/** 读清单目录里的一个脚本文件并核验：字节数、摘要，以及能整体放进内联 script 元素。 */
async function verifiedScript(dir: string, entry: z.infer<typeof scriptFile>, label: string): Promise<string> {
  const bytes = await readFile(join(dir, entry.file))
  if (bytes.byteLength !== entry.bytes) throw new Error(`${label}字节数与清单不符（${bytes.byteLength} ≠ ${entry.bytes}）`)
  if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error(`${label}摘要与清单不符`)
  // 整个元素被替换成内联 script：字节里出现结束标签或 HTML 注释起始会截断或改写脚本
  const script = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (/<\/script/i.test(script) || /<!--/.test(script)) throw new Error(`${label}含 </script 或 <!--，不能内联`)
  return script
}

/** 读清单并逐个核验库字节；单个库不可用只影响它自己，问题进 problems。 */
export async function loadHtmlRenderLibraryCatalog(dir: string | undefined): Promise<HtmlRenderLibraryCatalog> {
  if (dir === undefined) return new HtmlRenderLibraryCatalog([], ['未提供随包图表库目录'])
  const problems: string[] = []
  const libraries: HtmlRenderLibrary[] = []
  try {
    const manifest = manifestSchema.parse(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')))
    const names = new Set<string>()
    for (const entry of manifest.libraries) {
      try {
        if (names.has(entry.name)) throw new Error('清单里库名重复')
        const script = await verifiedScript(dir, entry, '库文件')
        names.add(entry.name)
        const bridges: HtmlRenderLibraryBridge[] = []
        for (const bridge of entry.bridges ?? []) {
          try {
            bridges.push({ script: await verifiedScript(dir, bridge, '桥接文件'), usage: bridge.usage })
          } catch (error) {
            problems.push(`图表库 ${entry.name}@${entry.version} 的桥接 ${bridge.file} 不可用：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        libraries.push({ name: entry.name, version: entry.version, urls: [...entry.urls], script, bridges })
      } catch (error) {
        problems.push(`图表库 ${entry.name}@${entry.version} 不可用：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  } catch (error) {
    problems.push(`随包图表库清单不可用：${error instanceof Error ? error.message : String(error)}`)
  }
  return new HtmlRenderLibraryCatalog(libraries, problems)
}
