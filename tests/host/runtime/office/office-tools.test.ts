/** 用真实作业子进程验证办公产物串联及会话/内容边界，不开放整个 Host 临时目录。 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OfficeRuntimeOwner } from '../../../../src/host/runtime/office/runtime-owner'
import { createOfficeTools, renderReceipt } from '../../../../src/host/runtime/office/tools'
import type { FileLeaseBridge } from '../../../../src/host/runtime/file-views/lease-bridge'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

// 1×1 PNG：渲染回执只关心图片能否被解析与计数，不关心内容。
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

function fixture(wideRoot = false, withCwd = false, supportsImage = false, metadata: 'complete' | 'missing' | 'conflict' = 'complete') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-office-artifacts-')))
  const workspace = join(root, 'workspace'), worker = join(root, 'worker.mjs')
  mkdirSync(workspace)
  // 模拟真实 Kit：文件名是渲染序号，元数据故意逆序，缺失/冲突不能回退猜页。
  writeFileSync(worker, `
    import {createInterface} from 'node:readline';
    import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
    import {join,basename} from 'node:path';
    const png=Buffer.from('${PNG_1X1}','base64');
    createInterface({input:process.stdin}).on('line',line=>{
      const frame=JSON.parse(line),outputDir=frame.params.outputDir;
      let files,details;
      if(frame.params.options){
        mkdirSync(join(outputDir,'pages'),{recursive:true});
        const pages=frame.params.options.pages?.length?frame.params.options.pages:[1,2];
        files=pages.map((page,index)=>{
          const relPath='pages/page-'+String(index+1).padStart(4,'0')+'.png',path=join(outputDir,relPath);
          writeFileSync(path,png);
          return {path,relPath,mime:'image/png',bytes:png.length};
        });
        let infos=pages.map((page,index)=>({relPath:files[index].relPath,page,width:1,height:1}));
        if('${metadata}'==='missing') infos=[];
        if('${metadata}'==='conflict') infos.push({...infos[0],page:8});
        details={pages:infos.reverse(),totalPages:8,sourceFormat:frame.params.input.path.split('.').pop(),pageLayout:'pdf'};
      }else{
        const path=join(outputDir,'result.'+(frame.params.targetFormat??'txt')),bytes=readFileSync(frame.params.input.path);
        writeFileSync(path,bytes);files=[{path,relPath:basename(path),mime:'text/plain',bytes:bytes.length}];
      }
      process.stdout.write(JSON.stringify({id:frame.id,ok:true,result:{outputDir,files,backend:'javascript',warnings:[],details}})+'\\n');
    });
  `)
  const owner = new OfficeRuntimeOwner({ hostRoot: root, workerPath: worker })
  cleanups.push(async () => { await owner.dispose(); rmSync(root, { recursive: true, force: true }) })
  const source = join(workspace, 'input.txt'); writeFileSync(source, 'original')
  const tools = (sessionId: string) => createOfficeTools({ sessionId, roots: () => [wideRoot ? root : workspace], ...(withCwd && { cwd: () => workspace }), owner, resolveGrant: () => undefined, leaseBridge: {} as FileLeaseBridge, modelSupportsImage: () => supportsImage, officeSkillsActive: () => true })
  const a = tools('a'), b = tools('b')
  const execute = (session: typeof a, name: string, params: Record<string, unknown>) => session.find(tool => tool.name === name)!.execute('test-call', params, undefined, undefined, {} as never)
  return { root, owner, source, a, b, execute, workspace }
}

describe('办公产物受控回流', () => {
  it('渲染回执陈述总页数与未渲染页，每张图前带页码标签；不替模型决定看哪些页', async () => {
    const receipt = renderReceipt({ images: [{ page: 2, width: 1650, height: 930 }, { page: 3, width: 1650, height: 930 }], total: 8, backend: 'libreoffice-uno', warnings: ['缺失字体：X'], outputDir: '/tmp/out', sourceFormat: 'xlsx', pageLayout: 'pdf' })
    expect(receipt.labels).toEqual(['第 2 页（1650×930 px）', '第 3 页（1650×930 px）'])
    expect(receipt.summary).toBe('xlsx 按最终 PDF 分页。文档共 8 页。本次渲染第 [2, 3] 页（2 张图）。未渲染 6 页：1, 4-8。后端 libreoffice-uno；缺失字体：X。产物：/tmp/out')
    expect(receipt.unrendered).toEqual([1, 4, 5, 6, 7, 8])
    expect(renderReceipt({ images: [{ page: 1 }], total: 1, backend: 'b', warnings: [], outputDir: 'o' }).summary).toBe('文档共 1 页。本次渲染第 [1] 页（1 张图）。全部页面已渲染。后端 b。产物：o')
    expect(renderReceipt({ images: [{ page: 4 }], backend: 'b', warnings: [], outputDir: 'o' }).summary).toContain('文档总页数未知')
    const { a, execute } = fixture(false, true, true)
    const rendered = await execute(a, 'office_render', { input: 'input.txt', pages: [2, 3] }) as { content: Array<{ type: string; text?: string }>; details: Record<string, unknown> }
    expect(rendered.content.map(item => item.type)).toEqual(['text', 'image', 'text', 'image', 'text'])
    expect(rendered.content[0].text).toBe('第 2 页（1×1 px）')
    expect(rendered.content.at(-1)?.text).toContain('文档共 8 页。本次渲染第 [2, 3] 页（2 张图）。未渲染 6 页：1, 4-8')
    expect(rendered.details).toMatchObject({ pages: [2, 3], totalPages: 8, unrenderedPages: [1, 4, 5, 6, 7, 8], imagesOmitted: false })
    const textOnly = fixture(false, true, false)
    const omitted = await execute(textOnly.a, 'office_render', { input: 'input.txt' }) as { content: Array<{ type: string; text?: string }>; details: Record<string, unknown> }
    expect(omitted.content.every(item => item.type === 'text')).toBe(true)
    expect(omitted.content[0].text).toContain('文档共 8 页。本次渲染第 [1, 2] 页（2 张图）。未渲染 6 页：3-8')
    expect(omitted.details).toMatchObject({ imagesOmitted: true, totalPages: 8 })
  })
  it('相对路径按会话 cwd 解析后仍受工作区根约束；未提供 cwd 时相对路径视为非法', async () => {
    const strict = fixture()
    await expect(strict.execute(strict.a, 'office_convert', { input: 'input.txt', targetFormat: 'pdf' })).rejects.toThrow('绝对路径')
    const { a, execute, workspace, root } = fixture(false, true)
    writeFileSync(join(root, 'outside.txt'), 'outside')
    await expect(execute(a, 'office_convert', { input: 'input.txt', targetFormat: 'pdf' })).resolves.toBeDefined()
    await expect(execute(a, 'office_convert', { input: join('..', 'outside.txt'), targetFormat: 'pdf' })).rejects.toThrow('不在会话工作区根内')
    expect(workspace).toBeTruthy()
  })

  it('非连续、倒序与重复页只按文件身份认领实际页码，忽略文件序号和元数据数组次序', async () => {
    const { a, execute } = fixture(false, true, true)
    const result = await execute(a, 'office_render', { input: 'input.txt', pages: [7, 2, 7] }) as { content: Array<{ type: string; text?: string }>; details: Record<string, unknown> }
    expect(result.content.filter(item => item.type === 'text').slice(0, 3).map(item => item.text)).toEqual(['第 7 页（1×1 px）', '第 2 页（1×1 px）', '第 7 页（1×1 px）'])
    expect(result.details).toMatchObject({ pages: [7, 2, 7], unrenderedPages: [1, 3, 4, 5, 6, 8] })
  })

  it.each(['missing', 'conflict'] as const)('页元数据 %s 时保留图片并明确页码未知，不把请求或文件序号当实际页码', async metadata => {
    const { a, execute } = fixture(false, true, true, metadata)
    const result = await execute(a, 'office_render', { input: 'input.txt', pages: [5] }) as { content: Array<{ type: string; text?: string }>; details: Record<string, unknown> }
    expect(result.content.some(item => item.type === 'image')).toBe(true)
    expect(result.content[0].text).toContain('页码未知')
    expect(result.content.at(-1)?.text).toContain('尚未确认渲染 8 页')
    expect(result.details).toMatchObject({ pages: [], unrenderedPages: [1, 2, 3, 4, 5, 6, 7, 8] })
  })
  it('宽工作区包含 Host 根时也不能绕过私有产物会话与摘要授权', async () => {
    const { owner, source, a, b, execute } = fixture(true)
    const result = await owner.convert({ path: source }, 'pdf', undefined, undefined, 'a')
    const path = result.files[0].path
    await expect(execute(b, 'office_render', { input: path })).rejects.toThrow('不是当前会话的办公产物')
    writeFileSync(path, 'tampered')
    await expect(execute(a, 'office_render', { input: path })).rejects.toThrow('办公产物已变化')
  })
  it('同会话可转换→渲染/重算；其他会话和同目录未登记文件被拒绝', async () => {
    const { owner, source, a, b, execute } = fixture()
    const converted = await execute(a, 'office_convert', { input: source, targetFormat: 'pdf' })
    const details = converted.details as { outputDir: string; files: string[] }
    const path = join(details.outputDir, details.files[0])
    expect(owner.resolveSessionOutput('a', path)).toMatchObject({ path, outputSessionId: 'a' })
    expect(owner.resolveSessionOutput('b', path)).toBeUndefined()
    await expect(execute(a, 'office_render', { input: path })).resolves.toBeDefined()
    await expect(execute(a, 'office_recalculate', { input: path })).resolves.toBeDefined()
    await expect(execute(a, 'office_update_fields', { input: path })).resolves.toBeDefined()
    await expect(execute(b, 'office_render', { input: path })).rejects.toThrow('不是当前会话的办公产物')
    const unregistered = join(details.outputDir, 'not-registered.pdf'); writeFileSync(unregistered, 'private')
    await expect(execute(a, 'office_render', { input: unregistered })).rejects.toThrow('不是当前会话的办公产物')
    expect(readFileSync(source, 'utf8')).toBe('original')
  })

  it('同长度篡改既不能回流，也不能被缓存冒充原版；自行完成同内容作业才获授权', async () => {
    const { owner, source, a, b, execute } = fixture()
    const original = await owner.convert({ path: source }, 'pdf', undefined, undefined, 'a')
    const path = original.files[0].path
    writeFileSync(path, 'tampered')
    await expect(execute(a, 'office_render', { input: path })).rejects.toThrow('办公产物已变化')
    const repeated = await owner.convert({ path: source }, 'pdf', undefined, undefined, 'a')
    expect(repeated.files[0].path).not.toBe(path)
    expect(readFileSync(repeated.files[0].path, 'utf8')).toBe('original')
    await expect(execute(b, 'office_render', { input: repeated.files[0].path })).rejects.toThrow('不是当前会话的办公产物')
    const own = await execute(b, 'office_convert', { input: source, targetFormat: 'pdf' })
    const ownDetails = own.details as { outputDir: string; files: string[] }
    const ownPath = join(ownDetails.outputDir, ownDetails.files[0])
    expect(ownPath).not.toBe(repeated.files[0].path)
    await expect(execute(b, 'office_render', { input: repeated.files[0].path })).rejects.toThrow('不是当前会话的办公产物')
    await expect(execute(b, 'office_render', { input: ownPath })).resolves.toBeDefined()
    await owner.dispose()
    expect(existsSync(path)).toBe(false)
    expect(owner.resolveSessionOutput('a', path)).toBeUndefined()
  })

  it('目录链接按真实路径认权限；链接改指其他目录不能继承旧产物身份', async () => {
    const { root, owner, source, a, b, execute } = fixture()
    const result = await owner.convert({ path: source }, 'pdf', undefined, undefined, 'a')
    const alias = join(root, 'alias'), fileName = result.files[0].relPath
    symlinkSync(result.outputDir, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(execute(a, 'office_render', { input: join(alias, fileName) })).resolves.toBeDefined()
    await expect(execute(b, 'office_render', { input: join(alias, fileName) })).rejects.toThrow('不是当前会话的办公产物')
    const other = join(root, 'other'); mkdirSync(other); writeFileSync(join(other, fileName), 'original')
    // Windows junction 用 rmdir 删除链接本身，不跟随目录；POSIX symlink 同样只移除链接。
    rmSync(alias)
    symlinkSync(other, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(execute(a, 'office_render', { input: join(alias, fileName) })).rejects.toThrow('不是当前会话的办公产物')
  })
})
