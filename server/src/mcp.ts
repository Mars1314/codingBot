import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MAX_BATCH_ORDERS } from './engine/workGraph.js';
import { paths } from './paths.js';

/** MCP 握手时上报的版本：向上找 package.json，避免写死后与安装包版本不一致 */
function mcpVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i += 1) {
    const file = path.join(dir, 'package.json');
    if (existsSync(file)) {
      try {
        const version = (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version;
        if (typeof version === 'string' && version) return version;
      } catch {
        // 读不动就继续往上找
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'unknown';
}

interface JsonRpcReq {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const ORDER_SCHEMA = {
  type: 'object',
  required: ['title', 'instructions', 'files', 'acceptance', 'plan', 'evidence'],
  properties: {
    title: { type: 'string', description: '工单标题' },
    instructions: { type: 'string', description: '具体修改步骤（改哪个文件、改哪里、为什么）' },
    files: { type: 'array', items: { type: 'string' }, description: '允许修改的文件或目录相对路径' },
    acceptance: { type: 'string', description: '可执行或可观察的验收标准，如 npm test 通过' },
    plan: {
      type: 'array',
      items: { type: 'string' },
      description: '至少 2 步施工方案，每步至少 10 字，具体到文件和改动',
    },
    evidence: { type: 'string', description: '你已读取的代码现状（文件路径+行号+关键片段+用户原话要点）' },
    quality: { type: 'string', description: '质量要求（涉及界面时必填）' },
    step: { type: 'integer', minimum: 1, description: '所属任务清单的第几步（从 1 开始）' },
  },
};

export const MCP_TOOLS: ToolDef[] = [
  {
    name: 'maban_list_tasks',
    description: '列出码班里的所有任务（含 id、标题、状态、工作目录、是否隔离、花费），用于查看当前进度或复用已有任务。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'maban_list_models',
    description: '列出码班里已配置好 API Key 的可用模型，便于在创建任务时指定工人模型。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'maban_create_task',
    description:
      '在码班中创建一个「外部班头（Antigravity 指挥）」任务。码班界面会实时显示该任务并建好隔离 worktree（或同目录协调），由你直接通过 maban_dispatch_worker / maban_dispatch_batch 指挥码班工人干活。',
    inputSchema: {
      type: 'object',
      required: ['projectPath', 'prompt'],
      properties: {
        projectPath: { type: 'string', description: '项目根目录的绝对路径' },
        prompt: { type: 'string', description: '用户的需求描述（会显示在码班时间线顶部）' },
        workspace: {
          type: 'string',
          enum: ['isolated', 'inplace'],
          description: '可选：isolated（独立 git worktree，默认）或 inplace（直接在原目录改）。若项目有未提交改动且未指定，会返回未提交文件列表让你先选。',
        },
        permissionMode: {
          type: 'string',
          enum: ['ask', 'auto-edit', 'full'],
          description: '可选：工人权限模式（ask 每次询问 / auto-edit 自动改文件跑命令询问 / full 完全访问）',
        },
        worker: {
          type: 'object',
          description: '可选：指定工人模型 { provider, modelId, thinkingLevel? }，不传则使用码班默认工人',
          properties: {
            provider: { type: 'string' },
            modelId: { type: 'string' },
            thinkingLevel: { type: 'string' },
          },
          required: ['provider', 'modelId'],
        },
      },
    },
  },
  {
    name: 'maban_update_plan',
    description: '更新码班界面里的任务进度清单（实时同步到码班桌面版右侧信息栏）。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'items'],
      properties: {
        taskId: { type: 'string', description: '任务 id（t_ 开头）' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            required: ['text', 'status'],
            properties: {
              text: { type: 'string', description: '步骤说明（不超过 120 字）' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
            },
          },
        },
      },
    },
  },
  {
    name: 'maban_dispatch_worker',
    description:
      '派发 1 张工单给码班的工人模型执行。码班桌面版界面会实时直播工人思考、修改文件和跑命令的进度，并返回工人汇报、真实 git diff 与命令退出码。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'order'],
      properties: {
        taskId: { type: 'string', description: '任务 id' },
        order: ORDER_SCHEMA,
      },
    },
  },
  {
    name: 'maban_dispatch_batch',
    description:
      `一次派发 2~${MAX_BATCH_ORDERS} 张工单。独立工单并行，dependsOn 指定的前置成功后立即接力。最后返回汇报和合并 diff。`,
    inputSchema: {
      type: 'object',
      required: ['taskId', 'title', 'orders'],
      properties: {
        taskId: { type: 'string', description: '任务 id' },
        title: { type: 'string', description: '这一批的总体目标' },
        step: { type: 'integer', minimum: 1, description: '所属任务清单的步骤序号' },
        orders: {
          type: 'array', minItems: 2, maxItems: MAX_BATCH_ORDERS,
          items: {
            ...ORDER_SCHEMA,
            properties: {
              ...ORDER_SCHEMA.properties,
              dependsOn: { type: 'array', items: { type: 'integer', minimum: 1 }, description: '依赖的前置工单编号，从 1 开始，只能引用较早的工单。' },
            },
          },
        },
      },
    },
  },
  {
    name: 'maban_run_check',
    description: '在码班任务的工作目录运行项目配置的检查命令（如 npm test），并在码班界面显示检查卡片。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'string' } },
    },
  },
  {
    name: 'maban_get_changes',
    description: '获取码班任务工作区的真实 git 改动文件清单和 diff，用于按事实验收。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'string' } },
    },
  },
  {
    name: 'maban_merge_task',
    description: '把隔离 worktree 任务的改动合并回原项目当前分支（原目录有未提交改动时拒绝，冲突会自动回滚）。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: { taskId: { type: 'string' } },
    },
  },
  {
    name: 'maban_finish_task',
    description: '收尾码班任务：合上清单、比对 git 冲突、写入 .maban/NOTES.md 项目笔记并置为 idle。',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        summary: { type: 'string', description: '可选：显示在码班时间线末尾的收工总结' },
      },
    },
  },
];

