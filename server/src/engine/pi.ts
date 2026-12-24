import { createAgentSession, DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
import { paths } from '../paths.js';

export type PiSession = Awaited<ReturnType<typeof createAgentSession>>['session'];

/** compaction 可由环境变量调小，仅用于测试：pi 默认保留最近 2 万 token 不压缩，对很小的上下文窗口等于没法压缩。 */
function compactionSettings() {
  const keep = Number(process.env.CODINGBOT_TEST_KEEP_RECENT_TOKENS);
  return Number.isFinite(keep) && keep > 0 ? { enabled: true, keepRecentTokens: keep, reserveTokens: Math.min(4000, keep) } : { enabled: true };
}

/** pi 自带重试的参数。放在这里是为了让测试能把它调小，避免真等。 */
export interface PiRetryOptions {
  maxRetries: number;
  baseDelayMs: number;
}

export const DEFAULT_PI_RETRY: PiRetryOptions = { maxRetries: 5, baseDelayMs: 2000 };

/** 单次等待上限 60 秒（pi 的字段名是 maxAgentDelayMs，已核对 settings-schema.d.ts） */
const PI_MAX_DELAY_MS = 60000;

export function makeSettingsManager(piRetry: PiRetryOptions = DEFAULT_PI_RETRY) {
  return SettingsManager.inMemory({
    compaction: compactionSettings(),
    retry: { enabled: true, maxRetries: piRetry.maxRetries, baseDelayMs: piRetry.baseDelayMs, maxAgentDelayMs: PI_MAX_DELAY_MS },
    defaultProjectTrust: 'never',
    cacheWarming: 'off',
  });
}

export type InlineExtensions = NonNullable<ConstructorParameters<typeof DefaultResourceLoader>[0]['extensionFactories']>;

/**
 * 不从磁盘加载任何扩展、技能、模板、主题，只追加我们自己的系统提示（cwd 下的 AGENTS.md 仍会加载）。
 * extensions 是代码里直接注入的扩展（例如权限审批），不受 noExtensions 影响（已核对 pi 1.6.1 源码）。
 */
export async function makeLoader(
  cwd: string,
  settingsManager: ReturnType<typeof makeSettingsManager>,
  appendPrompt: string,
  extensions: InlineExtensions = [],
) {
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: paths.piAgentDir(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPrompt: [appendPrompt],
    extensionFactories: extensions,
  });
  await loader.reload();
  return loader;
}

export function assistantText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c): c is { type: 'text'; text: string } => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('');
}

/** 最后一条 assistant 消息若以 error 结束，返回错误文字，否则 null。 */
export function lastAssistantError(session: PiSession): string | null {
  const msgs = session.messages as unknown as Array<{ role?: string; stopReason?: string; errorMessage?: string }>;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === 'assistant') return m.stopReason === 'error' ? (m.errorMessage ?? '模型调用失败') : null;
  }
  return null;
}

/**
 * 单调不减的「进展计数」：成功的工具结果数 + 正常结束的 assistant 消息数。
 * 恢复后又往前做了几步，这个数就会变大；用它判断是否要把等待时长重新从 3 秒算起。
 */
export function progressMark(session: PiSession): number {
  const msgs = session.messages as unknown as Array<{ role?: string; stopReason?: string }>;
  let n = 0;
  for (const m of msgs) {
    if (m.role === 'toolResult') n++;
    else if (m.role === 'assistant' && m.stopReason !== 'error' && m.stopReason !== 'aborted') n++;
  }
  return n;
}

const PREVIEW_CHARS = 300;

/** 把工具结果里的文字拼起来。结果不是 { content: [...] } 形状时返回空串。 */
export function toolResultText(result: unknown): string {
  const content = (result as { content?: unknown })?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c): c is { type: 'text'; text: string } => {
      const x = c as { type?: unknown; text?: unknown };
      return x?.type === 'text' && typeof x.text === 'string';
    })
    .map((c) => c.text)
    .join('\n')
    .trim();
}

/**
 * 工具结果摘要，给界面显示一行用。bash 的结果通常「结论在最后」（报错、退出码），
 * 所以取末尾；读文件、搜索结果取开头。没有文字（例如图片）就不带。
 */
/**
 * bash 工具的退出码：优先取 structuredContent；没带的话，从它写在输出末尾的「Command exited with code N」里取；
 * 正常结束（不是错误）就是 0。超时、被中止时没有退出码，返回 null。
 */
export function bashExitCode(result: unknown, isError: boolean): number | null {
  const code = (result as { structuredContent?: { exit_code?: unknown } } | null)?.structuredContent?.exit_code;
  if (typeof code === 'number') return code;
  const m = toolResultText(result).match(/Command exited with code (\d+)/);
  return m ? Number(m[1]) : isError ? null : 0;
}

export function toolPreview(toolName: string, result: unknown): string | undefined {
  const text = toolResultText(result);
  if (!text) return undefined;
  if (text.length <= PREVIEW_CHARS) return text;
  return toolName === 'bash' ? `…${text.slice(-PREVIEW_CHARS)}` : `${text.slice(0, PREVIEW_CHARS)}…`;
}
