// 错误页的脚本：只用 textContent 写入，避免日志里的内容被当成 HTML。
const q = new URLSearchParams(location.search);
document.getElementById('msg').textContent = q.get('msg') || '未知错误';
document.getElementById('log').textContent = q.get('log') || '（没有日志）';
document.getElementById('logFile').textContent = q.get('logFile') ? `完整日志：${q.get('logFile')}` : '';
const restart = document.getElementById('restart');
restart.addEventListener('click', async () => {
  restart.disabled = true;
  restart.textContent = '正在重启…';
  try {
    await window.codingbot.restartServer();
  } catch (e) {
    restart.disabled = false;
    restart.textContent = '重新启动服务';
    document.getElementById('msg').textContent = String(e && e.message ? e.message : e);
  }
});
document.getElementById('logs').addEventListener('click', () => window.codingbot.openLogs());
