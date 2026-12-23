import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectKey } from '../storage/projectStore.js';
import type { UiEvent } from '../types.js';

import { tr } from '../i18n.js';
/**
 * 多个任务同时处理同一个项目时的文件协调。
 *
 * 以前的做法是「没隔离的目录同时只许一个任务跑」，等于同一个项目只能开一个会话。
 * 现在每个任务各跑各的，冲突只在「同一个文件」这个粒度上处理：
 *
 * 1. 写锁（共用同一个目录的任务之间）：任务第一次 edit/write 某个文件就占住它，
 *    这一轮结束才放开；占着的任务超过 leaseIdleMs 没再碰这个文件，别人可以接手。
 *    别的任务要改同一个文件时先等（最多 waitMs），等不到就把这次修改拦下，告诉它
 *    「谁在改、先做别的」。两个任务互相等对方手里的文件时立刻拦下，不干等（防死锁）。
 * 2. 过期写入拦截：任务 A 读过 / 改过文件之后，任务 B 又改了它，A 再改之前必须先
 *    重新读。否则 A 会按旧内容整份覆盖（write），把 B 的改动冲掉。
 * 3. 跨 worktree 提示：在各自隔离目录里的任务改到同一个相对路径时不拦（物理上不冲突），
 *    但两边都会收到提示，模型和用户都知道合并时这里可能冲突。edit / write 之后当场提示；
 *    命令行改的文件（sed -i、重定向、脚本生成）当场认不出来，靠每张工单做完、每轮收工时
 *    用 git 扫一遍这个 worktree 的实际改动来补（reportChangedFiles）。
 *
 * 已知限制：写锁和过期写入只认 edit / write 工具，用 bash 改文件占不到锁、也拦不住
 * 过期覆盖，只能靠提示词约束模型别用 bash 绕开。记录只在内存里，重启后从零开始。
 */

export interface CoordParticipant {
  taskId: string;
  title: string;
  projectPath: string;
  workDir: string;
}

export type CoordKind = 'wait' | 'acquired' | 'blocked' | 'stale' | 'overlap' | 'busy-read' | 'takeover';

export type CoordEvent = Extract<UiEvent, { t: 'file_coord' }>;