async function probeHealth(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function discoverMabanBaseUrl(): Promise<string> {
  const envUrl = process.env.MABAN_URL?.trim();
  if (envUrl) {
    const clean = envUrl.replace(/\/+$/, '');
    if (await probeHealth(clean)) return clean;
    throw new Error(`指定的 MABAN_URL (${clean}) 无法连接，请确认码班后端已启动。`);
  }

  const sf = paths.serverFile();
  if (existsSync(sf)) {
    try {
      const info = JSON.parse(readFileSync(sf, 'utf8')) as { baseUrl?: string };
      if (info.baseUrl && (await probeHealth(info.baseUrl))) return info.baseUrl;
    } catch {
      /* 继续尝试默认端口 */
    }
  }

  const fallback = 'http://127.0.0.1:3737';
  if (await probeHealth(fallback)) return fallback;

  throw new Error('连接不上码班服务：请先打开码班桌面版（或在项目目录运行 npm run dev），然后再试。');
}

async function callApi<T = unknown>(method: string, pathAndQuery: string, body?: unknown): Promise<T> {
  const baseUrl = await discoverMabanBaseUrl();
  const res = await fetch(`${baseUrl}${pathAndQuery}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON */
  }
  if (!res.ok) {
    const obj = (data ?? {}) as { error?: string; code?: string; files?: string[] };
    if (obj.code === 'uncommitted' && Array.isArray(obj.files)) {
      throw new Error(
        `${obj.error ?? '项目有未提交的改动'}：\n${obj.files.join('\n')}\n\n请重新调用 maban_create_task 并明确传入 workspace="isolated"（基于最新提交隔离开工）或 workspace="inplace"（直接在原目录里改）。`,
      );
    }
    throw new Error(obj.error ?? `码班接口返回 HTTP ${res.status}`);
  }
  return data as T;
}

export async function invokeMabanTool(name: string, args: Record<string, unknown>): Promise<string> {
  switch (name) {
    case 'maban_list_tasks': {
      const tasks = await callApi<unknown[]>('GET', '/api/tasks');
      return JSON.stringify(tasks, null, 2);
    }
    case 'maban_list_models': {
      const models = await callApi<unknown[]>('GET', '/api/models');
      return JSON.stringify(models, null, 2);
    }
    case 'maban_create_task': {
      const task = await callApi<Record<string, unknown>>('POST', '/api/tasks', {
        projectPath: args.projectPath,
        prompt: args.prompt,
        external: true,
        ...(args.workspace ? { workspace: args.workspace } : {}),
        ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
        ...(args.worker ? { worker: args.worker } : {}),
      });
      return JSON.stringify(task, null, 2);
    }
    case 'maban_update_plan': {
      const id = encodeURIComponent(String(args.taskId ?? ''));
      const res = await callApi('POST', `/api/tasks/${id}/external/plan`, { items: args.items });
      return JSON.stringify(res, null, 2);
    }
    case 'maban_dispatch_worker': {
      const id = encodeURIComponent(String(args.taskId ?? ''));
      const res = await callApi<{ ok: boolean; text: string }>('POST', `/api/tasks/${id}/external/dispatch`, {
        orders: [args.order],
      });
      if (!res.ok) throw new Error(res.text || '工单已中止');
      return res.text;
    }
    case 'maban_dispatch_batch': {
      const id = encodeURIComponent(String(args.taskId ?? ''));
      const res = await callApi<{ ok: boolean; text: string }>('POST', `/api/tasks/${id}/external/dispatch`, {
        title: args.title,
        ...(args.step !== undefined ? { step: args.step } : {}),
        orders: args.orders,
      });
      if (!res.ok) throw new Error(res.text || '并行派工已中止');
      return res.text;
    }
    case 'maban_run_check': {
      const id = encodeURIComponent(String(args.taskId ?? ''));
      const res = await callApi<{ text: string; isError: boolean }>('POST', `/api/tasks/${id}/external/check`, {});
      if (res.isError) throw new Error(res.text || '验收未完成');
      return res.text;
    }
    case 'maban_get_changes': {
      const id = encodeURIComponent(String(args.taskId ?? ''));
      const res = await callApi('GET', `/api/tasks/${id}/changes`);
      return JSON.stringify(res, null, 2);
    }
    case 'maban_merge_task': {
      const id = encodeURIComponent(String(args.taskId ?? ''));
      const res = await callApi('POST', `/api/tasks/${id}/merge`, {});
      return JSON.stringify(res, null, 2);
    }
    case 'maban_finish_task': {
      const id = encodeURIComponent(String(args.taskId ?? ''));
      const res = await callApi('POST', `/api/tasks/${id}/external/finish`, {
        ...(args.summary !== undefined ? { summary: args.summary } : {}),
      });
      return JSON.stringify(res, null, 2);
    }
    default:
      throw new Error(`未知工具：${name}`);
  }
}

function writeMsg(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

export function startMcpStdio(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcReq;
    try {
      req = JSON.parse(trimmed) as JsonRpcReq;
    } catch {
      return;
    }
    const { id, method, params } = req;
    if (id === undefined || id === null) return; // 通知类消息不回包

    const reply = (result: unknown) => writeMsg({ jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string) => writeMsg({ jsonrpc: '2.0', id, error: { code, message } });

    if (method === 'initialize') {
      const pv = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
      reply({
        protocolVersion: pv,
        capabilities: { tools: {} },
        serverInfo: { name: 'maban', version: mcpVersion() },
      });
      return;
    }
    if (method === 'ping') {
      reply({});
      return;
    }
    if (method === 'tools/list') {
      reply({ tools: MCP_TOOLS });
      return;
    }
    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : '';
      const toolArgs = (params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
      void invokeMabanTool(toolName, toolArgs)
        .then((text) => reply({ content: [{ type: 'text', text }], isError: false }))
        .catch((e) => reply({ content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }));
      return;
    }
    fail(-32601, `Method not found: ${String(method)}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startMcpStdio();
}
