/**
 * 判断一份交付物是不是界面 / 图形类。纯函数，不碰会话。
 *
 * 用在两处：
 * - 工单只在涉及界面 / 图形时才附上对应的质量底线（后端工单不用读「按钮、焦点环、轮子着地」这些）；
 * - 收工时只有这一轮改了界面 / 图形，才强制 review_delivery。
 */

/** 界面类文件：这些交付物的毛病（错位、遮挡、比例、被裁）跑测试发现不了 */
const VISUAL_EXT = /\.(html?|css|scss|sass|less|styl|svg|vue|svelte|jsx|tsx|astro|mdx)$/i;
/** 工单文字里提到界面 */
const UI_WORDS = /界面|页面|样式|布局|按钮|弹窗|弹层|输入框|侧边栏|导航|前端|响应式|窄屏|\bui\b|\bcss\b|\bhtml\b/i;
/** 图形 / 插画 / 动画：除了界面底线，还要按几何关系细看 */
const GRAPHICS_WORDS = /\bsvg\b|canvas|webgl|three\.?js|插画|图形|动画|动效|绘制|画(一|个|出|成)|logo|图标|角色|人物/i;

export function isVisualPath(p: string): boolean {
  return VISUAL_EXT.test(p.trim().replace(/[\\/]+$/, ''));
}

/** 这一轮改过界面类文件，或者用浏览器 / inspect_page 实测过页面 */
export function isVisualRound(paths: readonly string[], usedVisualTool: boolean): boolean {
  return usedVisualTool || paths.some(isVisualPath);
}

export interface WorkText {
  title: string;
  instructions: string;
  files: readonly string[];
}

export function isGraphicsWork(w: WorkText): boolean {
  return w.files.some((f) => /\.svg$/i.test(f.trim())) || GRAPHICS_WORDS.test(`${w.title}\n${w.instructions}`);
}

export function isUiWork(w: WorkText): boolean {
  return w.files.some(isVisualPath) || UI_WORDS.test(`${w.title}\n${w.instructions}`) || isGraphicsWork(w);
}
