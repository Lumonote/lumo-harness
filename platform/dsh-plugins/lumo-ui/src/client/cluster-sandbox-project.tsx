import { useEffect, useState } from 'react'

export type ProjectAction = 'tree' | 'snapshot' | 'import_zip' | 'export_zip'
export type ProjectCommand = { action: Exclude<ProjectAction, 'import_zip'> } | { action: 'import_zip'; file: File }
export const isSnapshot = (id: string) => /^snap-[0-9a-f]{32}$/u.test(id)
const utf8 = (value: string) => new TextEncoder().encode(value).byteLength
const zipLimit = 4 * 1024 * 1024

export function projectPath(path: string) {
  const parts = path.split('/')
  return utf8(path) <= 384 && parts.length <= 24 && parts.every(part =>
    part !== '' && utf8(part) <= 255 && !/^ |[. ]$|["'\\:*?|<>]|[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/u.test(part))
}

export function readArchive(file: File) {
  return new Promise<string>((resolve, reject) => {
    if (!file.size || file.size > zipLimit) { reject(new Error()); return }
    const reader = new FileReader()
    reader.onload = () => {
      const encoded = typeof reader.result === 'string' ? reader.result.split(',')[1] : ''
      if (encoded) resolve(encoded)
      else reject(new Error())
    }
    reader.onerror = reader.onabort = () => reject(new Error())
    reader.readAsDataURL(file)
  })
}

export function archiveBlob(encoded: string) {
  if (!encoded || encoded.length > Math.ceil(zipLimit / 3) * 4) throw new Error()
  const bytes = atob(encoded)
  if (bytes.length > zipLimit) throw new Error()
  return new Blob([Uint8Array.from(bytes, c => c.charCodeAt(0))], { type: 'application/zip' })
}

function Archive({ data }: { data: Blob }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    const link = URL.createObjectURL(data)
    setUrl(link)
    return () => URL.revokeObjectURL(link)
  }, [data])
  return url && <a href={url} download="workspace.zip">下载 workspace.zip（{data.size} 字节）</a>
}

interface ToolsProps {
  allows(action: ProjectAction): boolean
  files: string[] | undefined
  archive: Blob | undefined
  prepare(op: ProjectCommand): void
  selectPath(value: string): void
}
export function ProjectTools({ allows, files, archive, prepare, selectPath }: ToolsProps) {
  const [file, setFile] = useState<File>()
  const invalid = file && (!/\.zip$/iu.test(file.name) || !file.size || file.size > zipLimit)
  return <aside className="sb-files">
    <strong>项目工作区 · /work</strong>
    <div className="sb-toolbar">
      {allows('tree') && <button type="button" onClick={() => prepare({ action: 'tree' })}>查看文件树</button>}
      {allows('export_zip') && <button type="button" onClick={() => prepare({ action: 'export_zip' })}>导出 ZIP</button>}
      {allows('snapshot') && <button type="button" onClick={() => prepare({ action: 'snapshot' })}>创建快照</button>}
    </div>
    {allows('tree') && files && <div className="sb-tree" aria-label="项目文件">
      {files.length ? files.map(path => <button key={path} type="button" onClick={() => selectPath(path)}>{path}</button>) : <small>工作区为空。</small>}
    </div>}
    {allows('export_zip') && archive && <Archive data={archive} />}
    {allows('import_zip') && <>
      <div className="sb-row">
        <label>ZIP 文件<input type="file" accept=".zip,application/zip" onChange={e => setFile(e.target.files?.[0])} /></label>
        <button type="button" disabled={!file || !!invalid} onClick={() => file && prepare({ action: 'import_zip', file })}>导入 ZIP</button>
      </div>
      {invalid && <p role="alert">请选择非空且不超过 4 MiB 的 ZIP 文件。</p>}
      <small>压缩包上限 4 MiB，展开后限 16 MiB、1024 项。导入会覆盖同名文件。</small>
    </>}
  </aside>
}
