import { beforeEach } from 'vitest';
import { setLang } from '../src/i18n.js';

// 这些测试按中文文案写的：每条用例开始前切到中文（产品默认是英文，英文另有专门的用例）
beforeEach(() => setLang('zh'));
