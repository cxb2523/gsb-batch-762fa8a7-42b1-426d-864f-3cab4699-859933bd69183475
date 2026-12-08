import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Mp3OutputFormat } from '@ts-audio/mp3'
import type { Input } from './input'
import { Conversion } from './conversion'
import { buildAudioDeliveryPlan } from './delivery'
import { createInput } from './input'
import { deliverAudioDerivatives, generateAudioDerivatives } from './native-transcode'
import { Output } from './output'

const tone = fileURLToPath(new URL('../test/fixtures/tone.mp3', import.meta.url))

const sourceProfile = {
  codec: 'mp3' as const,
  container: 'mp3',
  duration: 0.5,
  sampleRate: 44_100,
  channels: 2,
}

const allCapable = { encoder: true, codecs: ['opus', 'aac', 'mp3'] as Array<'opus' | 'aac' | 'mp3'> }

/**
 * A deterministic stand-in for native WebCodecs: the decoder turns each
 * packet into a frame, the encoder turns each frame into bytes of the
 * frame's own timestamps, so the same input always yields the same bytes.
 */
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
  static supported = new Set(['mp3', 'mp4a.40.2', 'opus', 'flac'])
  static async isConfigSupported(config: { codec: string }): Promise<{ supported: boolean }> {
    return { supported: FakeDecoder.supported.has(config.codec) }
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
    // A valid one-frame Opus packet (TOC 0x00) whose payload is the
    // frame's own timestamps, so the same input always yields the same bytes.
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

const globals = globalThis as Record<string, unknown>
const originals = {
  AudioDecoder: globals.AudioDecoder,
  AudioEncoder: globals.AudioEncoder,
  EncodedAudioChunk: globals.EncodedAudioChunk,
}
Object.assign(globalThis, { AudioDecoder: FakeDecoder, AudioEncoder: FakeEncoder, EncodedAudioChunk: FakeChunk })

afterAll(() => {
  Object.assign(globalThis, originals)
})

beforeEach(() => {
  decodeHook = null
  FakeEncoder.unsupported = new Set()
})

/** Counts the inputs a run opens and closes, so none may be left held. */
function countingInputs(): { inputFactory: () => Input, created: () => number, closed: () => number } {
  let created = 0
  let closed = 0
  return {
    created: () => created,
    closed: () => closed,
    inputFactory: () => {
      const input = createInput(tone)
      created++
      const close = input.close.bind(input)
      input.close = async () => {
        closed++
        await close()
      }
      return input
    },
  }
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'ts-audio-deriv-'))
}