export interface CoordOptions {
  /** 要改的文件被别人占着时最多等多久 */
  waitMs?: number;
  /** 占着文件的任务多久没再碰它，别人就可以接手 */
  leaseIdleMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type WriteDecision = { ok: true } | { ok: false; reason: string };

interface Lock {
  taskId: string;
  file: string;
  since: number;
  touchedAt: number;
}

const DEFAULTS = { waitMs: 60_000, leaseIdleMs: 5 * 60_000, pollMs: 500 };

const keyOf = (abs: string) => {
  const n = path.resolve(abs);
  return process.platform === 'win32' ? n.toLowerCase() : n;
};

function hashFile(abs: string): string | null {
  try {
    return createHash('sha1').update(readFileSync(abs)).digest('hex');
  } catch {
    return null; // 不存在（新建文件）或读不了
  }
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

/** 工具参数里的路径 → 绝对路径（和 pi 的规则一致：去掉开头的 @，展开 ~，相对路径按工作目录算） */
export function resolveToolPath(raw: string, cwd: string): string {
  let p = raw.trim().replace(/^@/, '');
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
  return path.resolve(cwd, p);
}

export class FileCoordinator {
  private readonly opt: Required<Omit<CoordOptions, 'now' | 'sleep'>>;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 绝对路径 → 谁占着 */
  private readonly locks = new Map<string, Lock>();
  /** 每个任务最后一次读 / 写某文件时的内容指纹 */
  private readonly seen = new Map<string, Map<string, string | null>>();
  /** 绝对路径 → 最后一个用 edit/write 改它的任务 */
  private readonly lastWriter = new Map<string, string>();
  /** 「项目 + 相对路径」→ 改过它的任务和它们各自的物理路径（跨 worktree 提示用） */
  private readonly touched = new Map<string, Map<string, string>>();
  /** 已经提示过的重叠，避免每改一次都刷一条 */
  private readonly overlapShown = new Set<string>();
  /** 正在等哪个文件（死锁检测） */
  private readonly waiting = new Map<string, string>();
  private readonly titles = new Map<string, string>();

  constructor(
    private readonly notify: (taskId: string, ev: CoordEvent) => void = () => undefined,
    options: CoordOptions = {},
  ) {
    this.opt = {
      waitMs: options.waitMs ?? DEFAULTS.waitMs,
      leaseIdleMs: options.leaseIdleMs ?? DEFAULTS.leaseIdleMs,
      pollMs: options.pollMs ?? DEFAULTS.pollMs,
    };
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** 给用户和模型看的路径：工作目录里的用相对路径，外面的用绝对路径 */
  private display(p: CoordParticipant, abs: string): string {
    const rel = path.relative(p.workDir, abs);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : abs;
  }

  private logicalKey(p: CoordParticipant, abs: string): string {
    const rel = path.relative(p.workDir, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return keyOf(abs);
    const r = process.platform === 'win32' ? rel.toLowerCase() : rel;
    return `${projectKey(p.projectPath)}\u0000${r.replace(/\\/g, '/')}`;
  }

  private title(taskId: string): string {
    return this.titles.get(taskId) ?? taskId;
  }

  private emit(taskId: string, kind: CoordKind, file: string, other: string, text: string): void {
    this.notify(taskId, { t: 'file_coord', kind, file, otherTaskId: other, otherTitle: this.title(other), text });
  }

  /** 锁还有效：持有者没释放，且最近碰过这个文件 */
  private liveLock(phys: string, except: string): Lock | null {
    const l = this.locks.get(phys);
    if (!l || l.taskId === except) return null;
    if (this.now() - l.touchedAt >= this.opt.leaseIdleMs) return null;
    return l;
  }

  /**
   * edit / write 执行前调用。返回 ok:false 时要把这次修改拦下，reason 原样交给模型。
   * 可能会等（别的任务正占着这个文件），signal 中止时立刻返回。
   */
  async beforeWrite(p: CoordParticipant, abs: string, signal?: AbortSignal): Promise<WriteDecision> {
    this.titles.set(p.taskId, p.title);
    const phys = keyOf(abs);
    const file = this.display(p, abs);

    let lock = this.liveLock(phys, p.taskId);
    if (lock) {
      const holder = lock.taskId;
      // 对方（或等待链上的某个节点）正在等我手里的文件：再等就是互相干等到超时
      const visited = new Set<string>([p.taskId]);
      let curHolder: string | undefined = holder;
      let cycle = false;
      while (curHolder && !visited.has(curHolder)) {
        visited.add(curHolder);
        const w = this.waiting.get(curHolder);
        if (!w) break;
        const nextLock = this.liveLock(w, curHolder);
        if (!nextLock) break;
        if (nextLock.taskId === p.taskId) {
          cycle = true;
          break;
        }
        curHolder = nextLock.taskId;
      }
      if (cycle) {
        const reason = `文件 ${file} 正被任务「${this.title(holder)}」修改，而它也在等你正在改的文件，双方互相等待。这次修改已拦下：先把你手上这一处改完、做别的部分，稍后再改 ${file}。`;
        this.emit(p.taskId, 'blocked', file, holder, tr('互相等待，已拦下对 {file} 的修改', { file }));
        return { ok: false, reason };
      }
      this.emit(p.taskId, 'wait', file, holder, tr('{file} 正被「{p}」修改，等它改完', { file, p: this.title(holder) }));
      this.waiting.set(p.taskId, phys);
      const deadline = this.now() + this.opt.waitMs;
      try {
        while (lock && this.now() < deadline && !signal?.aborted) {
          await this.sleep(Math.min(this.opt.pollMs, Math.max(1, deadline - this.now())), signal);
          lock = this.liveLock(phys, p.taskId);
        }
      } finally {
        this.waiting.delete(p.taskId);
      }
      if (signal?.aborted) return { ok: false, reason: '任务已中止' };
      if (lock) {
        const mins = Math.max(1, Math.round((this.now() - lock.since) / 60_000));
        const reason = `文件 ${file} 正被同一项目里的另一个任务「${this.title(lock.taskId)}」修改（已经改了约 ${mins} 分钟，还没结束）。为了不把对方的改动冲掉，这次修改已拦下。请先做不涉及这个文件的部分，过一会儿 read 最新内容再改；如果这一步非改它不可，就在汇报里说明，交给用户安排。不要用 bash 绕过去改这个文件。`;
        this.emit(p.taskId, 'blocked', file, lock.taskId, tr('等了 {Math} 秒，{file} 还被占着，已拦下这次修改', { Math: Math.round(this.opt.waitMs / 1000), file }));
        return { ok: false, reason };
      }
      this.emit(p.taskId, 'acquired', file, holder, tr('「{p}」已放开 {file}，接着改', { p: this.title(holder), file }));
    } else {
      const stale = this.locks.get(phys);
      if (stale && stale.taskId !== p.taskId) {
        this.emit(p.taskId, 'takeover', file, stale.taskId, tr('「{p}」很久没再碰 {file}，由本任务接手', { p: this.title(stale.taskId), file }));
      }
    }

    // 过期写入：别的任务在我上次看过之后改了它
    const writer = this.lastWriter.get(phys);
    if (writer && writer !== p.taskId) {
      const cur = hashFile(abs);
      const mine = this.seen.get(p.taskId);
      const knew = mine?.has(phys) ? mine.get(phys) : undefined;
      if (cur !== null && cur !== knew) {
        const reason =
          knew === undefined
            ? `文件 ${file} 刚被同一项目里的任务「${this.title(writer)}」改过，你还没读过它现在的内容。请先 read ${file} 看清最新内容，再在此基础上修改，不要整份覆盖掉对方的改动。`
            : `文件 ${file} 在你上次读取之后被同一项目里的任务「${this.title(writer)}」改过，你手上的内容已经过期。请先重新 read ${file}，在最新内容上修改，不要按旧内容整份覆盖。`;
        this.emit(p.taskId, 'stale', file, writer, tr('{file} 已被「{p}」改过，要求先重读再改', { file, p: this.title(writer) }));
        return { ok: false, reason };
      }
    }

    const at = this.now();
    const held = this.locks.get(phys);
    this.locks.set(phys, { taskId: p.taskId, file, since: held?.taskId === p.taskId ? held.since : at, touchedAt: at });
    return { ok: true };
  }

  /**
   * read / edit / write 成功之后调用：记下这个任务看到的内容。
   * 返回一段要追加给模型的提示（没有就返回 null）。
   */
  afterAccess(p: CoordParticipant, abs: string, kind: 'read' | 'write'): string | null {
    this.titles.set(p.taskId, p.title);
    const phys = keyOf(abs);
    const file = this.display(p, abs);
    let mine = this.seen.get(p.taskId);
    if (!mine) this.seen.set(p.taskId, (mine = new Map()));
    mine.set(phys, hashFile(abs));

    if (kind === 'read') {
      const l = this.liveLock(phys, p.taskId);
      if (!l) return null;
      this.emit(p.taskId, 'busy-read', file, l.taskId, tr('{file} 正被「{p}」修改，读到的内容可能马上变', { file, p: this.title(l.taskId) }));
      return `【协调提示】${file} 正被同一项目里的另一个任务「${this.title(l.taskId)}」修改，内容可能很快会变。尽量先做别的文件；必须改它时，等对方改完再 read 一次。`;
    }

    this.lastWriter.set(phys, p.taskId);
    const l = this.locks.get(phys);
    if (l?.taskId === p.taskId) l.touchedAt = this.now();

    // 跨 worktree：同一项目、同一相对路径，各自的物理文件不同
    const fresh = this.noteTouched(p, abs, 'tool');
    if (fresh.length === 0) return null;
    const names = fresh.map((o) => `「${this.title(o)}」`).join('、');
    return `【协调提示】同一项目里的任务${names}也在改 ${file}（在它自己的隔离目录里）。两边最后都要合并回去，请只改这次需求必需的部分，别顺手重排或格式化整个文件，减少合并冲突。`;
  }

  /**
   * 记下「这个任务碰过这个相对路径」，顺便看看同一项目里还有谁碰过。
   * 只更新 touched / overlapShown：git 扫描出来的改动不算「写」，不能影响写锁（locks）、
   * 过期写入（seen / lastWriter）——那些是给同目录真刀真枪的 edit/write 用的，
   * 拿一份事后扫描的文件清单去占锁或改过期判断，会把别人正常的工作拦下来。
   *
   * 返回本次新发现的重叠任务 id 列表（已经提示过的不再返回、也不再 emit）。
   */
  private noteTouched(p: CoordParticipant, abs: string, source: 'tool' | 'git'): string[] {
    const phys = keyOf(abs);
    const file = this.display(p, abs);
    const logical = this.logicalKey(p, abs);
    let who = this.touched.get(logical);
    if (!who) this.touched.set(logical, (who = new Map()));
    who.set(p.taskId, phys);
    const others = [...who.entries()].filter(([id, ph]) => id !== p.taskId && ph !== phys).map(([id]) => id);
    const fresh = others.filter((o) => !this.overlapShown.has(`${[p.taskId, o].sort().join('|')}\u0000${logical}`));
    if (fresh.length === 0) return [];
    const text = (name: string) =>
      source === 'git'
        ? tr('任务「{name}」也改了 {file}（按两边 worktree 的实际改动比对发现，可能是用命令行改的），合并时这里可能冲突', { name, file })
        : tr('任务「{name}」在它自己的隔离目录里也改了 {file}，合并时这里可能冲突', { name, file });
    for (const o of fresh) {
      this.overlapShown.add(`${[p.taskId, o].sort().join('|')}\u0000${logical}`);
      this.emit(p.taskId, 'overlap', file, o, text(this.title(o)));
      this.emit(o, 'overlap', file, p.taskId, text(p.title));
    }
    return fresh;
  }

  /**
   * 用 git 查出来的实际改动文件上报（每张工单做完、每轮收工时调），补上 bash 改文件漏掉的提示。
   * 返回新发现的重叠条数。路径按 worktree 的物理路径传进来即可，这里按 workDir 算相对路径，
   * 和 edit/write 走的是同一套键（logicalKey）。
   */
  reportChangedFiles(p: CoordParticipant, absPaths: string[]): number {
    this.titles.set(p.taskId, p.title);
    let n = 0;
    for (const abs of absPaths) n += this.noteTouched(p, abs, 'git').length;
    return n;
  }

  /** 这一轮结束：放开它占着的所有文件 */
  release(taskId: string): void {
    for (const [k, l] of this.locks) if (l.taskId === taskId) this.locks.delete(k);
    this.waiting.delete(taskId);
  }

  /** 工单结束后释放锁和读取缓存。保留最后写入者，后继工单仍须先读最新内容。
   * 删除整个任务时 TaskManager 会逐张调用 forget 清理剩余记录。
   */
  finishWorker(workerId: string): void {
    this.release(workerId);
    this.seen.delete(workerId);
  }

  /** 删除任务时清理它和工单的全部记录。 */
  forget(taskId: string): void {
    this.release(taskId);
    this.seen.delete(taskId);
    for (const [k, w] of this.lastWriter) if (w === taskId) this.lastWriter.delete(k);
    for (const [k, who] of this.touched) {
      who.delete(taskId);
      if (who.size === 0) this.touched.delete(k);
    }
    for (const k of this.overlapShown) {
      const pair = k.split('\u0000')[0];
      if (pair === taskId || pair.startsWith(`${taskId}|`) || pair.endsWith(`|${taskId}`)) {
        this.overlapShown.delete(k);
      }
    }
    this.titles.delete(taskId);
  }

  /** 当前谁占着哪些文件（排查用） */
  snapshot(): Array<{ taskId: string; file: string; since: number; touchedAt: number }> {
    return [...this.locks.values()].map((l) => ({ ...l }));
  }
}
