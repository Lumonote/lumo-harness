import { expect, it } from 'vitest'
import { isInboxPage } from '../src/client/personal-inbox.ts'

it('rejects malformed authorized inbox responses before rendering', () => {
 const valid = { items: [{ id: 't1', title: 'Work', category: 'review', revision: 'rev', read: false, urgent: true }], total: 1, unread: 1, next_cursor: '' }
 expect(isInboxPage(valid)).toBe(true)
 for (const value of [null, {}, { ...valid, unread: 2 }, { ...valid, total: -1 }, { ...valid, items: [{}] }, { ...valid, items: [{ ...valid.items[0], read: 'true' }] }]) expect(isInboxPage(value)).toBe(false)
})
