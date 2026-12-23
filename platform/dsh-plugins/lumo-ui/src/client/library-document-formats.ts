import DOMPurify from 'dompurify'
export type EditableFormat = 'docx' | 'xlsx' | 'markdown' | 'html'
export function editableFormat(filename: string): EditableFormat | undefined {
  const ext = filename.split('.').pop()?.toLowerCase()
  return ext === 'docx' || ext === 'xlsx' ? ext : ext === 'md' || ext === 'markdown' ? 'markdown' : ext === 'html' || ext === 'htm' ? 'html' : undefined
}
export function cleanDocumentHtml(value: string): string {
  return DOMPurify.sanitize(value, {
    ALLOWED_TAGS: 'p br div span strong b em i u s h1 h2 h3 h4 h5 h6 ul ol li blockquote pre code table thead tbody tfoot tr th td a hr'.split(' '),
    ALLOWED_ATTR: ['title', 'colspan', 'rowspan', 'href'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
    ALLOWED_URI_REGEXP: /^(?:https?:\/\/|mailto:|#)/iu,
  })
}
export function decodeDocumentContent(content: string): Uint8Array<ArrayBuffer> {
  // Uint8Array.from(string, ...) first materializes one element per byte.
  const binary = atob(content)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}
export function downloadDocument(bytes: Uint8Array<ArrayBuffer>, filename: string): void {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' })), link = document.createElement('a')
  link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
}
