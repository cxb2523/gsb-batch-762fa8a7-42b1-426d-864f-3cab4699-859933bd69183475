/**
 * Acceptance: batch delivery of one audio as Opus + AAC + MP3.
 *
 * Alternates successful deliveries with mid-batch cancels (12 of each),
 * sampling process memory as it goes, and checks:
 *
 *   1. A batch with one unavailable target is refused before any file
 *      is written.
 *   2. A cancel ends the run promptly and leaves nothing on disk.
 *   3. Re-running the same input after a cancel lands bytes identical
 *      to the first successful run.
 *   4. Memory at the last round is within 20 MB of the first and does
 *      not rise linearly with rounds.
 *
 * Native WebCodecs is stubbed with a deterministic stand-in (Bun has
 * none): the decoder turns each packet into a frame, the encoder turns
 * each frame into a valid one-frame Opus packet whose payload is the
 * frame's own timestamps, so identical input yields identical bytes.
 *
 * Run: bun test/acceptance-delivery.ts   (ROUNDS=30 for a longer soak)
 */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildAudioDeliveryPlan, deliverAudioDerivatives } from '../src/index'

const tone = fileURLToPath(new URL('./Fixtures/tone.mp3', import.meta.url))
const ROUNDS = Number(process.env.ROUNDS) || 12
const MEMORY_BUDGET = 20 * 1024 * 1024
const CANCEL_BUDGET_MS = 2000

let decodeHook: (() => void) | null = null

class FakeChunk {
  type: 'key'
  timestamp: number
  duration?: number
  data: Uint8Array
  constructor(init: { type: 'key', timestamp: number, duration?: number, data: Uint8Array }) {
    this.type = init.type
    this.timestamp = init.timestamp
    this.duration = init.duration
    this.data = init.data
  }
}

class FakeDecoder {
  static async isConfigSupported(config: { codec: string }): Promise<{ supported: boolean }> {
    return { supported: ['mp3', 'mp4a.40.2', 'opus', 'flac'].includes(config.codec) }
  }
  constructor(private init: { output: (_data: { timestamp: number, duration?: number, close: () => void }) => void }) {}
  configure(): void {}
  decode(chunk: FakeChunk): void {
    decodeHook?.()
    this.init.output({ timestamp: chunk.timestamp, duration: chunk.duration, close: () => {} })
  }
  async flush(): Promise<void> {}
  close(): void {}
}

class FakeEncoder {
  static unsupported = new Set<string>()
  static async isConfigSupported(config: { codec: string }): Promise<{ supported: boolean }> {
    return { supported: !FakeEncoder.unsupported.has(config.codec) }
  }
  constructor(private init: { output: (_chunk: object, _metadata?: object) => void }) {}
  configure(): void {}
  encode(data: { timestamp: number, duration?: number }): void {
    const bytes = new Uint8Array([0x00, data.timestamp & 0xFF, (data.timestamp >>> 8) & 0xFF, (data.duration ?? 0) & 0xFF])
    this.init.output({
      timestamp: data.timestamp,
      duration: data.duration,
      byteLength: bytes.length,
      copyTo: (destination: Uint8Array) => destination.set(bytes),
    }, { decoderConfig: { description: new Uint8Array([1, 2]) } })
  }
  async flush(): Promise<void> {}
  close(): void {}
}

Object.assign(globalThis, { AudioDecoder: FakeDecoder, AudioEncoder: FakeEncoder, EncodedAudioChunk: FakeChunk })

const plan = buildAudioDeliveryPlan(
  { codec: 'mp3', container: 'mp3', duration: 0.5, sampleRate: 44_100, channels: 2 },
  { formats: ['opus', 'aac', 'mp3'] },
  { encoder: true, codecs: ['opus', 'aac', 'mp3'] },
)

async function deliver(dir: string, signal?: AbortSignal): Promise<Record<string, Uint8Array>> {
  const files = await deliverAudioDerivatives(tone, plan, {
    paths: output => join(dir, `tone.${output.extension}`),
    signal,
  })
  const bytes: Record<string, Uint8Array> = {}
  for (const file of files) bytes[file.output.format] = new Uint8Array(await readFile(file.path))
  return bytes
}

function sameBytes(a: Record<string, Uint8Array>, b: Record<string, Uint8Array>): boolean {
  for (const format of ['opus', 'aac', 'mp3']) {
    const x = a[format]
    const y = b[format]
    if (!x || !y || x.length !== y.length) return false
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false
  }
  return true
}

interface Sample { round: number, rss: number, heap: number }

