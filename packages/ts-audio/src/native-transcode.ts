import type { AudioCodec, AudioTrack, EncodedPacket, Source } from './types'
import type { AudioDeliveryPlan, PlannedAudioOutput } from './delivery'
import type { Input } from './input'
import type { Output } from './output'
import { assertAudioPlanExecutable } from './delivery'
import { Conversion } from './conversion'
import { createInput, getInputFormats, registerInputFormat } from './input'
import { assertCodecSupported } from './muxer'
import { createOutput, getOutputFormats, registerOutputFormat } from './output'

export type NativeAudioCodec = 'aac' | 'mp3' | 'opus'

export interface NativeAudioTranscodeOptions {
  codec: NativeAudioCodec
  bitrate?: number
  batchSize?: number
  signal?: AbortSignal
}

export interface NativeAudioTranscodeResult {
  bytes: Uint8Array
  codec: NativeAudioCodec
  packets: number
  inputBytes: number
  outputBytes: number
}

export interface AudioDerivative {
  output: PlannedAudioOutput
  bytes: Uint8Array
}

export interface AudioDerivativeOptions {
  inputFactory?: () => Input
  outputFactory?: (_output: PlannedAudioOutput) => Output
  batchSize?: number
  signal?: AbortSignal
}

export interface AudioDerivativeFileOptions extends AudioDerivativeOptions {
  /**
   * The file each planned output is written to, in plan order or by a
   * function of the output. Every derivative is made before the first
   * file appears, and each file is written beside its final name and
   * moved into place, so a refused or cancelled batch leaves nothing
   * on disk and a re-run finds no half-written file.
   */
  paths: readonly string[] | ((_output: PlannedAudioOutput, _index: number) => string)
}

export interface AudioDerivativeFile {
  output: PlannedAudioOutput
  path: string
  bytes: Uint8Array
}

interface NativeAudioData {
  timestamp: number
  duration?: number | null
  close: () => void
}

interface NativeAudioChunk {
  timestamp: number
  duration?: number | null
  byteLength: number
  copyTo: (_destination: Uint8Array) => void
}

interface NativeAudioDecoderConfig {
  codec: string
  sampleRate: number
  numberOfChannels: number
  description?: Uint8Array
}

interface NativeAudioEncoderConfig {
  codec: string
  sampleRate: number
  numberOfChannels: number
  bitrate: number
}

interface NativeAudioDecoderInstance {
  configure: (_config: NativeAudioDecoderConfig) => void
  decode: (_chunk: unknown) => void
  flush: () => Promise<void>
  close: () => void
}

interface NativeAudioEncoderInstance {
  configure: (_config: NativeAudioEncoderConfig) => void
  encode: (_data: NativeAudioData) => void
  flush: () => Promise<void>
  close: () => void
}

interface NativeAudioDecoderConstructor {
  new (_init: { output: (_data: NativeAudioData) => void, error: (_error: Error) => void }): NativeAudioDecoderInstance
  isConfigSupported: (_config: NativeAudioDecoderConfig) => Promise<{ supported?: boolean }>
}

interface NativeAudioEncoderConstructor {
  new (_init: { output: (_chunk: NativeAudioChunk, _metadata?: { decoderConfig?: { description?: ArrayBuffer | ArrayBufferView } }) => void, error: (_error: Error) => void }): NativeAudioEncoderInstance
  isConfigSupported: (_config: NativeAudioEncoderConfig) => Promise<{ supported?: boolean }>
}

interface NativeEncodedAudioChunkConstructor {
  new (_init: { type: 'key', timestamp: number, duration?: number, data: Uint8Array }): unknown
}

interface WebCodecsGlobals {
  AudioDecoder?: NativeAudioDecoderConstructor
  AudioEncoder?: NativeAudioEncoderConstructor
  EncodedAudioChunk?: NativeEncodedAudioChunkConstructor
}

function webcodecs(): WebCodecsGlobals {
  return globalThis as typeof globalThis & WebCodecsGlobals
}

function decoderCodec(codec: AudioCodec): string {
  if (codec === 'aac') return 'mp4a.40.2'
  if (codec === 'opus') return 'opus'
  if (codec === 'mp3') return 'mp3'
  if (codec === 'flac') return 'flac'
  throw new TypeError(`Native audio decoding is not configured for ${codec}`)
}

function encoderCodec(codec: NativeAudioCodec): string {
  return codec === 'aac' ? 'mp4a.40.2' : codec
}

