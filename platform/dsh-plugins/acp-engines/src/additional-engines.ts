import type { EngineDefinition } from './registry.ts'

/** Vendor ACP entry points and explicitly identified community adapters.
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
    authHint: '首次使用请运行 grok login 完成登录。',
  },
  {
    id: 'antigravity', label: 'Antigravity', provider: 'google', protocol: 'acp', integration: 'native',
    commands: [{ bin: process.platform === 'win32' ? 'agy.exe' : 'agy', args: ['acp'] }],
    homepage: 'https://antigravity.google/docs/cli/acp/',
    authHint: '使用 Antigravity CLI。首次连接请运行 agy 登录 Google 账号。',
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
    id: 'kilo', label: 'Kilo Code', provider: 'kilo', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'kilo', args: ['acp'] }],
    homepage: 'https://kilo.ai/docs/cli/acp',
    authHint: '需要先运行 kilo 完成登录并配置模型。',
  },
  {
    id: 'muse', label: 'Muse', provider: 'muse', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'muse', args: ['acp'] }],
    homepage: 'https://meta-models.github.io/muse-code-sdk/next/guides/editors-acp/',
    authHint: '需要安装 Muse CLI，并先执行 muse login；模型沿用 Muse 自身配置。',
  },
  {
    id: 'openclaw', label: 'OpenClaw', provider: 'openclaw', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'openclaw', args: ['acp'] }],
    homepage: 'https://docs.openclaw.ai/cli/acp',
    authHint: '首次使用请运行 openclaw onboard，并确认本机或远程 Gateway 已启动。',
  },
  {
    id: 'pi', label: 'Pi', provider: 'pi', protocol: 'acp', integration: 'community-adapter',
    commands: [{ bin: 'pi-acp', args: [] }],
    homepage: 'https://github.com/svkozak/pi-acp',
    authHint: '在线安装包含 Pi 和社区适配器 pi-acp。请在 Pi 中配置模型或使用 /login 登录。',
  },
  {
    id: 'oh-my-pi', label: 'Oh My Pi', provider: 'oh-my-pi', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'omp', args: ['acp'] }],
    homepage: 'https://github.com/can1357/oh-my-pi',
    authHint: '在线安装包含 Bun。请在 Oh My Pi 中配置模型和登录信息。',
  },
  {
    id: 'hermes', label: 'Hermes', provider: 'hermes', protocol: 'acp', integration: 'native',
    commands: [{ bin: 'hermes', args: ['acp'] }, { bin: 'hermes-acp', args: [] }],
    homepage: 'https://hermesagent.com/docs/getting-started/installation',
    authHint: '请按官方说明安装 Hermes Agent，运行 hermes setup 并确认 hermes acp 可用。',
  },
]
