// @motionshot/capabilities — 按环境变量装配远程音频来源;没配密钥的也列出来,只是 available=false。
import type { AudioSource, FetchLike } from '../types.js'
import { elevenLabsMusicSource, elevenLabsSfxSource } from './elevenlabs.js'
import { falSource } from './fal.js'
import { freesoundSource } from './freesound.js'
import { jamendoSource } from './jamendo.js'
import { miniMaxMusicSource } from './minimax.js'
import { replicateSource } from './replicate.js'
import { stabilitySource } from './stability.js'
import { sunoSource } from './suno.js'

export interface AudioEnv {
  /** ElevenLabs:音乐与音效共用,和旁白 TTS 是同一把账号密钥 */
  MOTIONSHOT_ELEVENLABS_KEY?: string
  MOTIONSHOT_STABILITY_KEY?: string
  /** MiniMax:音乐专用密钥优先,没填就用旁白那把账号密钥 */
  MOTIONSHOT_MINIMAX_MUSIC_KEY?: string
  MOTIONSHOT_MINIMAX_KEY?: string
  MOTIONSHOT_MINIMAX_MUSIC_BASE_URL?: string
  MOTIONSHOT_MINIMAX_MUSIC_MODEL?: string
  /** Suno 没有官方公开 API:默认走 Kunavo,base 与模型可换 */
  MOTIONSHOT_SUNO_KEY?: string
  MOTIONSHOT_SUNO_BASE_URL?: string
  MOTIONSHOT_SUNO_MODEL?: string
  /** fal:默认 Stable Audio 3,模型可换成同协议的音乐/音效模型 */
  MOTIONSHOT_FAL_KEY?: string
  MOTIONSHOT_FAL_MUSIC_MODEL?: string
  MOTIONSHOT_FAL_SFX_MODEL?: string
  /** Replicate:默认 meta/musicgen */
  MOTIONSHOT_REPLICATE_KEY?: string
  MOTIONSHOT_REPLICATE_MODEL?: string
  /** 现成素材检索 */
  MOTIONSHOT_FREESOUND_KEY?: string
  MOTIONSHOT_JAMENDO_KEY?: string
}

export function createRemoteAudioSources(env: AudioEnv = {}, fetchImpl: FetchLike = globalThis.fetch): AudioSource[] {
  const eleven = env.MOTIONSHOT_ELEVENLABS_KEY?.trim() ?? ''
  const stability = env.MOTIONSHOT_STABILITY_KEY?.trim() ?? ''
  const minimax = env.MOTIONSHOT_MINIMAX_MUSIC_KEY?.trim() || env.MOTIONSHOT_MINIMAX_KEY?.trim() || ''
  const suno = env.MOTIONSHOT_SUNO_KEY?.trim() ?? ''
  const fal = env.MOTIONSHOT_FAL_KEY?.trim() ?? ''
  const replicate = env.MOTIONSHOT_REPLICATE_KEY?.trim() ?? ''
  const freesound = env.MOTIONSHOT_FREESOUND_KEY?.trim() ?? ''
  const jamendo = env.MOTIONSHOT_JAMENDO_KEY?.trim() ?? ''
  return [
    elevenLabsMusicSource({ apiKey: eleven, fetchImpl }),
    elevenLabsSfxSource({ apiKey: eleven, fetchImpl }),
    stabilitySource({ apiKey: stability, fetchImpl }),
    miniMaxMusicSource({
      apiKey: minimax,
      fetchImpl,
      ...(env.MOTIONSHOT_MINIMAX_MUSIC_BASE_URL?.trim() ? { baseUrl: env.MOTIONSHOT_MINIMAX_MUSIC_BASE_URL.trim() } : {}),
      ...(env.MOTIONSHOT_MINIMAX_MUSIC_MODEL?.trim() ? { model: env.MOTIONSHOT_MINIMAX_MUSIC_MODEL.trim() } : {}),
    }),
    sunoSource({
      apiKey: suno,
      fetchImpl,
      ...(env.MOTIONSHOT_SUNO_BASE_URL?.trim() ? { baseUrl: env.MOTIONSHOT_SUNO_BASE_URL.trim() } : {}),
      ...(env.MOTIONSHOT_SUNO_MODEL?.trim() ? { model: env.MOTIONSHOT_SUNO_MODEL.trim() } : {}),
    }),
    falSource({
      apiKey: fal,
      fetchImpl,
      ...(env.MOTIONSHOT_FAL_MUSIC_MODEL?.trim() ? { musicModel: env.MOTIONSHOT_FAL_MUSIC_MODEL.trim() } : {}),
      ...(env.MOTIONSHOT_FAL_SFX_MODEL?.trim() ? { sfxModel: env.MOTIONSHOT_FAL_SFX_MODEL.trim() } : {}),
    }),
    replicateSource({
      apiKey: replicate,
      fetchImpl,
      ...(env.MOTIONSHOT_REPLICATE_MODEL?.trim() ? { model: env.MOTIONSHOT_REPLICATE_MODEL.trim() } : {}),
    }),
    freesoundSource({ token: freesound, fetchImpl }),
    jamendoSource({ clientId: jamendo, fetchImpl }),
  ]
}
