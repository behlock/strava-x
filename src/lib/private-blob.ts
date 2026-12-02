import { readPrivateSnapshot } from './sharing-storage'

/** Reads a whole private blob, failing once it exceeds `maxBytes`. */
export async function readPrivateBlob(pathname: string, maxBytes: number, timeoutMs = 15_000): Promise<Buffer> {
  const blob = await readPrivateSnapshot(pathname, AbortSignal.timeout(timeoutMs))
  if (!blob || blob.statusCode !== 200) throw new Error('snapshot_unavailable')
  const reader = blob.stream.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) throw new Error('snapshot_too_large')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}
