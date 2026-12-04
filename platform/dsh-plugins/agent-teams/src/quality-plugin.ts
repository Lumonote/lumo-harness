import { qualityAuthority } from './quality-authority.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts';
import type { QualityMeterEvidence } from '../../../shared/seam-contracts/quality-evidence.ts';
import { AgentTeamsQuality, type QualityExecutionConfig } from './quality.ts';
import { QualityStore } from './quality-store.ts';
import type { StorageFacetLike } from './store.ts';
declare module '@deepseek-ai/cordis' {
    interface Context {
        agentTeamsQuality: AgentTeamsQuality;
    }
}
export function installQuality(ctx: Context, config: QualityExecutionConfig, realm: string, userId: string, token: string, storage: () => StorageFacetLike | undefined): void {
    if (![realm, userId, config.projectId].every(v => typeof v === 'string' && v.trim()) || !Number.isSafeInteger(config.timeoutMs ?? 600000) || (config.timeoutMs ?? 600000) < 1 || (config.timeoutMs ?? 600000) > 1800000)
        throw new Error('Quality runtime requires fixed owner/project identity and bounded timeout');
    const authorize = qualityAuthority(config, realm, userId, token);
    const scope = { realm, ownerUserId: userId, projectId: config.projectId };
    let disposed = false;
    const available = () => !disposed && !!storage() && !!ctx.get('agents') && !!ctx.get('sessionPersistence') && !!ctx.get('meteringScope') && !!ctx.get('qualityMeterEvidence');
    ctx.provide('agentTeamsQuality', new AgentTeamsQuality({ scope, store: new QualityStore(storage, { realm, userId, projectId: config.projectId }), configurations: config.configurations, available,
        runtime: configuration => ({ ctx, realm, userId, projectId: config.projectId, timeoutMs: config.timeoutMs ?? 600000,
            meterScope: ctx.get('meteringScope') as SessionMeterScope, meterEvidence: ctx.get('qualityMeterEvidence') as QualityMeterEvidence,
            authorize: async (member) => { if (!available())
                throw new Error('Quality runtime authority is unavailable'); for (const m of member ? [member] : configuration.members)
                await authorize(m); } }) }));
    ctx.effect(() => async () => { disposed = true; await ctx.agentTeamsQuality.dispose(); });
}
