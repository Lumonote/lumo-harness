import { describe, expect, it } from 'vitest'
import { addressAllowed, connectionScope } from '../src/connection-network.ts'
import { connectedOrigin } from '../src/connected-servers.ts'

describe('connected server socket policy', () => {
  it('requires an exact private origin, including port', () => {
    const url = new URL('https://10.1.2.3:8000')
    expect(connectionScope(url, '')).toBeNull()
    expect(connectionScope(url, 'https://10.1.2.3')).toBeNull()
    expect(connectionScope(url, 'https://foo.example, https://10.1.2.3:8000')).toBe('private')
    expect(connectionScope(new URL('https://[fc00::2]'), '')).toBeNull()
    expect(() => connectedOrigin('https://[::ffff:192.168.1.1]')).toThrow()
  })
  it('allows local tunnels only when explicitly addressed', () => {
    expect(connectionScope(new URL('http://localhost:3080'))).toBe('loopback')
    expect(addressAllowed('::1', 'loopback')).toBe(true)
    expect(addressAllowed('127.0.0.1', 'public')).toBe(false)
    expect(addressAllowed('127.0.0.1', 'private')).toBe(false)
    expect(addressAllowed('8.8.8.8', 'loopback')).toBe(false)
    expect(addressAllowed('8.8.8.8', 'public')).toBe(true)
    expect(addressAllowed('::ffff:172.16.1.2', 'public')).toBe(false)
    expect(addressAllowed('fd12::1', 'private')).toBe(true)
  })
  it.each(['169.254.169.254', 'fe80::42', '0.0.0.0', '::', '::ffff:169.254.1.2', 'ff02::1'])('rejects %s even with an explicit exception', address => {
    expect(addressAllowed(address, 'private')).toBe(false)
  })
})
