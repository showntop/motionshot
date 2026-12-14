// @motionshot/protocol — 用户做过的创作决定。提案是瞬时的,决定要留下来:
// 主区、进度与审批都读这份记录,不再从 treatment.md 或一次性暂停里猜。

/** 候选方案里的一个镜头:顺序就是成片顺序 */
export interface PlanShot {
  /** 镜头 id:与 shots/<id>.html、data-shot 对齐;提案时没给就按顺序补 01、02… */
  id?: string
  title: string
  /** 这一镜要表达什么 */
  say?: string
  /** 预计秒数 */
  seconds?: number
}

/** 一个候选方案(分镜版本):给用户挑的时候,界面上就是一份能看的分镜表 */
export interface PlanOption {
  id: string
  title: string
  /** 一句话说清这个方案怎么讲 */
  summary: string
  recommended?: boolean
  shots: PlanShot[]
  /** 字幕,每条一行;这一版不打算上字幕就留空 */
  subtitles?: string[]
  /** 旁白,每段一句 */
  voice?: string[]
  /** 配乐与音效怎么走 */
  music?: string
  /** 示意画面(相对片子根的路径,或渲染出来的静帧);没有就由界面按镜头数画线框 */
  stills?: string[]
}

/** 一个候选风格:色板、字体与运动,给用户挑的时候界面画成风格板 */
export interface StyleOption {
  id: string
  /** 风格名,短 */
  name: string
  /** 一句话说清这个风格 */
  summary?: string
  recommended?: boolean
  /** [底色, 主色, 强调色…] */
  palette: string[]
  type: { display: string; body: string; mono?: string }
  /** 镜头运动与节奏 */
  motion: string
  /** 参考图(相对片子根的路径) */
  references?: string[]
  /** 这一版取自哪份参考(如 guide:lemo-style-ascii-crt);自拟的风格没有,界面上就画一张示意 */
  from?: string
}

/** 用户在提案里做过的决定:风格与结构可以分别选,保留最后一次选择 */
export interface CheckpointDecision {
  at: string
  style?: StyleOption
  structure?: PlanOption
}