/** The reason an abort gave, or a plain error when it gave none. */
function throwIfAborted(signal: AbortSignal | undefined, message: string): void {
  if (signal?.aborted) {
    throw signal.reason ?? new Error(message)
  }
}

async function ensureDefaultFormats(inputs: boolean, outputs: boolean): Promise<void> {
  const [mp3, aac, ogg, flac, wav] = await Promise.all([
    import('@ts-audio/mp3'),
    import('@ts-audio/aac'),
    import('@ts-audio/ogg'),
    import('@ts-audio/flac'),
    import('@ts-audio/wav'),
  ])
  if (inputs) {
    const names = new Set(getInputFormats().map(format => format.name))
    for (const format of [new mp3.Mp3InputFormat(), new aac.AacInputFormat(), new ogg.OggInputFormat(), new flac.FlacInputFormat(), new wav.WavInputFormat()]) {
      if (!names.has(format.name)) registerInputFormat(format)
    }
  }
  if (outputs) {
    const names = new Set(getOutputFormats().map(format => format.name))
    for (const format of [new mp3.Mp3OutputFormat(), new aac.AacOutputFormat(), new ogg.OggOutputFormat()]) {
      if (!names.has(format.name)) registerOutputFormat(format)
    }
  }
}

function descriptionBytes(value?: ArrayBuffer | ArrayBufferView): Uint8Array | undefined {
  if (!value) return undefined
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
  return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
}

/**
 * Everything the batch needs this machine to do, checked at once so one
 * impossible target refuses the batch before a packet is read or a byte
 * is written: a copy needs a container that carries the codec, and a
 * transcode needs a native decoder for the source and a native encoder
 * for the target.
 */
