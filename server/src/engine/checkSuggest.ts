/**
 * 根据项目里的文件猜一个检查命令，**只用来给用户提建议，绝不自动执行**：
 * run_check 跑的命令不经审批，所以必须由用户自己确认（一个恶意仓库可以把 test 脚本写成任何东西）。
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

const exists = (p: string) =>
  fs
    .stat(p)
    .then(() => true)
    .catch(() => false);

/** npm init 生成的占位 test 脚本：跑了必定失败，不能当检查命令 */
const NPM_PLACEHOLDER = /no test specified/i;

export async function suggestCheckCommand(dir: string): Promise<string | null> {
  const pkgFile = path.join(dir, 'package.json');
  if (await exists(pkgFile)) {
    try {
      const pkg = JSON.parse(await fs.readFile(pkgFile, 'utf8')) as { scripts?: Record<string, unknown> };
      const scripts = pkg.scripts ?? {};
      const runner = (await exists(path.join(dir, 'pnpm-lock.yaml'))) ? 'pnpm' : (await exists(path.join(dir, 'yarn.lock'))) ? 'yarn' : 'npm';
      const has = (k: string) => typeof scripts[k] === 'string' && !NPM_PLACEHOLDER.test(String(scripts[k]));
      if (has('test')) return `${runner} test`;
      if (has('typecheck')) return `${runner} run typecheck`;
      if (has('build')) return `${runner} run build`;
    } catch {
      /* package.json 坏了就不猜 */
    }
  }
  if (await exists(path.join(dir, 'Cargo.toml'))) return 'cargo test';
  if (await exists(path.join(dir, 'go.mod'))) return 'go test ./...';
  for (const f of ['pytest.ini', 'pyproject.toml', 'setup.cfg', 'tox.ini']) {
    if (await exists(path.join(dir, f))) return 'pytest';
  }
  if (await exists(path.join(dir, 'tests')) && ((await exists(path.join(dir, 'requirements.txt'))) || (await exists(path.join(dir, 'setup.py'))))) {
    return 'pytest';
  }
  return null;
}
