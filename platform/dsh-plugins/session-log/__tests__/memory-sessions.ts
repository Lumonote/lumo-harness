import type { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId, type SessionEvent, type SessionHeaderMeta } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'

export async function mountMemorySessions(ctx: Context) {
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
}

export async function prepareMemorySession(ctx: Context, id: string, seed?: readonly SessionEvent[], meta?: SessionHeaderMeta) {
  const data = await ctx.sessionData.create(SessionId(id), meta, { seed })
  ctx.effect(() => () => data.close())
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  return session
}

export async function createMemorySession(ctx: Context, id: string, seed?: readonly SessionEvent[], meta?: SessionHeaderMeta) {
  const session = await prepareMemorySession(ctx, id, seed, meta)
  ctx.effect(() => ctx.sessions.enter(session))
  ctx.sessions.announce(session)
  return session
}
