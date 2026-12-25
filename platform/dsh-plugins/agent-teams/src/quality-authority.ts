import type { QualityExecutionConfig, QualityMember } from './quality-types.ts';
export function qualityAuthority(config: QualityExecutionConfig, realm: string, userId: string, token: string, fetcher: typeof fetch = fetch) {
    const url = new URL(config.governanceUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !token?.trim() || !config.taskId?.trim())
        throw new Error('Quality execution requires fixed governance task and service credentials');
    return async (member: QualityMember) => {
        const response = await fetcher(`${config.governanceUrl.replace(/\/+$/u, '')}/v1/runtime/tasks/${encodeURIComponent(config.taskId)}/thread-authorization`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-lumo-realm': realm }, body: JSON.stringify({ owner_user_id: userId, project_id: config.projectId, agent_id: member.presetId, preset_revision: member.presetRevision, provider: member.provider, model: member.model }) });
        if (!response.ok)
            throw new Error(`Quality current authorization refused: HTTP ${response.status}`);
        const text = await response.text();
        if (Buffer.byteLength(text) > 64000)
            throw new Error('Quality authorization exceeds response bound');
        const body = JSON.parse(text), preset = body.preset;
        if (body.realm !== realm || body.user_id !== userId || body.project_id !== config.projectId || body.task_id !== config.taskId || !preset || preset.id !== member.presetId || preset.revision !== member.presetRevision || preset.provider !== member.provider || preset.model_ref !== member.model || preset.owner_user_id !== userId || preset.project_id !== config.projectId || preset.status !== 'active' || preset.max_budget_cents !== 0 || preset.timeout_seconds * 1000 < (config.timeoutMs ?? 600000) || preset.system_prompt_ref || !Array.isArray(preset.connector_ids) || preset.connector_ids.length || !Array.isArray(preset.knowledge_space_ids) || preset.knowledge_space_ids.length)
            throw new Error('Quality preset is outside fixed no-tool execution authority');
    };
}