async function main(): Promise<number> {
  let failures = 0
  const check = (ok: boolean, label: string): void => {
    if (!ok) failures++
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  }
  const samples: Sample[] = []
  const sampleMemory = (round: number): void => {
    Bun.gc(true)
    const usage = process.memoryUsage()
    samples.push({ round, rss: usage.rss, heap: usage.heapUsed })
  }

  let firstSuccess: Record<string, Uint8Array> | null = null
  let cancelsPrompt = true
  let cancelsClean = true
  let rerunsIdentical = true
  let successesIdentical = true

  for (let round = 1; round <= ROUNDS; round++) {
    // A successful delivery.
    const successDir = await mkdtemp(join(tmpdir(), 'accept-ok-'))
    const produced = await deliver(successDir)
    const names = (await readdir(successDir)).sort()
    if (names.join(',') !== 'tone.aac,tone.mp3,tone.ogg') {
      check(false, `round ${round}: success wrote exactly the three planned files (saw ${names.join(',')})`)
    }
    if (!firstSuccess) firstSuccess = produced
    else if (!sameBytes(produced, firstSuccess)) successesIdentical = false
    await rm(successDir, { recursive: true, force: true })
    sampleMemory(round * 2 - 1)

    // A delivery cancelled mid-batch, then re-run on the same input.
    const cancelDir = await mkdtemp(join(tmpdir(), 'accept-stop-'))
    const controller = new AbortController()
    let decodes = 0
    decodeHook = () => {
      if (++decodes === 3) controller.abort(new Error('Cancelled by the caller'))
    }
    const started = Date.now()
    let cancelled = false
    try {
      await deliver(cancelDir, controller.signal)
    }
    catch (error) {
      cancelled = error instanceof Error && error.message === 'Cancelled by the caller'
    }
    const elapsed = Date.now() - started
    decodeHook = null
    if (!cancelled) check(false, `round ${round}: cancel rejected with the abort reason`)
    if (elapsed > CANCEL_BUDGET_MS) cancelsPrompt = false
    const left = await readdir(cancelDir)
    if (left.length > 0) {
      cancelsClean = false
      console.log(`   round ${round}: cancel left ${left.join(', ')} behind`)
    }
    const rerun = await deliver(cancelDir)
    if (!sameBytes(rerun, firstSuccess!)) rerunsIdentical = false
    await rm(cancelDir, { recursive: true, force: true })
    sampleMemory(round * 2)
    console.log(`round ${String(round).padStart(2)}: ok, cancel in ${elapsed}ms, rss ${(samples.at(-1)!.rss / 1048576).toFixed(1)} MB`)
  }

  check(successesIdentical, 'every successful run lands the same bytes')
  check(cancelsPrompt, `every cancel ends within ${CANCEL_BUDGET_MS}ms`)
  check(cancelsClean, 'no cancel leaves a file or a partial behind')
  check(rerunsIdentical, 're-run after cancel is byte-identical to the first success')

  // A batch with one target this machine cannot encode is refused whole,
  // before any file is written.
  FakeEncoder.unsupported = new Set(['mp4a.40.2'])
  const refusedDir = await mkdtemp(join(tmpdir(), 'accept-refused-'))
  let refused = false
  try {
    await deliver(refusedDir)
  }
  catch (error) {
    refused = error instanceof Error && /aac/i.test(error.message)
  }
  check(refused, 'batch with an unavailable target is refused')
  check((await readdir(refusedDir)).length === 0, 'the refused batch wrote no file at all')
  await rm(refusedDir, { recursive: true, force: true })

  // And the refusal leaves no state behind: the next batch runs as the first did.
  FakeEncoder.unsupported = new Set()
  const againDir = await mkdtemp(join(tmpdir(), 'accept-again-'))
  check(sameBytes(await deliver(againDir), firstSuccess!), 'after a refusal the next batch still lands the first bytes')
  await rm(againDir, { recursive: true, force: true })

  // Memory: last round within 20 MB of the first, and no linear rise.
  const first = samples[0]
  const last = samples.at(-1)!
  const growth = last.rss - first.rss
  const n = samples.length
  const meanRound = samples.reduce((sum, s) => sum + s.round, 0) / n
  const meanRss = samples.reduce((sum, s) => sum + s.rss, 0) / n
  let numerator = 0
  let denominator = 0
  for (const s of samples) {
    numerator += (s.round - meanRound) * (s.rss - meanRss)
    denominator += (s.round - meanRound) ** 2
  }
  const slope = denominator === 0 ? 0 : numerator / denominator
  const riseOverRun = slope * (last.round - first.round)
  console.log(`memory: first ${(first.rss / 1048576).toFixed(1)} MB, last ${(last.rss / 1048576).toFixed(1)} MB, `
    + `growth ${(growth / 1048576).toFixed(1)} MB, trend ${(riseOverRun / 1048576).toFixed(1)} MB over ${last.round} rounds`)
  check(growth <= MEMORY_BUDGET, `rss growth ${(growth / 1048576).toFixed(1)} MB is within 20 MB`)
  check(riseOverRun <= MEMORY_BUDGET, `rss trend ${(riseOverRun / 1048576).toFixed(1)} MB over the run is within 20 MB`)

  console.log(failures === 0 ? 'ACCEPTANCE: ALL CHECKS PASSED' : `ACCEPTANCE: ${failures} CHECK(S) FAILED`)
  return failures === 0 ? 0 : 1
}

main().then(code => process.exit(code))
