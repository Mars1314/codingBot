/**
 * 从剪贴板里取出文件。
 *
 * 为什么不能只看 clipboardData.files：Windows 截图工具、QQ/微信截图、浏览器右键「复制图片」
 * 这些来源经常把图片放在 clipboardData.items（kind === 'file'）里，files 是空的。
 * 只读 files 的后果是：粘贴既不进附件，也没有文本可插 —— 输入框里什么都不发生（用户反馈过）。
 *
 * 所以这里把两处都取，并按 名字+大小+类型 去重（同一次粘贴两处都会给同一张图）。
 */
export function filesFromClipboard(cd: Pick<DataTransfer, 'files' | 'items'> | null | undefined): File[] {
  if (!cd) return [];
  const out: File[] = [];
  const seen = new Set<string>();
  const push = (f: File | null | undefined) => {
    if (!f) return;
    const key = `${f.name}|${f.size}|${f.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(f);
  };
  for (const f of Array.from(cd.files ?? [])) push(f);
  for (const it of Array.from(cd.items ?? [])) {
    if (it.kind === 'file') push(it.getAsFile());
  }
  return out;
}

/**
 * 剪贴板里只有「一个图片地址」、但没有真实图片数据（例如从网页复制的富文本片段）。
 * 这种没法当附件，得明说，别让用户面对一个没反应的输入框。
 */
export function hasUnreachableImage(cd: Pick<DataTransfer, 'types' | 'getData'> | null | undefined): boolean {
  if (!cd) return false;
  const types = Array.from(cd.types ?? []);
  if (!types.includes('text/html')) return false;
  try {
    const html = cd.getData('text/html') ?? '';
    return /<img[\s>]/i.test(html);
  } catch {
    return false;
  }
}
