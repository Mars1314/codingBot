// 隐藏窗口里的 pdf.js：把 PDF 的某几页画成 PNG、取出每页的文字。主进程经 executeJavaScript 调 window.mabanPdf（见 src/office.ts）。
// pdf.js 的文件由 desktop/copy-vendor.mjs 在构建时拷到 dist/pdfjs。
import * as pdfjs from '../dist/pdfjs/pdf.min.mjs';

const base = new URL('../dist/pdfjs/', import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.mjs`;

function open(b64) {
  const bin = atob(b64);
  const data = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
  return pdfjs.getDocument({
    data,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    isEvalSupported: false,
  });
}

/** 裁掉四周的白边（表格导出的 PDF 只占一页纸的左上角），留一点边距 */
function trimmed(canvas) {
  const ctx = canvas.getContext('2d');
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const i = (y * width + x) * 4;
      if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return canvas;
  const pad = 24;
  const x0 = Math.max(0, minX - pad);
  const y0 = Math.max(0, minY - pad);
  const w = Math.min(width, maxX + pad) - x0;
  const h = Math.min(height, maxY + pad) - y0;
  if (w >= width * 0.9 && h >= height * 0.9) return canvas;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  out.getContext('2d').drawImage(canvas, x0, y0, w, h, 0, 0, w, h);
  return out;
}

window.mabanPdf = {
  async render(b64, pages, maxWidth, trim) {
    const task = open(b64);
    const doc = await task.promise;
    try {
      const out = [];
      for (const n of pages) {
        if (n < 1 || n > doc.numPages) continue;
        const page = await doc.getPage(n);
        const unit = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(4, maxWidth / unit.width) });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
        const shown = trim ? trimmed(canvas) : canvas;
        out.push({ n, width: shown.width, height: shown.height, png: shown.toDataURL('image/png').split(',')[1] });
        page.cleanup();
      }
      return { total: doc.numPages, pages: out };
    } finally {
      await task.destroy();
    }
  },

  async text(b64, pages) {
    const task = open(b64);
    const doc = await task.promise;
    try {
      const out = [];
      for (const n of pages) {
        if (n < 1 || n > doc.numPages) continue;
        const page = await doc.getPage(n);
        const content = await page.getTextContent();
        const lines = [];
        let line = '';
        let lastY = null;
        for (const item of content.items) {
          if (typeof item.str !== 'string') continue;
          const y = item.transform[5];
          if (lastY !== null && Math.abs(y - lastY) > 2 && line) {
            lines.push(line);
            line = '';
          }
          line += item.str;
          lastY = y;
          if (item.hasEOL) {
            lines.push(line);
            line = '';
            lastY = null;
          }
        }
        if (line) lines.push(line);
        out.push({ n, text: lines.map((l) => l.trimEnd()).filter((l, i, a) => l || (i > 0 && a[i - 1])).join('\n') });
        page.cleanup();
      }
      return { total: doc.numPages, pages: out };
    } finally {
      await task.destroy();
    }
  },
};
window.mabanPdfReady = true;
