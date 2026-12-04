/** 文件库只读取装配时注入的事实快照，避免文件客户端、导航owner与store互相初始化。 */
interface FileWorkspaceSnapshot { activeScopeId: string; scopes: Readonly<Record<string, { projectId?: string; grantIds: string[] } | undefined>> }
let workspace: () => FileWorkspaceSnapshot = () => ({ activeScopeId: '', scopes: {} })
let projectRoots: (id: string | undefined) => readonly string[] | undefined = () => undefined
export function bindFileWorkspace(read: () => FileWorkspaceSnapshot): void { workspace = read }
export function bindFileProjectRoots(read: (id: string | undefined) => readonly string[] | undefined): void { projectRoots = read }
export function fileWorkspaceSnapshot(): FileWorkspaceSnapshot { return workspace() }
export function fileProjectRoots(id: string | undefined): readonly string[] | undefined { return projectRoots(id) }
