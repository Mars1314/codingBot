/*
 * 页面加载前先按缓存的应用外观，避免首屏闪一下默认主题。
 * 必须在 React 之前以同源脚本引入（CSP 只允许 script-src 'self'，不能写内联脚本）。
 * 缓存为空时按默认偏好「跟随系统」走 prefers-color-scheme，不是一律深色——否则亮色系统首次打开会先深后亮。
 * 设置加载后由 React 的 applyAppearance 再按 settings.appearance 覆盖。
 */
(function () {
  try {
    var raw = null;
    try { raw = JSON.parse(localStorage.getItem('maban.appearance') || 'null'); } catch (e) { raw = null; }
    var theme = raw && (raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system') ? raw.theme : 'system';
    var sysDark = true;
    try { sysDark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)').matches : true; } catch (e) { sysDark = true; }
    var resolved = theme === 'system' ? (sysDark ? 'dark' : 'light') : theme;
    var html = document.documentElement;
    html.classList.toggle('light', resolved === 'light');
    html.classList.toggle('dark', resolved === 'dark');
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', resolved === 'light' ? '#f6f7f9' : '#0c1118');

    var uiSize = raw && typeof raw.fontUiSize === 'number' && isFinite(raw.fontUiSize) ? raw.fontUiSize : 14;
    var monoSize = raw && typeof raw.fontMonoSize === 'number' && isFinite(raw.fontMonoSize) ? raw.fontMonoSize : 12.5;
    html.style.setProperty('--ui-scale', String(Math.round((uiSize / 14) * 1000) / 1000));
    html.style.setProperty('--code-scale', String(Math.round((monoSize / 12.5) * 1000) / 1000));
    var uiFont = raw && typeof raw.fontUi === 'string' ? raw.fontUi.trim() : '';
    var monoFont = raw && typeof raw.fontMono === 'string' ? raw.fontMono.trim() : '';
    if (uiFont) html.style.setProperty('--font-sans', '"' + uiFont + '", ' + "system-ui, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif");
    if (monoFont) html.style.setProperty('--font-mono', '"' + monoFont + '", ' + "ui-monospace, Consolas, 'Cascadia Mono', 'Microsoft YaHei UI', monospace");
  } catch (e) {
    /* 任何异常都退回 index.html 的默认（深色） */
  }
})();
