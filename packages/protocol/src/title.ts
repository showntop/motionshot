// @motionshot/protocol — 片名整理。用户原话和模型给的标题都从这里过一遍:
// 去掉"做一支"这类指挥语与结尾的体裁词,拒绝问句、能力提问和只写规格的句子。
// 这里只做文本整理,不替模型决定这部片子叫什么。

/** 开头的指挥语("做一支""帮我拍一条""我想做个"):它说的是要干什么,不是这部片子叫什么 */
const DIRECTIVE_HEAD =
  /^(?:请|麻烦)?\s*(?:我们|我|你)?\s*(?:想要?|要)?\s*(?:帮我|给我|替(?:我|你)?|帮忙)?\s*(?:做|拍|剪|制作|生成|出|来)\s*(?:\d+|一|两|几)?\s*(?:支|条|个|部|段|集|版|张|只|次)\s*/

/** "我想要一个…"没有动词,但同样是"要干什么" */
const WANT_HEAD = /^(?:请|麻烦)?\s*(?:我们|我|你)?\s*(?:想要?|要)\s*(?:\d+|一|两|几)?\s*(?:支|条|个|部|段|集|版|张|只|次)\s*/

/** 结尾的体裁词("…的短片"):同样是"要干什么",不是名字 */
const GENRE_TAIL = /(?:的)?(?:短视频|短片|视频|片子|小片|动画片?)$/

/** 只剩指挥语或占位词的句子不该当片名 */
const COMMAND_HEAD = /^(?:继续|下一步|接下来|下面|后面|再开|再来|再做|做第\d+部)|^(?:新片子|未命名|短片|视频|片子|动画|film|untitled)$/i

/** 只写时长、画幅、分辨率的句子不是名字(带内容的"20 秒的咖啡机讲解"仍然是名字) */
const SPEC_ONLY = /^(?:(?:\d+\s*(?:秒|分钟|分|s|sec|min|fps|帧)|(?:横屏|竖屏|方屏|横版|竖版)|(?:\d{3,4}\s*[x×*]\s*\d{3,4}))[\s,，、/]*)+$/i

