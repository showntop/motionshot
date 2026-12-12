import { describe, expect, it } from 'vitest'
import { doctor } from './doctor.js'

describe('motionshot doctor', () => {
  it('只报配没配:模型没配、可选没配、密钥原文不出现', () => {
    /** Node 与 ffmpeg 查的是本机,这两项跟着机器走;这里只看与配置有关的行 */
  const report = doctor({ env: { MOTIONSHOT_LLM_MODEL: 'm-only' }, root: '/tmp/ov-doctor-root', openfilmReport: () => 'OpenFilm doctor\n✓ (替身)' })
    const text = report.lines.join('\n')
    // 模型密钥与模型名缺一半:当作没配
    expect(text).toMatch(/✗ 模型\s+未配置\(只能浏览,不能创作\)/)
    expect(text).toMatch(/要处理:\n(?:  .*\n)*  模型:/)
    expect(text).toContain('○ 图片生成')
    expect(text).not.toContain('sk-image-9')
    expect(text).toContain('/tmp/ov-doctor-root')
    expect(text).toContain('OpenFilm 自己的体检')
    expect(text).not.toContain('sk-image-9')
  })

  it('模型配齐了:报模型名与接口地址,不报密钥', () => {
    const report = doctor({
      env: { MOTIONSHOT_LLM_KEY: 'sk-secret-7', MOTIONSHOT_LLM_MODEL: 'ui-model', MOTIONSHOT_LLM_BASE_URL: 'https://llm.example/v1' },
      root: '/tmp/ov-doctor-root',
      openfilmReport: () => 'OpenFilm doctor\n✓ (替身)',
    })
    const text = report.lines.join('\n')
    expect(text).toMatch(/✓ 模型\s+已配置:ui-model\(接口 https:\/\/llm\.example\/v1\)/)
    expect(text).toContain('✓ (替身)')
    expect(text).not.toContain('sk-secret-7')
    // 配置这一侧没有要处理的:能不能全绿只取决于本机的 Node 与 ffmpeg
    expect(text.startsWith('Motionshot doctor\n\n')).toBe(true)
    expect(report.ok).toBe(!/✗ (Node|ffmpeg)/.test(text))
  })
})