async function assertOutputsViable(
  plan: AudioDeliveryPlan,
  track: AudioTrack,
  outputs: Output[],
): Promise<void> {
  const problems: string[] = []
  const transcodes: PlannedAudioOutput[] = []
  for (const [index, planned] of plan.outputs.entries()) {
    if (planned.action === 'copy') {
      try {
        assertCodecSupported(outputs[index].getFormat(), track.codec)
      }
      catch (error) {
        problems.push(`${planned.format}: ${error instanceof Error ? error.message : String(error)}`)
      }
      continue
    }
    transcodes.push(planned)
  }
  if (transcodes.length > 0) {
    const globals = webcodecs()
    if (!globals.AudioDecoder || !globals.AudioEncoder || !globals.EncodedAudioChunk) {
      problems.push(`native WebCodecs AudioDecoder and AudioEncoder are required for ${transcodes.map(output => output.format).join(', ')}`)
    }
    else {
      let decodable = false
      try {
        const support = await globals.AudioDecoder.isConfigSupported({
          codec: decoderCodec(track.codec),
          sampleRate: track.sampleRate,
          numberOfChannels: track.channels,
          description: track.codecDescription,
        })
        decodable = !!support.supported
      }
      catch { decodable = false }
      if (!decodable) problems.push(`native decoding of ${track.codec} is unavailable`)
      // One check per distinct encoder configuration.
      const checked = new Set<string>()
      for (const planned of transcodes) {
        const config: NativeAudioEncoderConfig = {
          codec: encoderCodec(planned.format),
          sampleRate: track.sampleRate,
          numberOfChannels: track.channels,
          bitrate: planned.bitrate,
        }
        const key = JSON.stringify(config)
        if (checked.has(key)) continue
        checked.add(key)
        let encodable = false
        try {
          encodable = !!(await globals.AudioEncoder.isConfigSupported(config)).supported
        }
        catch { encodable = false }
        if (!encodable) problems.push(`${planned.format}: native encoding at ${planned.bitrate} b/s is unavailable`)
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`This machine cannot deliver the batch: ${problems.join('; ')}`)
  }
}

/**
 * Decode and encode one audio track through native WebCodecs, streaming the
 * resulting packets directly into the selected ts-audio muxer.
 */
export async function transcodeAudioWithWebCodecs(
  input: Input,
  output: Output,
  options: NativeAudioTranscodeOptions,
): Promise<NativeAudioTranscodeResult> {
  const globals = webcodecs()
  let decoder: NativeAudioDecoderInstance | undefined
  let encoder: NativeAudioEncoderInstance | undefined
  try {
    if (!globals.AudioDecoder || !globals.AudioEncoder || !globals.EncodedAudioChunk) {
      throw new Error('Native WebCodecs AudioDecoder and AudioEncoder are required')
    }
    const track = await input.getPrimaryTrack()
    if (!track) throw new Error('No audio track found in input')
    const bitrate = options.bitrate ?? track.bitrate ?? (options.codec === 'opus' ? 128_000 : options.codec === 'aac' ? 160_000 : 192_000)
    const decoderConfig: NativeAudioDecoderConfig = {
      codec: decoderCodec(track.codec),
      sampleRate: track.sampleRate,
      numberOfChannels: track.channels,
      description: track.codecDescription,
    }
    const encoderConfig: NativeAudioEncoderConfig = {
      codec: encoderCodec(options.codec),
      sampleRate: track.sampleRate,
      numberOfChannels: track.channels,
      bitrate,
    }
    const [decoderSupport, encoderSupport] = await Promise.all([
      globals.AudioDecoder.isConfigSupported(decoderConfig),
      globals.AudioEncoder.isConfigSupported(encoderConfig),
    ])
    if (!decoderSupport.supported) throw new Error(`Native ${track.codec} decoding is unavailable`)
    if (!encoderSupport.supported) throw new Error(`Native ${options.codec} encoding is unavailable`)

    output.setMetadata(await input.getMetadata())
    let outputTrackId: number | undefined
    let fatalError: Error | undefined
    let packets = 0
    let inputBytes = 0
    let outputBytes = 0
    let writes = Promise.resolve()
    encoder = new globals.AudioEncoder({
      output: (chunk, metadata) => {
        if (outputTrackId === undefined) {
          outputTrackId = output.addAudioTrack({
            codec: options.codec,
            sampleRate: track.sampleRate,
            channels: track.channels,
            bitrate,
            codecDescription: descriptionBytes(metadata?.decoderConfig?.description),
          }).id
        }
        const data = new Uint8Array(chunk.byteLength)
        chunk.copyTo(data)
        const packet: EncodedPacket = {
          data,
          timestamp: chunk.timestamp / 1_000_000,
          duration: chunk.duration === undefined || chunk.duration === null ? undefined : chunk.duration / 1_000_000,
          isKeyframe: true,
          trackId: outputTrackId,
        }
        packets++
        outputBytes += data.byteLength
        writes = writes.then(() => output.writePacket(outputTrackId!, packet))
      },
      error: error => { fatalError = error },
    })
    decoder = new globals.AudioDecoder({
      output: (data) => {
        try {
          encoder!.encode(data)
        }
        finally {
          data.close()
        }
      },
      error: error => { fatalError = error },
    })
    const batchSize = Math.max(1, Math.min(256, Math.floor(options.batchSize ?? 32)))

    decoder.configure(decoderConfig)
    encoder.configure(encoderConfig)
    let queued = 0
    for await (const packet of input.packets(track.id)) {
      throwIfAborted(options.signal, 'Audio transcode aborted')
      inputBytes += packet.data.byteLength
      decoder.decode(new globals.EncodedAudioChunk({
        type: 'key',
        timestamp: Math.round(packet.timestamp * 1_000_000),
        duration: packet.duration === undefined ? undefined : Math.round(packet.duration * 1_000_000),
        data: packet.data,
      }))
      queued++
      if (queued >= batchSize) {
        await decoder.flush()
        await encoder.flush()
        await writes
        if (fatalError) throw fatalError
        queued = 0
      }
    }
    await decoder.flush()
    await encoder.flush()
    await writes
    if (fatalError) throw fatalError
    throwIfAborted(options.signal, 'Audio transcode aborted')
    if (outputTrackId === undefined || packets === 0) throw new Error('Native audio encoder produced no packets')
    const bytes = await output.finalize()
    return { bytes, codec: options.codec, packets, inputBytes, outputBytes }
  }
  finally {
    // Every exit -- done, refused or aborted -- frees the decoder, the
    // encoder and the input, so a cancelled batch holds nothing open
    // and the next run starts from nothing.
    try {
      decoder?.close()
    }
    catch { /* already closed */ }
    try {
      encoder?.close()
    }
    catch { /* already closed */ }
    await input.close()
  }
}

/**
 * Execute every output in a delivery plan from one reusable source.
 *
 * The whole batch is pre-flighted before anything is produced: the plan
 * must be executable, every output's container and codec must be viable
 * on this machine, and the source must yield a track. One impossible
 * target refuses the batch before a byte of any version is written.
 * Every input is closed on every exit, so a cancelled or failed batch
 * holds nothing open and a re-run starts from nothing.
 */
export async function generateAudioDerivatives(
  source: Source | string | Uint8Array | ArrayBuffer,
  plan: AudioDeliveryPlan,
  options: AudioDerivativeOptions = {},
): Promise<AudioDerivative[]> {
  assertAudioPlanExecutable(plan)
  if (!options.inputFactory || !options.outputFactory) {
    await ensureDefaultFormats(!options.inputFactory, !options.outputFactory)
  }
  if (!options.inputFactory && typeof source === 'object' && 'type' in source && source.type === 'stream' && plan.outputs.length > 1) {
    throw new TypeError('Multiple audio derivatives from a stream require an inputFactory')
  }
  throwIfAborted(options.signal, 'Audio derivative generation aborted')

  // Pre-flight: resolve every output and prove every output viable
  // before the first packet is read. Creating an Output writes nothing;
  // its muxer buffers until finalize.
  const outputs = plan.outputs.map(planned => options.outputFactory?.(planned) ?? createOutput(planned.extension))
  const firstInput = options.inputFactory?.() ?? createInput(source)
  let viable = false
  try {
    const track = await firstInput.getPrimaryTrack()
    if (!track) throw new Error('No audio track found in input')
    await assertOutputsViable(plan, track, outputs)
    viable = true
  }
  finally {
    if (!viable) await firstInput.close()
  }

  const derivatives: AudioDerivative[] = []
  // The pre-flight's input serves the first output; if the batch is
  // aborted before it is handed over, it is closed here.
  let firstInputPending = true
  try {
    for (const [index, planned] of plan.outputs.entries()) {
      throwIfAborted(options.signal, 'Audio derivative generation aborted')
      let input: Input
      if (index === 0) {
        firstInputPending = false
        input = firstInput
      }
      else {
        input = options.inputFactory?.() ?? createInput(source)
      }
      const output = outputs[index]
      if (planned.action === 'copy') {
        let conversion: Conversion | undefined
        try {
          conversion = await Conversion.init({ input, output, signal: options.signal })
          derivatives.push({ output: planned, bytes: await conversion.execute() })
        }
        finally {
          // Init failure owns no conversion yet; close the input itself.
          if (conversion) await conversion.close()
          else await input.close()
        }
        continue
      }
      const result = await transcodeAudioWithWebCodecs(input, output, {
        codec: planned.format,
        bitrate: planned.bitrate,
        batchSize: options.batchSize,
        signal: options.signal,
      })
      derivatives.push({ output: planned, bytes: result.bytes })
    }
  }
  catch (error) {
    if (firstInputPending) await firstInput.close()
    throw error
  }
  return derivatives
}

/**
 * Generate every output in a delivery plan and write the files.
 *
 * Nothing appears on disk until every derivative is made: each file is
 * written whole beside its final name and moved into place, so a batch
 * that is refused, fails or is cancelled leaves no half-written file,
 * and re-running the same input lands the same bytes.
 */
export async function deliverAudioDerivatives(
  source: Source | string | Uint8Array | ArrayBuffer,
  plan: AudioDeliveryPlan,
  options: AudioDerivativeFileOptions,
): Promise<AudioDerivativeFile[]> {
  const paths = plan.outputs.map((planned, index) =>
    typeof options.paths === 'function' ? options.paths(planned, index) : options.paths[index])
  const seen = new Set<string>()
  for (const path of paths) {
    if (!path) throw new TypeError('Every planned output needs a file path')
    if (seen.has(path)) throw new TypeError(`Two outputs would write ${path}`)
    seen.add(path)
  }

  // Made whole in memory first: a refusal or a cancel here has not
  // touched the disk at all.
  const derivatives = await generateAudioDerivatives(source, plan, options)
  throwIfAborted(options.signal, 'Audio derivative delivery aborted')

  const fs = await import('node:fs/promises')
  const temps = paths.map(path => `${path}.partial`)
  const placed: string[] = []
  try {
    for (const [index, derivative] of derivatives.entries()) {
      throwIfAborted(options.signal, 'Audio derivative delivery aborted')
      const directory = paths[index].replace(/[^/\\]+$/, '')
      if (directory) await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(temps[index], derivative.bytes)
    }
    for (const [index] of derivatives.entries()) {
      throwIfAborted(options.signal, 'Audio derivative delivery aborted')
      await fs.rename(temps[index], paths[index])
      placed.push(paths[index])
    }
  }
  catch (error) {
    // Nothing half-made stays: temps not yet moved and files this run
    // already placed are all removed.
    await Promise.allSettled([
      ...temps.map(temp => fs.unlink(temp)),
      ...placed.map(path => fs.unlink(path)),
    ])
    throw error
  }
  return derivatives.map((derivative, index) => ({
    output: derivative.output,
    path: paths[index],
    bytes: derivative.bytes,
  }))
}