describe('audio derivative batches', () => {
  it('delivers every planned version, each as its plan says', async () => {
    const dir = await tempDir()
    try {
      const plan = buildAudioDeliveryPlan(sourceProfile, { formats: ['opus', 'aac', 'mp3'] }, allCapable)
      const files = await deliverAudioDerivatives(tone, plan, {
        paths: output => join(dir, `tone.${output.extension}`),
      })
      expect(files.map(file => file.output.format)).toEqual(['opus', 'aac', 'mp3'])
      for (const file of files) {
        expect(file.output.container).toBe(file.output.extension === 'ogg' ? 'ogg' : file.output.format as 'aac' | 'mp3')
        expect(file.output.bitrate).toBeGreaterThan(0)
        const onDisk = await readFile(file.path)
        expect(onDisk.length).toBeGreaterThan(0)
        expect(Buffer.from(onDisk).equals(Buffer.from(file.bytes))).toBe(true)
      }
      expect((await readdir(dir)).sort()).toEqual(['tone.aac', 'tone.mp3', 'tone.ogg'])
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses the whole batch before anything is written when one target cannot be encoded here', async () => {
    FakeEncoder.unsupported = new Set(['mp4a.40.2'])
    const dir = await tempDir()
    const inputs = countingInputs()
    try {
      const plan = buildAudioDeliveryPlan(sourceProfile, { formats: ['opus', 'aac', 'mp3'] }, allCapable)
      await expect(deliverAudioDerivatives(tone, plan, {
        inputFactory: inputs.inputFactory,
        paths: output => join(dir, `tone.${output.extension}`),
      })).rejects.toThrow(/aac/)
      // Not one file, not even a partial one, and no input left open.
      expect(await readdir(dir)).toEqual([])
      expect(inputs.closed()).toBe(inputs.created())
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses a plan that marks an output unavailable, before touching the source', async () => {
    const dir = await tempDir()
    try {
      const plan = buildAudioDeliveryPlan(sourceProfile, { formats: ['opus', 'aac', 'mp3'] })
      let outputsMade = 0
      await expect(deliverAudioDerivatives(tone, plan, {
        outputFactory: (planned) => {
          outputsMade++
          return new Output({ format: new Mp3OutputFormat() })
        },
        paths: output => join(dir, `tone.${output.extension}`),
      })).rejects.toThrow(/No opus encoder/)
      expect(outputsMade).toBe(0)
      expect(await readdir(dir)).toEqual([])
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('ends a cancelled batch promptly, leaves nothing behind, and closes every input', async () => {
    const dir = await tempDir()
    const inputs = countingInputs()
    try {
      const plan = buildAudioDeliveryPlan(sourceProfile, { formats: ['opus', 'aac', 'mp3'] }, allCapable)
      const controller = new AbortController()
      let decodes = 0
      decodeHook = () => {
        if (++decodes === 2) controller.abort(new Error('Stop the batch'))
      }
      const started = Date.now()
      await expect(deliverAudioDerivatives(tone, plan, {
        inputFactory: inputs.inputFactory,
        paths: output => join(dir, `tone.${output.extension}`),
        signal: controller.signal,
      })).rejects.toThrow('Stop the batch')
      expect(Date.now() - started).toBeLessThan(2000)
      expect(await readdir(dir)).toEqual([])
      expect(inputs.closed()).toBe(inputs.created())
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('lands the very same bytes when a cancelled batch is run again', async () => {
    const dir = await tempDir()
    try {
      const plan = buildAudioDeliveryPlan(sourceProfile, { formats: ['opus', 'aac', 'mp3'] }, allCapable)
      const paths = (output: { extension: string }): string => join(dir, `tone.${output.extension}`)
      const first = await deliverAudioDerivatives(tone, plan, { paths })
      const controller = new AbortController()
      decodeHook = () => controller.abort(new Error('Stop the batch'))
      await expect(deliverAudioDerivatives(tone, plan, { paths, signal: controller.signal })).rejects.toThrow()
      // The cancel wrote nothing and disturbed none of the first run's files.
      expect((await readdir(dir)).sort()).toEqual(['tone.aac', 'tone.mp3', 'tone.ogg'])
      decodeHook = null
      const again = await deliverAudioDerivatives(tone, plan, { paths })
      expect(again.map(file => file.bytes)).toEqual(first.map(file => file.bytes))
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('makes the same bytes on every run, with no state carried over', async () => {
    const plan = buildAudioDeliveryPlan(sourceProfile, { formats: ['opus', 'aac', 'mp3'] }, allCapable)
    const first = await generateAudioDerivatives(tone, plan)
    const second = await generateAudioDerivatives(tone, plan)
    expect(second.map(derivative => derivative.bytes)).toEqual(first.map(derivative => derivative.bytes))
  })

  it('stops a packet copy the moment it is cancelled', async () => {
    const controller = new AbortController()
    const conversion = await Conversion.init({
      input: createInput(tone),
      output: new Output({ format: new Mp3OutputFormat() }),
      signal: controller.signal,
    })
    conversion.onProgress(() => controller.abort(new Error('Stop the copy')))
    await expect(conversion.execute()).rejects.toThrow('Stop the copy')
    await conversion.close()
  })

  it('refuses two outputs that would write the same file', async () => {
    const plan = buildAudioDeliveryPlan(sourceProfile, { formats: ['opus', 'aac'] }, allCapable)
    await expect(deliverAudioDerivatives(tone, plan, { paths: ['same.file', 'same.file'] }))
      .rejects.toThrow(/same\.file/)
  })
})
