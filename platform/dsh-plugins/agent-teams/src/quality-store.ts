import { createHash } from 'node:crypto';
import type { KvUnitLike, StorageFacetLike } from './store.ts';
import type { QualityCollection } from './quality-types.ts';
/** Durable CAS claims survive reload; a running record never authorizes a second collection. */
export class QualityStore {
    private closed = false;
    private unit: Promise<KvUnitLike> | undefined;
    constructor(private readonly resolve: () => StorageFacetLike | undefined, private readonly scope: {
        realm: string;
        userId: string;
        projectId: string;
    }) { }
    private async ready() {
        if (this.closed)
            throw new Error('Quality storage is closed');
        const facet = this.resolve();
        if (!facet)
            throw new Error('Quality collection requires durable storage');
        this.unit ??= facet.kv.open({ name: 'lumo_team_quality', version: 1, tables: ['collections', 'leases'], hasGlobal: false, layout: 'per-record' });
        const unit = await this.unit;
        if (!unit.getRecord || !unit.compareAndSetRecord)
            throw new Error('Quality collection requires atomic persistent records');
        return unit;
    }
    async close() { this.closed = true; if (this.unit)
        await (await this.unit).close(); }
    private prefix() { return `${createHash('sha256').update(JSON.stringify(this.scope)).digest('hex')}:`; }
    private key(id: string) { if (!/^[a-f0-9-]{36}$/u.test(id))
        throw new Error('Quality collection requires a UUID'); return `${this.prefix()}${id}`; }
    async get(id: string): Promise<QualityCollection | undefined> { return structuredClone(await (await this.ready()).getRecord!('collections', this.key(id))) as QualityCollection | undefined; }
    async claim(record: QualityCollection): Promise<boolean> {
        const unit = await this.ready(), key = this.prefix(), current = await unit.getRecord!('leases', key) as {
            id: string;
            executorId: string;
            until: string;
        } | undefined;
        if (current && Date.parse(current.until) >= Date.now())
            throw new Error('Another quality collection owns this scope; retry after it finishes');
        const next = { id: record.id, executorId: record.executorId, until: record.leaseUntil };
        if (!await unit.compareAndSetRecord!('leases', key, current, next))
            throw new Error('Quality collection scope was claimed concurrently');
        const accepted = await unit.compareAndSetRecord!('collections', this.key(record.id), undefined, structuredClone(record));
        if (!accepted)
            await unit.compareAndSetRecord!('leases', key, next, { ...next, until: new Date(0).toISOString() });
        return accepted;
    }
    async save(previous: QualityCollection, next: QualityCollection): Promise<void> {
        const unit = await this.ready(), lease = await unit.getRecord!('leases', this.prefix()) as {
            id: string;
            executorId: string;
            until: string;
        } | undefined;
        if (next.state === 'running' && (!lease || lease.id !== next.id || lease.executorId !== next.executorId || Date.parse(lease.until) < Date.now()))
            throw new Error('Quality collection scope lease expired or changed');
        if (!await unit.compareAndSetRecord!('collections', this.key(next.id), previous, structuredClone(next)))
            throw new Error('Quality collection receipt changed concurrently');
        if (lease?.id === next.id && lease.executorId === next.executorId)
            await unit.compareAndSetRecord!('leases', this.prefix(), lease, { ...lease, until: next.state === 'running' ? next.leaseUntil : new Date(0).toISOString() });
    }
    async list(): Promise<QualityCollection[]> {
        const all = await (await this.ready()).loadAll();
        return Object.entries(all.tables.collections ?? {}).filter(([key]) => key.startsWith(this.prefix()) && /^[a-f0-9-]{36}$/u.test(key.slice(this.prefix().length))).map(([, value]) => structuredClone(value) as QualityCollection);
    }
}
