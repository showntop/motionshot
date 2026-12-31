import { describe, expect, it } from 'vitest'
import { parseEnv } from 'node:util'
import { SETTING_KEYS, formatEnvValue, readSettings, settingsView, updateEnv, validateSettings } from './settings.js'

describe('设置:.env 的改写、校验与脱敏', () => {
  it('改写只动给出的键:注释、空行与别的键原样保留;文件里没有的键追加在末尾', () => {
    const before = '# 说明\nMOTIONSHOT_LLM_MODEL=old-model\n\nOTHER=1\n  MOTIONSHOT_LLM_BASE_URL = https://old.example/v1 \nPEXELS_API_KEY=\n'
    const after = updateEnv(before, { MOTIONSHOT_LLM_MODEL: 'new-model', PEXELS_API_KEY: 'px-123', MOTIONSHOT_LLM_KEY: 'sk-1' })
    const parsed = parseEnv(after) as Record<string, string>
    expect(parsed.MOTIONSHOT_LLM_MODEL).toBe('new-model')
    expect(parsed.PEXELS_API_KEY).toBe('px-123')
    expect(parsed.MOTIONSHOT_LLM_KEY).toBe('sk-1')
    expect(parsed.OTHER).toBe('1')
    expect(parsed.MOTIONSHOT_LLM_BASE_URL).toBe('https://old.example/v1')
    expect(after).toContain('# 说明\n')
    expect(after).toContain('\nOTHER=1\n')
    expect(after).toContain('\n  MOTIONSHOT_LLM_BASE_URL = https://old.example/v1 \n')
    expect(after.endsWith('\n')).toBe(true)
    // 文件里本来没有的键只在末尾多出来,不重复
    expect(after.match(/MOTIONSHOT_LLM_KEY=/g)).toHaveLength(1)
  })

  it('还没有文件时起一个带头说明的;读回来和写进去的一致', () => {
    const text = updateEnv(null, { MOTIONSHOT_LLM_KEY: 'sk-1', MOTIONSHOT_LLM_MODEL: 'm', MOTIONSHOT_TTS_VOICE: 'zh-CN Yoyo' })
    expect(text.startsWith('# Motionshot')).toBe(true)
    expect(readSettings(text)).toEqual({ MOTIONSHOT_LLM_KEY: 'sk-1', MOTIONSHOT_LLM_MODEL: 'm', MOTIONSHOT_TTS_VOICE: 'zh-CN Yoyo' })
    expect(text).toContain('MOTIONSHOT_TTS_VOICE="zh-CN Yoyo"')
  })

  it('值的写法:带空格或井号的加双引号,带引号、反斜杠、换行的拒绝', () => {
    expect(formatEnvValue('K', ' plain ')).toBe('plain')
    expect(formatEnvValue('K', 'a#b')).toBe('"a#b"')
    expect(formatEnvValue('K', '')).toBe('')
    for (const bad of ['a"b', "a'b", 'a\\b', 'a\nb']) expect(() => formatEnvValue('K', bad)).toThrow('cannot contain quotes')
  })

  it('校验:只认设置里的键;地址必须是 http(s);模型的密钥与模型名按现值合起来看', () => {
    expect(validateSettings({ MOTIONSHOT_TTS_MODEL: ' tts-1 ' })).toEqual({ MOTIONSHOT_TTS_MODEL: 'tts-1' })
    expect(() => validateSettings({ MOTIONSHOT_LLM_KEY: 'k', MOTIONSHOT_LLM_MODEL: 'm', MOTIONSHOT_TTS_KEY: undefined, junk: 'x' }, {})).toThrow(
      'Unknown setting: junk',
    )
    expect(() => validateSettings({ MOTIONSHOT_LLM_BASE_URL: 'ftp://x' })).toThrow('http(s) URL')
    expect(() => validateSettings({ MOTIONSHOT_LLM_BASE_URL: 'not a url' })).toThrow('http(s) URL')
    // 只提交模型名:现有的没有密钥,合起来还是缺一半
    expect(() => validateSettings({ MOTIONSHOT_LLM_MODEL: 'm' }, {})).toThrow('set together')
    // 密钥来自别的入口时,模型名可以单独存在(多家入口共用一套设置页)
    expect(validateSettings({ MOTIONSHOT_LLM_MODEL: 'glm-5.4' }, {}, { MOTIONSHOT_LLM_PROVIDER_GLM_KEY: 'k' })).toEqual({ MOTIONSHOT_LLM_MODEL: 'glm-5.4' })
    // 现有的已经有密钥:只换模型名可以;把模型名清掉不行
    expect(validateSettings({ MOTIONSHOT_LLM_MODEL: 'm2' }, { MOTIONSHOT_LLM_KEY: 'k', MOTIONSHOT_LLM_MODEL: 'm1' })).toEqual({ MOTIONSHOT_LLM_MODEL: 'm2' })
    expect(() => validateSettings({ MOTIONSHOT_LLM_MODEL: '' }, { MOTIONSHOT_LLM_KEY: 'k', MOTIONSHOT_LLM_MODEL: 'm1' })).toThrow('set together')
    // 两个都清掉是"不配模型",可以
    expect(validateSettings({ MOTIONSHOT_LLM_KEY: '', MOTIONSHOT_LLM_MODEL: '' }, { MOTIONSHOT_LLM_KEY: 'k', MOTIONSHOT_LLM_MODEL: 'm1' })).toEqual({ MOTIONSHOT_LLM_KEY: '', MOTIONSHOT_LLM_MODEL: '' })
    expect(() => validateSettings({ MOTIONSHOT_LLM_KEY: 'sk"1' })).toThrow('cannot contain quotes')
    expect(() => validateSettings(null)).toThrow('Expected a values object')
    expect(() => validateSettings([])).toThrow('Expected a values object')
  })

  it('视图:普通项给原文,密钥只给配了没有;来自启动环境的键单列', () => {
    const view = settingsView({ MOTIONSHOT_LLM_KEY: 'sk-secret', MOTIONSHOT_LLM_MODEL: 'gpt-4o', MOTIONSHOT_LLM_BASE_URL: ' https://x/v1 ', PEXELS_API_KEY: '' }, ['MOTIONSHOT_LLM_KEY'])
    expect(view.values.MOTIONSHOT_LLM_MODEL).toBe('gpt-4o')
    expect(view.values.MOTIONSHOT_LLM_BASE_URL).toBe('https://x/v1')
    expect(view.secrets).toEqual(Object.fromEntries(SETTING_KEYS.filter((key) => /KEY$/.test(key)).map((key) => [key, key === 'MOTIONSHOT_LLM_KEY'])))
    expect(JSON.stringify(view)).not.toContain('sk-secret')
    expect(view.fromShell).toEqual(['MOTIONSHOT_LLM_KEY'])
    // 每个设置里的键都有位置
    expect(view.values).toHaveProperty('MOTIONSHOT_TTS_VOICE')
    expect(view.values.MOTIONSHOT_TTS_VOICE).toBe('')
  })
})
