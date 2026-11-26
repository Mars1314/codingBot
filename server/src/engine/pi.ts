import { createAgentSession, DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
import { paths } from '../paths.js';

export type PiSession = Awaited<ReturnType<typeof createAgentSession>>['session'];

export function makeSettingsManager() {
  return SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 2 },
    defaultProjectTrust: 'never',
    cacheWarming: 'off',
  });
}

/** 不加载任何扩展、技能、模板、主题，只追加我们自己的系统提示（cwd 下的 AGENTS.md 仍会加载）。 */
export async function makeLoader(cwd: string, settingsManager: ReturnType<typeof makeSettingsManager>, appendPrompt: string) {
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: paths.piAgentDir(),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPrompt: [appendPrompt],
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
