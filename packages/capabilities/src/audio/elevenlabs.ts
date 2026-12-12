// @motionshot/capabilities — ElevenLabs:音乐生成与音效生成,共用一把账号密钥。
import type { AudioSource, FetchLike } from '../types.js'
import { audioBytes, clamp } from './http.js'
import { audioPrompt } from './prompt.js'

const BASE = 'https://api.elevenlabs.io'
const TERMS = 'https://elevenlabs.io/terms-of-use'

export function elevenLabsMusicSource(options: { apiKey: string; fetchImpl: FetchLike }): AudioSource {
  const { apiKey, fetchImpl } = options
  return {
    id: 'elevenlabs-music',
    name: 'ElevenLabs Music',
    kinds: ['music'],
    modes: ['generate'],
    cost: 'paid',
    license: 'ElevenLabs 服务条款',
    available: Boolean(apiKey),
    ...(apiKey ? {} : { reason: '未配置 MOTIONSHOT_ELEVENLABS_KEY' }),
    maxSeconds: 600,
    async generate(request) {
      const seconds = clamp(request.seconds ?? 30, 3, 600)
      const response = await fetchImpl(`${BASE}/v1/music?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: { 'xi-api-key': apiKey, 'content-type': 'application/json', accept: 'audio/mpeg' },
        body: JSON.stringify({
          prompt: audioPrompt(request),
          music_length_ms: Math.round(seconds * 1000),
          model_id: 'music_v1',
        }),
      })
      const rendered = await audioBytes(response, 'elevenlabs-music', [
        { source: 'ElevenLabs Music', license: 'ElevenLabs 服务条款', url: TERMS },
      ])
      return { ...rendered, seconds }
    },
  }
}

export function elevenLabsSfxSource(options: { apiKey: string; fetchImpl: FetchLike }): AudioSource {
  const { apiKey, fetchImpl } = options
  return {
    id: 'elevenlabs-sfx',
    name: 'ElevenLabs 音效',
    kinds: ['sfx'],
    modes: ['generate'],
    cost: 'paid',
    license: 'ElevenLabs 服务条款',
    available: Boolean(apiKey),
    ...(apiKey ? {} : { reason: '未配置 MOTIONSHOT_ELEVENLABS_KEY' }),
    maxSeconds: 30,
    async generate(request) {
      const seconds = request.seconds && request.seconds > 0 ? clamp(request.seconds, 0.5, 30) : null
      const response = await fetchImpl(`${BASE}/v1/sound-generation?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: { 'xi-api-key': apiKey, 'content-type': 'application/json', accept: 'audio/mpeg' },
        body: JSON.stringify({
          text: audioPrompt(request),
          model_id: 'eleven_text_to_sound_v3',
          prompt_influence: 0.3,
          ...(seconds ? { duration_seconds: seconds } : {}),
        }),
      })
      const rendered = await audioBytes(response, 'elevenlabs-sfx', [
        { source: 'ElevenLabs SFX', license: 'ElevenLabs 服务条款', url: TERMS },
      ])
      return { ...rendered, ...(seconds ? { seconds } : {}) }
    },
  }
}
