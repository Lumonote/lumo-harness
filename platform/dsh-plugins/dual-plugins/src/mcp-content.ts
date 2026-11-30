/** Trusted handlers may return native MCP content, including inline screenshots. JSON arguments cannot forge this marker. */
const marker = Symbol('lumo.mcp-content')
export interface McpContent { content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>; isError?: boolean }
export function mcpContent(value: McpContent): { [marker]: McpContent } { return { [marker]: value } }
export function readMcpContent(value: unknown): McpContent | undefined {
  return value !== null && typeof value === 'object' && marker in value ? (value as { [marker]: McpContent })[marker] : undefined
}
