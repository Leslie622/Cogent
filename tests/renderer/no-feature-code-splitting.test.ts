/** 守卫：渲染层功能代码不分包（依据 docs/决定.md「渲染层功能代码不分包」）。
 *  2026-11-30 实测：启动遮罩等的是 Host（页面脚本加载与求值远早于 Host 就绪），
 *  功能分包换不来启动收益，只换来设置、搜索、工作区面板与各查看器首次打开的等代码空窗。
 *  因此 src/renderer/src 禁止组件级 React.lazy 与运行时动态 import()；库内部按需加载
 *  （Shiki 语言包、Mermaid 图表、WASM、pdf.js worker）不在扫描范围，类型位置的
 *  import('...') 是 ImportTypeNode 而非调用，不会误报。确需新增动态加载时，
 *  先更新决定条目，再把文件与理由登记进下方例外清单。 */
import { expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const rendererRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'renderer', 'src')

/** 允许的例外：renderer/src 内的 POSIX 相对路径 → 理由（当前为空） */
const EXCEPTIONS = new Map<string, string>([])

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return listSourceFiles(full)
    return /\.tsx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) ? [full] : []
  })
}

interface Violation { file: string; line: number; rule: string }

const violations: Violation[] = []
for (const path of listSourceFiles(rendererRoot)) {
  const rel = relative(rendererRoot, path).replaceAll('\\', '/')
  if (EXCEPTIONS.has(rel)) continue
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, /\.tsx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const locate = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart()).line + 1
  const visit = (node: ts.Node): void => {
    // 从 react 引入 lazy：组件级分包的入口写法
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === 'react'
      && node.importClause?.namedBindings !== undefined && ts.isNamedImports(node.importClause.namedBindings)
      && node.importClause.namedBindings.elements.some((element) => (element.propertyName ?? element.name).text === 'lazy')) {
      violations.push({ file: rel, line: locate(node), rule: '从 react 引入 lazy（组件级分包）' })
    }
    // React.lazy(...)：未解构的等价写法
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'lazy' && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'React') {
      violations.push({ file: rel, line: locate(node), rule: 'React.lazy(...)（组件级分包）' })
    }
    // 运行时动态 import()：表达式位置的调用（类型注解走 ImportTypeNode，不经过这里）
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      violations.push({ file: rel, line: locate(node), rule: '运行时动态 import()' })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

it('渲染层功能代码不分包：无组件级 lazy 与运行时动态 import', () => {
  expect(violations.map((v) => `${v.file}:${v.line} ${v.rule}`)).toEqual([])
})
