/** Only curated vendor packages/installers can be executed by the local manager. */
export interface CliRecipe {
  engineId: string
  method: 'npm' | 'trae' | 'antigravity'
  packageName?: string
  legacyPackageNames?: string[]
  binary: string
  binaryAliases?: string[]
  companions?: string[]
  allowScripts?: string[]
  minimumSpace: number
}

const npm = (engineId: string, packageName: string, binary: string, companions?: string[]): CliRecipe => ({
  engineId, method: 'npm', packageName, binary, ...(companions ? { companions } : {}), minimumSpace: 1024 ** 3,
})
// Only for resolving a previously installed ACP adapter when resuming old sessions.
export const LEGACY_DSH = npm('deepseek-harness', '@deepseek-ai/dsh', 'dsh')
export const CLI_RECIPES: readonly CliRecipe[] = [
  npm('codex', '@openai/codex', 'codex'),
  npm('claude-code', '@agentclientprotocol/claude-agent-acp', 'claude-agent-acp', ['@anthropic-ai/claude-code']),
  { ...npm('codex-acp', '@agentclientprotocol/codex-acp', 'codex-acp'), legacyPackageNames: ['@zed-industries/codex-acp'] },
  npm('gemini', '@google/gemini-cli', 'gemini'),
  npm('codebuddy', '@tencent-ai/codebuddy-code', 'codebuddy'),
  npm('github-copilot', '@github/copilot', 'copilot'),
  npm('opencode', 'opencode-ai', 'opencode'),
  npm('qwen-code', '@qwen-code/qwen-code', 'qwen'),
  { ...npm('qoder', '@qoder-ai/qodercli', 'qoder'), binaryAliases: ['qodercli'] },
  npm('zcode', 'zcode-acp-server', 'zcode-acp-server'),
  npm('minimax-code', '@minimax-ai/code', 'mcode'),
  npm('kimi-code', '@moonshot-ai/kimi-code', 'kimi'),
  npm('kilo', '@kilocode/cli', 'kilo'),
  { ...npm('grok-build', '@xai-official/grok', 'grok'), allowScripts: ['@xai-official/grok'] },
  { engineId: 'antigravity', method: 'antigravity', binary: process.platform === 'win32' ? 'agy.exe' : 'agy', minimumSpace: 1024 ** 3 },
  { engineId: 'trae', method: 'trae', binary: 'traecli', minimumSpace: 2 * 1024 ** 3 },
  { ...npm('openclaw', 'openclaw', 'openclaw'), allowScripts: ['openclaw'] },
  npm('pi', 'pi-acp', 'pi-acp', ['@earendil-works/pi-coding-agent']),
  { ...npm('oh-my-pi', '@oh-my-pi/pi-coding-agent', 'omp', ['bun']), allowScripts: ['bun'] },
]
export const CLI_VERSION = /^(?:latest|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u
export const RELEASE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
export const TRAE_INSTALLER = 'https://trae.cn/trae-cli/install_v2.sh'
export const NPM_REGISTRY = 'https://registry.npmjs.org'

export type CliJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export interface CliInstallation { releaseId: string; version: string; installedAt: string }
export interface CliInstallJob {
  id: string; action: 'install' | 'reinstall'; requestedVersion: string; status: CliJobStatus
  stage: string; startedAt: string; finishedAt?: string; log: string; error?: string
}
export interface CliToolView {
  latestOnly?: boolean
  engineId: string; supported: boolean; reason?: string; source: string
  directory: string; executable?: string; installation?: CliInstallation; job?: CliInstallJob
}
