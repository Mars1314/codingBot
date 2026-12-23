/**
 * 把上游那些又长又生的报错翻成人话：一句结论 + 已自动尝试过什么 + 用户能做什么。
 * 纯函数，方便单测；不碰网络、不碰会话。
 *
 * 原则（用户明确要求）：**不要甩一句「报错了，执行不下去」**。
 * 就算问题出在中转站/Key 上，也要说清具体原因，并给出下一步动作。
 */
import { isUsageCapReached } from './resilience.js';

export interface Diagnosis {
  /** 一句话结论，直接当标题用 */
  title: string;
  /** 关键原始信息（压成一行，保留可判断的细节） */
  detail: string;
  /** 系统已经自动做的补救（比如换了模型重试） */
  actions: string[];
  /** 需要用户动手的事；模型自己能搞定时为「无需操作」 */
  advice: string[];
}

/** 从一段报错里挑出最有信息量的那一行：优先取 message 字段，其次第一行非空 */
export function shortReason(raw: string, max = 240): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  // {"error":{"message":"..."}} / {"message":"..."}
  const m = text.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  let pick = m?.[1] ?? '';
  if (!pick) {
    // 取第一行有内容的
    pick = text.split(/\r?\n/).find((l) => l.trim()) ?? text;
  }
  pick = pick.replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\s+/g, ' ').trim();
  return pick.length > max ? `${pick.slice(0, max)}…` : pick;
}

const has = (s: string, re: RegExp) => re.test(s);

export function diagnoseError(
  raw: string,
  opts: { triedFailover?: boolean; backupName?: string } = {},
): Diagnosis {
  const s = String(raw ?? '');
  const detail = shortReason(s, 300);
  const tried = opts.triedFailover === true;
  const backup = opts.backupName ? `「${opts.backupName}」` : '备用模型';

  const actions: string[] = [];
  if (tried) actions.push(`已经自动切到${backup}重跑过一次，仍然失败`);

  const build = (title: string, advice: string[]): Diagnosis => ({ title, detail, actions, advice });

  if (has(s, /invalid[\s_-]*api[\s_-]*key|unauthor|\b401\b/i)) {
    return build('模型服务不认这把 API Key（401）', [
      tried ? '两个模型都连不上，基本可以确定是 Key 或中转站的问题，不是模型本身' : '换模型可能还能跑，先点「继续」让它自动换',
      '去设置里核对这个供应商的 Key 是否复制完整、有没有被禁用',
      '如果用的是中转站，确认它当前允许调用该模型',
    ]);
  }
  if (has(s, /\b403\b|forbidden|permission/i)) {
    return build('这个 Key 没有调用该模型的权限（403）', [
      '设置里换一个有权限的模型，或在中转站给这个 Key 开权限',
      '权限问题换模型通常能绕过去，点「继续」会自动试备用模型',
    ]);
  }
  if (has(s, /requires adaptive thinking|between_tools|thinking\.type/i)) {
    return build('模型对「思考」参数挑格式（400）', [
      '这是模型接口格式问题，不是你的操作问题',
      '已在本地把思考参数改成该模型认的 adaptive 格式；若仍报错，说明这家中转站还改了协议，需要换供应商或换模型',
    ]);
  }
  if (has(s, /invalid_request_error|bad request|\b400\b/i)) {
    return build('请求被模型服务拒绝（400）', [
      '把这条错误原文发给我，我按它的具体字段改请求',
      '临时可以在设置里换一个模型继续做，不影响已经改好的文件',
    ]);
  }
  if (has(s, /context[_\s-]*(length|window)|too (long|many tokens)|maximum context|prompt is too long/i)) {
    return build('上下文太长，模型装不下', [
      '点「继续」会自动压缩上下文后接着做',
      '如果反复出现，把这个任务拆成两个小任务',
    ]);
  }
  if (isUsageCapReached(s) || has(s, /insufficient|quota|余额|额度|exceeded your current quota/i)) {
    return build('模型额度用完了', [
      '去供应商后台充值或换一个还有额度的供应商',
      '换模型可以继续：点「继续」会自动切到备用模型',
    ]);
  }
  if (has(s, /\b429\b|rate limit|too many requests/i)) {
    return build('请求太频繁被限流（429）', [
      '这是临时性的，点「继续」会自动等一会儿再试',
      '长期如此说明这个 Key 的并发上限太低，建议换供应商',
    ]);
  }
  if (has(s, /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|network|timeout/i)) {
    return build('连不上模型服务（网络/中转站不通）', [
      '检查这台机器的网络，以及中转站地址是否写对（baseUrl 末尾不要多写 /v1 之类）',
      '如果开着代理软件：到 设置 → 网络 选「跟随系统」或填代理地址，点「测试连接」确认能通',
      '点「继续」会自动退避重试',
    ]);
  }
  if (has(s, /\b(500|502|503|504)\b|overloaded|internal server error/i)) {
    return build('模型服务自己出错了（5xx）', [
      '这是上游临时故障，点「继续」会自动重试',
      '持续失败就换供应商或换模型',
    ]);
  }
  if (has(s, /model[_\s-]*not[_\s-]*found|\b404\b/i)) {
    return build('模型名对不上（404）', [
      '设置里核对模型 ID 是否和供应商文档完全一致（大小写、日期后缀都算）',
      '换模型：点「继续」会自动用备用模型顶上',
    ]);
  }
  return build('这次没跑通', [
    '点「继续」，系统会换模型/压缩上下文再试一次',
    detail ? '把上面这行原始报错发我，我按它改' : '把界面上看到的报错发我',
  ]);
}
