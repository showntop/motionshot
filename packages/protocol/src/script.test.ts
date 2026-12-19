import { describe, expect, it } from 'vitest'
import { autoBeatId, BEAT_FIELDS, beatHash, fingerprintBeats, parseScriptDoc, renderScriptDoc, scriptFileOf, spokenChars, STORYBOARD_FILE, SCRIPT_FILE } from './script.js'

describe('逐拍文档语法(script.md / storyboard.md)', () => {
  it('按模式选文件:文案驱动 script.md,画面驱动 storyboard.md', () => {
    expect(scriptFileOf('script')).toBe(SCRIPT_FILE)
    expect(scriptFileOf('visual')).toBe(STORYBOARD_FILE)
  })

  it('解析标题行与带标签字段:编号即拍 id,秒数可省,同义标签归一', () => {
    const doc = parseScriptDoc([
      '# 口径',
      '总目标 30 秒',
      '',
      '## 01 · 一个反常识的瞬间 · 6s',
      '短标题字:它还不会',
      '口播:先说一件不可能的事。',
      '画面:黑底上光标自己动起来',
      '事实:见 research.json #1',
      '',
      '## 02 拆解 · 12.5s',
      '**屏显**:三步',
      '- **旁白**:第一，看见屏幕；',
      '  第二，决定下一步。',
      '声音:低频脉冲',
      '',
      '## 03 · 收住',
      '画面:收黑',
    ].join('\n'))
    expect(doc.preamble).toBe('# 口径\n总目标 30 秒')
    expect(doc.beats).toEqual([
      {
        id: '01',
        title: '一个反常识的瞬间',
        seconds: 6,
        fields: {
          screen: '它还不会',
          say: '先说一件不可能的事。',
          visual: '黑底上光标自己动起来',
          facts: '见 research.json #1',
        },
      },
      {
        id: '02',
        title: '拆解',
        seconds: 12.5,
        fields: {
          screen: '三步',
          say: '第一，看见屏幕；\n第二，决定下一步。',
          sound: '低频脉冲',
        },
      },
      {
        id: '03',
        title: '收住',
        seconds: null,
        fields: { visual: '收黑' },
      },
    ])
  })

  it('认不出的行当上一字段的续行;标题行之前的都留在前言', () => {
    const doc = parseScriptDoc('前言行\n## 01 · 标题 · 5s\n画面:第一行\n第二行续着写\n\n第三段')
    expect(doc.preamble).toBe('前言行')
    expect(doc.beats[0]!.fields.visual).toBe('第一行\n第二行续着写\n\n第三段')
  })

  it('写回时前言原样保留、字段按固定顺序重排,再解析得到同一份文档', () => {
    const doc = {
      preamble: '口径:竖屏 30 秒',
      beats: [
        { id: '01', title: '钩子', seconds: 6, fields: { say: '一句话', visual: '光标自己动', facts: '出处 A' } },
        { id: '02', title: '拆解', seconds: 24, fields: { visual: '第一行\n第二行' } },
      ],
    }
    const source = renderScriptDoc(doc)
    expect(source).toContain('## 01 · 钩子 · 6s')
    expect(source.indexOf('画面:')).toBeLessThan(source.indexOf('口播:'))
    expect(source.indexOf('口播:')).toBeLessThan(source.indexOf('事实:'))
    expect(parseScriptDoc(source)).toEqual(doc)
  })

  it('按拍指纹:只有改动的那一拍指纹变化,删掉/新增的拍在前言里不影响指纹', () => {
    const beats = [
      { id: '01', title: '钩子', seconds: 6, fields: { say: '一句' } },
      { id: '02', title: '拆解', seconds: 10, fields: { say: '两句' } },
    ]
    const before = fingerprintBeats(beats)
    const changed = beatHash({ ...beats[1]!, fields: { say: '改过了' } })
    expect(changed).not.toBe(before['02'])
    expect(beatHash(beats[0]!)).toBe(before['01'])
    expect(beatHash({ ...beats[0]!, fields: { say: '一句', visual: '' } })).toBe(before['01'])
    expect(Object.keys(BEAT_FIELDS)).toHaveLength(8)
  })

  it('口播字数只数要念出来的字:汉字、字母、数字,不数标点与空白', () => {
    expect(spokenChars('你好，Agent 2026！')).toBe(2 + 5 + 4)
    expect(spokenChars('  。、！\n')).toBe(0)
  })

  it('新拍编号:插在某一拍后面用 03a 且按顺序取下一个字母,缺省接最大数字', () => {
    const beats = ['01', '02', '03', '04'].map((id) => ({ id, title: id, seconds: 5, fields: {} }))
    expect(autoBeatId(beats, '02')).toBe('02a')
    expect(autoBeatId([...beats, { id: '02a', title: '过渡', seconds: 2, fields: {} }], '02')).toBe('02b')
    expect(autoBeatId([...beats, { id: '02a', title: '过渡', seconds: 2, fields: {} }], '02a')).toBe('02b')
    expect(autoBeatId(beats)).toBe('05')
    expect(autoBeatId([{ id: '01', title: 'a', seconds: 1, fields: {} }, { id: '03', title: 'c', seconds: 1, fields: {} }])).toBe('04')
  })
})
