// 英文译文：键是界面上的中文原文（和代码里 tr('…') 的参数一字不差），值是英文。
// {name} 是参数，译文里要原样保留；要按单复数变的写成函数。按界面区域分文件放在 en/ 下。
// test/i18nCatalog.test.ts 检查：代码里每条消息都有译文、参数对得上、同一个键不在两个文件里各写一遍。
import type { Entry } from './index';
import { compose, runPhase } from './en/compose';
import { misc } from './en/misc';
import { audit, browser, sidebar, workerCard } from './en/panels';
import { settings } from './en/settings';
import { task } from './en/task';
import { update } from './en/update';

/** 分区的表，测试按它检查重复的键 */
export const EN_PARTS: Record<string, Record<string, Entry>> = { settings, task, compose, runPhase, sidebar, audit, browser, workerCard, update, misc };

export const EN: Record<string, Entry> = Object.assign({}, ...Object.values(EN_PARTS));
