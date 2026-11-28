import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { connectedHTTP, localAlice, localBob } from './fixtures/connected-http.ts'
import { ConnectedServers } from '../src/connected-servers.ts'

const fixtures: Awaited<ReturnType<typeof connectedHTTP>>[] = []
afterEach(async () => { await Promise.all(fixtures.splice(0).map(value => value.close())) })
const setup = async () => { const fixture = await connectedHTTP(); fixtures.push(fixture); return fixture }

describe('connected server real HTTP authority', () => {
  it('uses formal captcha/login/account/logout routes and sends a verified identity through the remote proxy', async () => {
    const f = await setup()
    const challenge = await (await f.call('/challenge', { method: 'POST', body: JSON.stringify({ origin: f.origin, name: 'Formal server' }) })).json()
    const response = await f.call('/login', { method: 'POST', body: JSON.stringify({ challengeId: challenge.id, username: 'alice', password: 'test-password', captcha: '1234', mfa: '' }) })
    expect(response.status).toBe(200)
    const connection = await response.json()
    expect(connection).toMatchObject({ authenticated: true, account: { realm: 'org-a', userId: 'u-alice' } })
    expect(JSON.stringify(connection)).not.toContain('session_')
    const result = await f.call(`/${connection.id}/api/delegations`, { method: 'POST', headers: { 'idempotency-key': 'retry-one', authorization: 'Bearer forged', 'x-lumo-realm': 'forged', cookie: 'local_secret=yes' }, body: JSON.stringify({ projectId: 'project-one', prompt: 'test' }) })
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ viewer: { realm: 'org-a', userId: 'u-alice' } })
    expect(result.headers.get('content-security-policy')).toContain('sandbox')
    const forwarded = f.calls.at(-1)!
    expect(forwarded.headers['idempotency-key']).toBe('retry-one')
    expect(forwarded.headers.authorization).toBeUndefined()
    expect(forwarded.headers.cookie).toBeUndefined()
    expect(forwarded.body).toContain('project-one')
    expect(await (await f.call('', {}, localBob)).json()).toEqual({ connections: [] })
    expect((await f.call(`/${connection.id}`, {}, localBob)).status).toBe(404)
    expect(new ConnectedServers(f.file).list(localAlice)[0]?.authenticated).toBe(true)
    expect(readFileSync(f.file, 'utf8')).not.toContain('test-password')
    expect((await f.call(`/${connection.id}/logout`, { method: 'POST' })).status).toBe(200)
    expect(f.sessions.size).toBe(0)
    expect(new ConnectedServers(f.file).list(localAlice)[0]?.authenticated).toBe(false)
  })

  it('keeps different remote accounts isolated and invalidates a credential that changes identity', async () => {
    const f = await setup(), alice = await f.login(), bob = await f.login('bob')
    expect(alice.id).not.toBe(bob.id)
    expect(f.service.list(localAlice)).toHaveLength(2)
    alice.account!.roles.push('forged-admin')
    expect((await f.service.verify(localAlice, alice.id)).account.roles).toEqual(['member'])
    const token = [...f.sessions].find(([, principal]) => principal.user_id === 'u-alice')![0]
    f.sessions.set(token, { ...f.sessions.get(token)!, user_id: 'u-mallory' })
    expect((await f.call(`/${alice.id}/api/projects/project-one`)).status).toBe(401)
    expect(f.service.list(localAlice).find(value => value.id === alice.id)?.authenticated).toBe(false)
    expect((await f.call(`/${bob.id}/api/projects/project-one`)).status).toBe(200)
    expect(f.calls.at(-1)?.identity.userId).toBe('u-bob')
  })

  it('preserves login during a temporary authority outage, then fails closed after revocation', async () => {
    const f = await setup(), connection = await f.login()
    f.setAuthStatus(503)
    expect((await f.call(`/${connection.id}/api/projects/project-one`)).status).toBe(503)
    expect(f.service.list(localAlice)[0]?.authenticated).toBe(true)
    expect(f.calls).toHaveLength(0)
    f.setAuthStatus(200)
    expect((await f.call(`/${connection.id}/api/projects/project-one`)).status).toBe(200)
    f.sessions.clear()
    expect((await f.call(`/${connection.id}/api/projects/project-one`)).status).toBe(401)
    expect(f.calls).toHaveLength(1)
    expect(f.service.list(localAlice)[0]?.authenticated).toBe(false)
  })

  it('clears authority on a forwarded 401 but retains a valid login after project permission denial', async () => {
    const f = await setup(), connection = await f.login()
    expect((await f.call(`/${connection.id}/api/projects/private-project`)).status).toBe(403)
    expect(f.service.list(localAlice)[0]?.authenticated).toBe(true)
    f.setAPIStatus(401)
    expect((await f.call(`/${connection.id}/api/projects/project-one`)).status).toBe(401)
    expect(f.service.list(localAlice)[0]?.authenticated).toBe(false)
  })

  it('rejects an old verification completing after relogin without invalidating the replacement session', async () => {
    const f = await setup(), connection = await f.login(), hold = f.pauseSession()
    const old = f.call(`/${connection.id}/api/projects/project-one`)
    await hold.entered
    const replacement = await f.login()
    expect(replacement.id).toBe(connection.id)
    hold.release()
    expect((await old).status).toBe(401)
    expect(f.calls).toHaveLength(0)
    expect((await f.call(`/${connection.id}/api/projects/project-one`)).status).toBe(200)
  })

  it('does not return private response content after local logout and stays logged out if remote logout fails', async () => {
    const f = await setup(), connection = await f.login(), hold = f.pauseAPI()
    const pending = f.call(`/${connection.id}/api/projects/project-one`)
    await hold.entered
    f.setLogoutStatus(503)
    const result = await f.call(`/${connection.id}/logout`, { method: 'POST' })
    expect(result.status).toBe(503)
    expect(await result.text()).toContain('已断开本机连接')
    expect(f.service.list(localAlice)[0]?.authenticated).toBe(false)
    hold.release()
    const old = await pending
    expect(old.status).toBe(401)
    expect(await old.text()).not.toContain('Project One')
  })

  it('cancels a pending login when the user disconnects the same server before verification completes', async () => {
    const f = await setup(), connection = await f.login(), hold = f.pauseSession()
    const login = f.login(), rejected = expect(login).rejects.toMatchObject({ status: 409 })
    await hold.entered
    await f.service.logout(localAlice, connection.id)
    hold.release(); await rejected
    expect(f.service.list(localAlice)[0]?.authenticated).toBe(false)
    expect(f.sessions.size).toBe(0)
  })

  it('blocks cross-site requests, missing mutation marker and disallowed forwarding paths before contacting the server', async () => {
    const f = await setup(), connection = await f.login()
    expect((await f.call('', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    expect((await f.call(`/${connection.id}/logout`, { method: 'POST', headers: { 'x-lumo-connection-request': '' } })).status).toBe(403)
    expect((await f.call(`/${connection.id}/api/skillhub/install`, { method: 'POST', body: '{}' })).status).toBe(403)
    expect((await f.call(`/${connection.id}/api/projects/%252e%252e/runtime`)).status).toBe(403)
    expect(f.calls).toHaveLength(0)
  })
})
