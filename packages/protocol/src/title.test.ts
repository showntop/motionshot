import { describe, expect, it } from 'vitest'
import { cleanFilmTitle, isCapabilityQuestion, isChitchat, isPureDirective } from './title.js'

describe('片名整理', () => {
  it('去掉指挥语与体裁词', () => {
    expect(cleanFilmTitle('做一支小猫在雨里等主人的短片')).toMatchObject({ ok: true, title: '小猫在雨里等主人' })
    expect(cleanFilmTitle('我想做一个关于猫的短片')).toMatchObject({ ok: true, title: '关于猫' })
    expect(cleanFilmTitle('做一支关于猫的三十秒短片')).toMatchObject({ ok: true, title: '关于猫的三十秒' })
  })

  it('去掉书名号与结尾标点', () => {
    expect(cleanFilmTitle('《引力练习》')).toMatchObject({ ok: true, title: '引力练习' })
    expect(cleanFilmTitle('代码的脾气。')).toMatchObject({ ok: true, title: '代码的脾气' })
  })

  it('只写规格的句子不算片名', () => {
    const result = cleanFilmTitle('做一支 8 秒横屏短片（1920×1080，30fps）')
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('时长')
    // 时长开头但带内容的仍然是名字
    expect(cleanFilmTitle('20 秒的咖啡机讲解')).toMatchObject({ ok: true, title: '20 秒的咖啡机讲解' })
  })

  it('问句、能力提问与指令语不算片名', () => {
    expect(cleanFilmTitle('你有哪些渲染引擎').ok).toBe(false)
    expect(cleanFilmTitle('你能做什么').ok).toBe(false)
    expect(cleanFilmTitle('下一步做什么').ok).toBe(false)
    expect(cleanFilmTitle('要做一个什么样的片子？').ok).toBe(false)
  })

  it('普通片名原样保留,过长的在词边界截断', () => {
    expect(cleanFilmTitle('海边的快乐一天')).toMatchObject({ ok: true, title: '海边的快乐一天' })
    expect(cleanFilmTitle('A system diagram comes alive')).toMatchObject({ ok: true, title: 'A system diagram comes alive' })
    const long = cleanFilmTitle('一个非常非常非常非常非常非常非常非常长的片名', { maxLength: 10 })
    expect(long.title.length).toBeLessThanOrEqual(10)
    expect(long.title.endsWith(' ')).toBe(false)
  })
})

describe('能力提问', () => {
  it('认出在问产品能力的话', () => {
    for (const text of ['你有哪些渲染引擎', '你支持哪些格式', '你能做什么', '你会做视频吗', '怎么用', '你支持竖屏吗']) {
      expect(isCapabilityQuestion(text), text).toBe(true)
    }
  })

  it('不把具体的做片需求当成能力提问', () => {
    for (const text of ['做一支关于猫的短片', '你能做一个猫咪视频吗', '帮我剪一个 30 秒预告', '为什么天空是蓝的']) {
      expect(isCapabilityQuestion(text), text).toBe(false)
    }
  })
})

describe('需求与片名脱钩', () => {
  it('问候与纯指令不算需求;有内容的问句算需求', () => {
    expect(isChitchat('你好，')).toBe(true)
    expect(isPureDirective('你好')).toBe(true)
    expect(isPureDirective('做个视频')).toBe(true)
    expect(isPureDirective('做一支 8 秒横屏短片')).toBe(true)
    expect(isPureDirective('能不能做一个关于黑洞的视频？')).toBe(false)
    expect(isPureDirective('你好，做一个宇宙视频')).toBe(false)
    expect(isPureDirective('把开头改慢一点')).toBe(false)
  })
})