const QUOTE_EDGE = /^[《「『"'“”‘’(\[【]+|[》」』"'“”‘’)\]】]+$/g

const TRAILING_PUNCT = /[，,。.！!？?；;:：、\s]+$/

/** 问助手"你能做什么""你有哪些渲染引擎"这类话:是在探路,不是在说这部片子要什么 */
const CAPABILITY_QUESTION = [
  /^(?:你|您)\s*(?:是|叫)(?:谁|什么)/,
  /^(?:你|您)\s*(?:能|会|可以)\s*(?:帮我)?\s*(?:做|干|帮)?\s*(?:点|些)?\s*(?:什么|啥|哪些|干嘛|嘛)(?:事|东西|视频|片子)?\s*[?？]?\s*$/,
  /^(?:你|您)\s*(?:有|支持|提供|能|会|可以)\s*(?:哪些|什么|几种|多少|哪几种)\s*(?:渲染引擎|引擎|功能|能力|工具|模型|素材|格式|风格|音色|库|视频类型|片子类型|语言|画幅|分辨率)/,
  /^(?:你|您)\s*(?:有|支持|提供)\s*.*\s*吗\s*[?？]?\s*$/,
  /^(?:你|您)\s*(?:能|会|可以)\s*(?:做|生成|制作)\s*(?:视频|片子|短片|动画)\s*吗\s*[?？]?\s*$/,
  /^(?:怎么|如何)\s*(?:用|使用|操作|开始|上手)/,
]

export interface FilmTitleResult {
  ok: boolean
  /** 整理后的片名;ok=false 时为空串 */
  title: string
  /** 为什么不算片名;ok=true 时没有 */
  reason?: string
}

/** 打招呼、应答这类话不是需求,也不该拿来当片名 */
const CHITCHAT =
  /^(hi+|hi there|hello|hey|yo|test|ok(ay)?|thanks|thank you|你好|您好|嗨|哈喽|哈啰|在吗|在么|在不在|测试|收到|好的|好+|嗯+|谢谢|多谢|继续|开始吧?|(?:下一步|接下来|下面|后面)(?:要|该|可以|能)?(?:做|干)(?:什么|啥)呢?)[\s!！。.,，?？~～…]*$/i

/** 整句话就是招呼或应答 */
export function isChitchat(text: string): boolean {
  return CHITCHAT.test(String(text ?? '').trim())
}

/** 一句话按标点切成子句:问号也在内,问句要在切之前判断 */
function clausesOf(text: string): string[] {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(/[，,。.！!？?；;\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
}

/**
 * 这句话没有可记录的需求:只说了"做什么"(做个视频)、只写了规格,或只剩招呼。
 * 用来决定要不要写 brief——取不出片名不等于没有需求。
 */
export function isPureDirective(text: string): boolean {
  const clause = clausesOf(text).find((part) => !isChitchat(part))
  if (!clause) return true
  const result = cleanFilmTitle(clause)
  if (result.ok) return false
  return result.reason === '这句话只说了"做什么",没有片名' || result.reason === '片名不要只写时长、画幅或分辨率' || result.reason === '片名不要用指令语或占位词'
}

/** 这句话是不是在问产品/助手的能力,而不是在说这一部要做什么 */
export function isCapabilityQuestion(text: string): boolean {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return false
  return CAPABILITY_QUESTION.some((pattern) => pattern.test(flat))
}

function invalid(reason: string): FilmTitleResult {
  return { ok: false, title: '', reason }
}

/**
 * 从一句话里取一个像片名的短句。maxLength 缺省 30:中文片名通常更短,
 * 模型给的长标题在词边界截断,不会截出半个括号。
 */
export function cleanFilmTitle(raw: string, options: { maxLength?: number } = {}): FilmTitleResult {
  const maxLength = options.maxLength ?? 30
  let text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return invalid('片名是空的')
  text = text.split(/[\n\r]/)[0]!.trim()
  text = text.replace(QUOTE_EDGE, '').trim()
  if (!text) return invalid('片名是空的')
  if (/[?？]\s*$/.test(text)) return invalid('片名不要用问句')
  if (isCapabilityQuestion(text)) return invalid('这是在问能力,不是片名')

  // 结尾的规格括号"(1920×1080,30fps)"不是片名;带字的不动("代码的脾气(上)")
  text = text.replace(/\s*[（(][^）)]*\d[^）)]*[）)]\s*$/g, '').trim()

  // "做一支 8 秒横屏短片(1920×1080" 这类:括号没闭合就从括号处截断,别把规格带进片名
  const open = text.search(/[（(]/)
  if (open > 0 && !/[）)]/.test(text.slice(open))) text = text.slice(0, open).trim()

  // 指挥语可能叠两层("请帮我做一支")
  for (let round = 0; round < 3; round++) {
    const next = text.replace(DIRECTIVE_HEAD, '').replace(WANT_HEAD, '').trim()
    if (next === text) break
    text = next
  }
  text = text.replace(TRAILING_PUNCT, '').trim()
  text = text.replace(GENRE_TAIL, '').replace(TRAILING_PUNCT, '').trim()
  if (!text) return invalid('这句话只说了"做什么",没有片名')
  if (COMMAND_HEAD.test(text)) return invalid('片名不要用指令语或占位词')
  if (SPEC_ONLY.test(text)) return invalid('片名不要只写时长、画幅或分辨率')

  if (text.length > maxLength) {
    text = text
      .slice(0, maxLength)
      .replace(/[A-Za-z0-9]+$/, '')
      .replace(/[\s，,。.！!？?；;:：、-]+$/, '')
      .replace(/[（(]\s*$/, '')
      .trim()
  }
  if (!text) return invalid('片名太长,取不出一个短句')
  return { ok: true, title: text }
}
