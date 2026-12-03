import type { Request, Response } from 'express'
import OpenAI from 'openai'
import { toFile } from 'openai/uploads'

// POST /api/transcribe. Accepts `audio/wav` or `audio/pcm` (raw 16 kHz s16le
// mono — the glasses format). Raw PCM gets a 44-byte RIFF header prepended
// so Whisper accepts it without an ffmpeg hop.
//
// Two providers, picked by TRANSCRIBE_PROVIDER:
//   local  — whisper.cpp's `whisper-server`, started by dev.sh.
//            Free, offline, Metal-accelerated on Apple Silicon.
//   openai — OpenAI's hosted whisper-1. Needs OPENAI_API_KEY.
// When unset, setups that already have OPENAI_API_KEY keep using OpenAI;
// everyone else gets local.

const SAMPLE_RATE = 16_000
const CHANNELS = 1
const BITS_PER_SAMPLE = 16
const LANGUAGE = 'en'

type Provider = 'local' | 'openai'

function provider(): Provider {
  const explicit = process.env.TRANSCRIBE_PROVIDER?.trim().toLowerCase()
  const p = explicit || (process.env.OPENAI_API_KEY ? 'openai' : 'local')
  if (p === 'local' || p === 'openai') return p
  throw new Error(`unknown TRANSCRIBE_PROVIDER "${p}" (expected "local" or "openai")`)
}

function whisperUrl(): string {
  const url = process.env.WHISPER_URL ?? `http://127.0.0.1:${process.env.WHISPER_PORT ?? 8178}`
  return url.replace(/\/+$/, '')
}

export function describeTranscriber(): string {
  try {
    return provider() === 'openai' ? 'openai (whisper-1)' : `local whisper-server at ${whisperUrl()}`
  } catch (err) {
    return (err as Error).message
  }
}

let clientSingleton: OpenAI | null = null
function client(): OpenAI {
  if (clientSingleton) return clientSingleton
  const key = process.env.OPENAI_API_KEY
  if (!key) throw new Error('OPENAI_API_KEY is not set (required when TRANSCRIBE_PROVIDER=openai)')
  clientSingleton = new OpenAI({ apiKey: key })
  return clientSingleton
}

export function pcmToWav(
  pcm: Buffer,
  sampleRate = SAMPLE_RATE,
  channels = CHANNELS,
  bitsPerSample = BITS_PER_SAMPLE,
): Buffer {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8
  const blockAlign = (channels * bitsPerSample) / 8
  const dataSize = pcm.length
  const chunkSize = 36 + dataSize

  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(chunkSize, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16) // subchunk1 size
  header.writeUInt16LE(1, 20)  // PCM
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataSize, 40)

  return Buffer.concat([header, pcm])
}

async function transcribeLocal(wav: Buffer): Promise<string> {
  const url = `${whisperUrl()}/inference`
  const form = new FormData()
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav')
  form.append('language', LANGUAGE)
  form.append('response_format', 'json')

  let res: globalThis.Response
  try {
    res = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) })
  } catch (err) {
    throw new Error(
      `could not reach whisper-server at ${url} — is it running? (./dev.sh starts it): ${(err as Error).message}`,
    )
  }
  const body = await res.text()
  if (!res.ok) throw new Error(`whisper-server HTTP ${res.status}: ${body.slice(0, 300)}`)
  let data: { text?: unknown; error?: unknown }
  try {
    data = JSON.parse(body)
  } catch {
    throw new Error(`whisper-server returned non-JSON: ${body.slice(0, 300)}`)
  }
  if (typeof data.text !== 'string') {
    throw new Error(`whisper-server error: ${String(data.error ?? 'no text in response')}`)
  }
  return data.text.trim()
}

async function transcribeOpenAI(wav: Buffer): Promise<string> {
  const file = await toFile(wav, 'audio.wav', { type: 'audio/wav' })
  const result = await client().audio.transcriptions.create({
    file,
    model: 'whisper-1',
    language: LANGUAGE,
    response_format: 'json',
  })
  return result.text.trim()
}

export async function transcribeHandler(req: Request, res: Response): Promise<void> {
  const body = req.body
  if (!Buffer.isBuffer(body) || body.length === 0) {
    res.status(400).json({ error: 'empty audio body' })
    return
  }

  const contentType = (req.header('content-type') ?? '').toLowerCase().split(';')[0]!.trim()
  let wavBuffer: Buffer
  if (contentType === 'audio/wav' || contentType === 'audio/wave' || contentType === 'audio/x-wav') {
    wavBuffer = body
  } else if (contentType === 'audio/pcm' || contentType === 'application/octet-stream' || contentType === '') {
    // Glasses mic audio is raw PCM. Wrap in a WAV header.
    wavBuffer = pcmToWav(body)
  } else {
    res.status(400).json({ error: `unsupported content-type: ${contentType}` })
    return
  }

  try {
    const text = provider() === 'openai' ? await transcribeOpenAI(wavBuffer) : await transcribeLocal(wavBuffer)
    res.json({ text })
  } catch (err) {
    console.error('[transcribe] failed:', err)
    res.status(502).json({ error: 'transcription_failed' })
  }
}
