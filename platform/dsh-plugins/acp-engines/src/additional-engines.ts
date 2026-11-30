import type { EngineDefinition } from './registry.ts'

/** Vendor ACP entry points; ZCode explicitly uses a community adapter.
 * Keep documentation beside each command so installation and protocol changes can be checked. */
export const ADDITIONAL_ENGINES: readonly EngineDefinition[] = [
  {
    id: 'deepseek-harness', label: 'DeepSeek Harness', provider: 'deepseek', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'dsh', args: ['--profile', 'acp'] }],
    homepage: 'https://github.com/deepseek-ai/deepseek-harness',
    authHint: '使用 dsh 的 acp profile；请先配置 DeepSeek API Key 或该 profile 的模型与认证。',
  },
  {
    id: 'qoder', label: 'Qoder', provider: 'qoder', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'qoder', args: ['--acp'] }, { bin: 'qodercli', args: ['--acp'] }],
    homepage: 'https://docs.qoder.com/cli/acp',
    authHint: '需要先执行 qoder login；旧版 CLI 可使用 qodercli login。',
  },
  {
    id: 'zcode', label: 'ZCode', provider: 'zcode', protocol: 'acp', integration: 'community-adapter',
    commands: [{ bin: 'zcode-acp-server', args: [] }, { bin: 'zcode-acp', args: [] }],
    homepage: 'https://github.com/william0wang/zcode-acp',
    authHint: '通过社区 zcode-acp-server 适配器接入；仍需安装并登录 ZCode 桌面应用，适配器不会代替 ZCode 本体。',
  },
  {
    id: 'grok-build', label: 'Grok Build', provider: 'grok', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'grok', args: ['agent', 'stdio'] }],
    homepage: 'https://github.com/xai-org/grok-build',
    authHint: '请先安装 Grok Build 并执行 grok login；使用 grok agent stdio 的 ACP 入口。',
  },
  {
    id: 'cursor', label: 'Cursor', provider: 'cursor', protocol: 'acp', integration: 'native',
    authMethod: 'cursor_login',
    commands: [{ bin: 'cursor-agent', args: ['acp'] }, { bin: 'agent', args: ['acp'] }],
    homepage: 'https://cursor.com/docs/cli/acp',
    authHint: '需要安装支持 ACP 的 Cursor CLI，并先执行 agent login（或 cursor-agent login）。',
  },
  {
    id: 'minimax-code', label: 'MiniMax Code', provider: 'minimax', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'mcode', args: ['acp'] }],
    homepage: 'https://github.com/MiniMax-AI/minimax-code',
    authHint: '需要先运行 mcode 完成登录；沿用 MiniMax Code 自身账户与模型配置。',
  },
  {
    id: 'kimi-code', label: 'Kimi Code', provider: 'kimi', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'kimi', args: ['acp'] }],
    homepage: 'https://github.com/MoonshotAI/kimi-code',
    authHint: '需要先运行 kimi 完成登录；使用 Kimi Code 的 kimi acp 入口。',
  },
  {
    id: 'cline', label: 'Cline', provider: 'cline', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'cline', args: ['--acp'] }],
    homepage: 'https://docs.cline.bot/cline-cli/acp-editor-integrations',
    authHint: '需要先运行 cline 配置供应商与模型。',
  },
  {
    id: 'auggie', label: 'Auggie', provider: 'augment', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'auggie', args: ['--acp'] }],
    homepage: 'https://docs.augmentcode.com/cli/acp',
    authHint: '需要先执行 auggie login 完成 Augment 账户登录。',
  },
  {
    id: 'goose', label: 'Goose', provider: 'goose', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'goose', args: ['acp'] }],
    homepage: 'https://block.github.io/goose/docs/guides/acp-clients/',
    authHint: '需要先执行 goose configure 配置供应商与模型。',
  },
  {
    id: 'mistral-vibe', label: 'Mistral Vibe', provider: 'mistral', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'vibe-acp', args: [] }],
    homepage: 'https://docs.mistral.ai/mistral-vibe/integrations/acp',
    authHint: '需要安装带 vibe-acp 的 Mistral Vibe，并配置其账户或 MISTRAL_API_KEY。',
  },
  {
    id: 'kilo', label: 'Kilo Code', provider: 'kilo', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'kilo', args: ['acp'] }],
    homepage: 'https://kilo.ai/docs/cli/acp',
    authHint: '需要先运行 kilo 完成登录并配置模型。',
  },
  {
    id: 'junie', label: 'Junie CLI', provider: 'junie', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'junie', args: ['--acp', 'true'] }],
    homepage: 'https://www.jetbrains.com/help/junie-cli/acp.html',
    authHint: '需要安装 Junie CLI 并完成 JetBrains 账户登录。',
  },
  {
    id: 'droid', label: 'Factory Droid', provider: 'factory', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'droid', args: ['exec', '--output-format', 'acp'] }],
    homepage: 'https://docs.factory.ai/cli/acp/overview',
    authHint: '需要先运行 droid 完成 Factory 账户登录。',
  },
]
