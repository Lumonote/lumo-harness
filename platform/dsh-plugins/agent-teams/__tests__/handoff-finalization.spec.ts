import { expect, it, vi } from 'vitest'
it('invalidates an expired handoff before committing a completed task result', async () => {
  const {AgentTeamsService}=await import('../src/service.ts');
  const {MemoryTeamStore}=await import('../src/store.ts');
  const {MemoryCourier}=await import('../src/courier.ts');
  let now=Date.now();
  let finish!:()=>void;
  const barrier=new Promise<{output:{type:'text';text:string}[];stopReason:string}>(resolve=>{finish=()=>{now+=600001;resolve({output:[{type:'text',text:'stale task result'}],stopReason:'completed'})}});
  const store=new MemoryTeamStore(),courier=new MemoryCourier();
  const seam={list:()=>['spawn'],start:vi.fn(async()=>({id:'child',result:barrier,dispose:async()=>{}}))};
  const service=new AgentTeamsService({resolveStore:()=>({store,durable:false}),resolveCourier:()=>courier,resolveSeam:()=>({seam,provider:{provider:'spawn',kind:'in-process',reason:'test'}}),now:()=>now,controlPollMs:100000});
  await service.create({id:'expiry',name:'expiry',topology:'pipeline',subjects:['same acceptance'],captainSessionId:'captain'});
  await service.addMember('expiry',{name:'worker'});
  const pending=service.runRound({teamId:'expiry',parent:{},signal:new AbortController().signal});
  await vi.waitFor(()=>expect(seam.start).toHaveBeenCalledOnce());
  finish();
  await pending;
  expect((await service.get('expiry')).tasks[0]!.status).not.toBe('completed');
});

it('rejects a completed handoff result after its source was rejected through the public service', async () => {
  const {AgentTeamsService}=await import('../src/service.ts');
  const {MemoryTeamStore}=await import('../src/store.ts');
  const {MemoryCourier}=await import('../src/courier.ts');
  const {taskOutputDigest}=await import('../src/model.ts');
  let finish!:(value:unknown)=>void;
  const barrier=new Promise(resolve=>{finish=resolve});
  const store=new MemoryTeamStore(),courier=new MemoryCourier();
  const seam={list:()=>['spawn'],start:vi.fn(async()=>({id:'child',result:barrier,dispose:async()=>{}}))};
  const service=new AgentTeamsService({resolveStore:()=>({store,durable:false}),resolveCourier:()=>courier,resolveSeam:()=>({seam,provider:{provider:'spawn',kind:'in-process',reason:'test'}}),controlPollMs:100000});
  await service.create({id:'sourcechange',name:'sourcechange',topology:'pipeline',subjects:['source'],captainSessionId:'captain'});
  await service.addMember('sourcechange',{name:'worker'});
  await service.addTasks('sourcechange',[{subject:'use source',dependencies:['t1'],dependencyPolicy:'completed'}]);
  await service.claim('sourcechange','t1','worker');
  await service.complete('sourcechange','t1','worker','the source value');
  const source=(await service.get('sourcechange')).tasks[0]!;
  const pending=service.runRound({teamId:'sourcechange',parent:{},signal:new AbortController().signal});
  await vi.waitFor(()=>expect(seam.start).toHaveBeenCalledOnce());
  await service.asCaptain('captain',()=>service.review('sourcechange','t1','changes_requested',{attempt:source.attempt,outputDigest:taskOutputDigest(source)},'incorrect source'));
  finish({output:[{type:'text',text:'result based on rejected source'}],stopReason:'completed'});
  await pending;
  expect((await service.get('sourcechange')).tasks.find(t=>t.id==='t2')!.status).not.toBe('completed');
});

it('rechecks persisted source bindings on restart and mailbox reads before accepting a finished result', async () => {
  const { AgentTeamsService } = await import('../src/service.ts')
  const { MemoryTeamStore } = await import('../src/store.ts')
  const { MemoryCourier, channelId } = await import('../src/courier.ts')
  let now = Date.now(), rejectCompletion = true
  const store = new MemoryTeamStore(), courier = new MemoryCourier()
  const commit = store.compareAndSet.bind(store)
  vi.spyOn(store, 'compareAndSet').mockImplementation(async (id, previous, next) => {
    if (rejectCompletion && next?.tasks.some(task => task.status === 'completed')) throw new Error('board write interrupted after journal')
    return commit(id, previous, next)
  })
  const start = vi.fn(async () => ({ id: 'child', result: Promise.resolve({ output: [{ type: 'text' as const, text: 'result' }], stopReason: 'completed' }), dispose: async () => {} }))
  const options = { resolveStore: () => ({ store, durable: false }), resolveCourier: () => courier,
    resolveSeam: () => ({ seam: { list: () => ['spawn'], start }, provider: { provider: 'spawn', kind: 'in-process' as const, reason: 'test' } }), now: () => now }
  const service = new AgentTeamsService(options)
  await service.create({ id: 'recover', name: 'recover', topology: 'pipeline', subjects: ['task'], captainSessionId: 'captain' })
  await service.addMember('recover', { name: 'worker' })
  await service.runRound({ teamId: 'recover', parent: {}, signal: new AbortController().signal })
  const task = (await service.get('recover')).tasks[0]!
  expect(task.execution?.handoff).toBeDefined()
  expect(task.execution?.result?.ok).toBe(true)
  await courier.settle(channelId('recover', task.id, task.attempt), task.execution!.result!)
  now += 600001; rejectCompletion = false
  const restarted = new AgentTeamsService(options)
  expect((await restarted.reconcile('recover')).unknown).toEqual([task.id])
  expect((await restarted.get('recover')).tasks[0]!.status).not.toBe('completed')
  expect((await restarted.awaitTask({ teamId: 'recover', taskId: task.id, timeoutMs: 1 })).state).toBe('rejected')
  expect(start).toHaveBeenCalledOnce()
})

it('retains a successfully finalized receipt after the handoff execution deadline', async () => {
  const {AgentTeamsService}=await import('../src/service.ts');
  const {MemoryTeamStore}=await import('../src/store.ts');
  const {MemoryCourier}=await import('../src/courier.ts');
  let now=Date.now();
  const store=new MemoryTeamStore(),courier=new MemoryCourier();
  const seam={list:()=>['spawn'],start:vi.fn(async()=>({id:'child',result:Promise.resolve({output:[{type:'text',text:'completed within deadline'}],stopReason:'completed'}),dispose:async()=>{}}))};
  const options={resolveStore:()=>({store,durable:false}),resolveCourier:()=>courier,resolveSeam:()=>({seam,provider:{provider:'spawn',kind:'in-process',reason:'test'}}),now:()=>now};
  const service=new AgentTeamsService(options);
  await service.create({id:'history',name:'history',topology:'pipeline',subjects:['task'],captainSessionId:'captain'});
  await service.addMember('history',{name:'worker'});
  await service.runRound({teamId:'history',parent:{},signal:new AbortController().signal});
  expect((await service.get('history')).tasks[0]!.status).toBe('completed');
  now+=600001;
  const restarted=new AgentTeamsService(options);
  expect(await restarted.awaitTask({teamId:'history',taskId:'t1',timeoutMs:1})).toMatchObject({state:'resolved',value:'completed within deadline'});
  expect(seam.start).toHaveBeenCalledOnce();
});
