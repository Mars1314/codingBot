import { beforeEach } from 'vitest';
import { setLang } from '../src/i18n.js';

// 这些测试按中文文案写的：每条用例开始前切到中文；起完整服务的测试靠 CODINGBOT_TEST_LANG 固定（产品默认是英文，英文另有专门的用例）
process.env.CODINGBOT_TEST_LANG = 'zh';
beforeEach(() => setLang('zh'));
