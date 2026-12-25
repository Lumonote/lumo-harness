import { expect, it, vi } from 'vitest'
import { MinioObjectStore } from '../src/minio-store.ts'

function fixture() {
  const store = new MinioObjectStore({ endPoint: 'localhost', accessKey: 'test', secretKey: 'test', bucket: 'test-bucket' })
  const client = { bucketExists: vi.fn(), makeBucket: vi.fn() }
  Object.assign(store, { client })
  return { store, client }
}

it('does not initialise, create or cache a bucket during a read-only probe', async () => {
  const { store, client } = fixture()
  client.bucketExists.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const signal = new AbortController().signal
  expect(await store.probeBucket(signal)).toBe(false)
  expect(await store.probeBucket(signal)).toBe(true)
  expect(client.makeBucket).not.toHaveBeenCalled()
  expect(client.bucketExists).toHaveBeenCalledWith('test-bucket')
})

it('cancels a stalled read and ignores an already-aborted probe', async () => {
  const { store, client } = fixture()
  const controller = new AbortController()
  client.bucketExists.mockReturnValue(new Promise(() => {}))
  const result = store.probeBucket(controller.signal)
  controller.abort(new Error('timed out'))
  await expect(result).rejects.toThrow('timed out')
  await expect(store.probeBucket(controller.signal)).rejects.toThrow('timed out')
  expect(client.bucketExists).toHaveBeenCalledOnce()
})
