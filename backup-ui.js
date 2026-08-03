/* ============================================================
 * FitPulse 本地持久化配套 UI（备份 / 导入 / 清空 / 首页提示条）
 * ------------------------------------------------------------
 * 依赖：js/persistence.js + 页面内 Store/showModal/showToast/renderPage
 * 职责：纯 UI 层，不包含存储逻辑；所有读写都走 Persistence API。
 * ============================================================ */
(function () {
  'use strict';

  /* 首页本地存储提示条（renderHome 模板中调用，返回 HTML 字符串） */
  function storageNoticeHtml() {
    const backend = window.Persistence.getBackend();
    const warn = backend.indexOf('降级') > -1;          // IndexedDB 不可用 → 强告警
    const prefs = (window.Store && window.Store.prefs) || {};
    const dismissed = !!prefs.storageNoticeDismissed;
    if (dismissed && !warn) return '';
    const riskText = warn
      ? '，检测到 IndexedDB 不可用（可能为无痕模式），数据已降级 localStorage，清除浏览数据将丢失'
      : '；清除浏览器数据、无痕模式或更换设备会导致数据丢失，建议定期导出备份';
    return '<div class="storage-notice' + (warn ? ' warn' : '') + '">'
      + '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="flex-shrink:0"><path d="M12 22s8-3.5 8-10V5l-8-3-8 3v7c0 6.5 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="13"/><line x1="12" y1="16.5" x2="12.01" y2="16.5"/></svg>'
      + '<span class="notice-text">本地存储提示：所有数据仅保存在当前浏览器' + riskText + '</span>'
      + (warn ? '' : '<button class="notice-close" onclick="dismissStorageNotice()" aria-label="关闭提示">&times;</button>')
      + '</div>';
  }

  /* 关闭首页提示（写入 userSettings.prefs；降级告警不允许关闭） */
  function dismissStorageNotice() {
    window.Persistence.setPrefs({ storageNoticeDismissed: true });
    window.renderPage();
  }

  /* 导出备份：Persistence.exportAll() -> 触发浏览器下载 JSON 文件 */
  function exportBackup() {
    window.Persistence.exportAll().then(function (payload) {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'fitpulse-backup-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      window.showToast('备份文件已导出');
    }).catch(function (err) {
      window.showToast('导出失败：' + (err && err.message || err), 'error');
    });
  }

  let _pendingImport = null;   // 待确认导入的备份对象

  /* 隐藏 file input change：读取 JSON -> 二次确认弹窗 */
  function onBackupFileChange(evt) {
    const input = evt.target;
    const file = input && input.files && input.files[0];
    if (input) input.value = '';   // 允许重复选择同一文件
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function () {
      try {
        _pendingImport = JSON.parse(reader.result);
      } catch (e) {
        window.showToast('导入失败：JSON 解析错误', 'error');
        return;
      }
      window.showModal(
        '确认导入',
        '<p style="color:var(--text-secondary);font-size:13px;line-height:1.8">导入将覆盖当前全部本地数据（训练计划、打卡记录、身体数据、个人资料等），建议先导出备份。确定继续吗？</p>',
        '<button class="btn btn-ghost" onclick="closeModal(null)">取消</button><button class="btn btn-primary" onclick="doImportBackup()">确认导入</button>'
      );
    };
    reader.onerror = function () { window.showToast('导入失败：文件读取错误', 'error'); };
    reader.readAsText(file);
  }

  /* 执行导入：覆盖式恢复 + 重渲染 */
  async function doImportBackup() {
    if (!_pendingImport) return;
    try {
      const summary = await window.Persistence.importAll(_pendingImport);
      _pendingImport = null;
      closeModal(true);
      window.renderPage();
      window.showToast('导入成功：已恢复 ' + summary.applied + '/' + summary.total + ' 个数据集合');
    } catch (err) {
      window.showToast('导入失败：' + (err && err.message || err), 'error');
    }
  }

  /* 清空本地数据（二次确认） */
  function confirmClearLocalData() {
    window.showModal(
      '清空本地数据',
      '<p style="color:var(--text-secondary);font-size:13px;line-height:1.8">将删除训练计划、打卡记录、身体数据、个人资料等全部本地数据，此操作不可恢复。建议先导出备份。确定继续吗？</p>',
      '<button class="btn btn-ghost" onclick="closeModal(null)">取消</button><button class="btn btn-danger" onclick="doClearLocalData()">确认清空</button>'
    );
  }

  async function doClearLocalData() {
    try {
      await window.Persistence.clearAll();
      closeModal(true);
      window.renderPage();
      window.showToast('本地数据已清空');
    } catch (err) {
      window.showToast('清空失败：' + (err && err.message || err), 'error');
    }
  }

  /* 设置页「导入恢复」按钮 -> 触发隐藏文件选择框 */
  function openBackupImport() {
    const input = document.getElementById('backupFileInput');
    if (input) input.click();
  }

  /* 全局隐藏 file input：随页面加载创建 */
  function initBackupInput() {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'backupFileInput';
    input.accept = '.json,application/json';
    input.style.display = 'none';
    input.addEventListener('change', onBackupFileChange);
    document.body.appendChild(input);
  }

  /* 暴露到全局（与页面既有 onclick 内联调用风格保持一致） */
  window.storageNoticeHtml = storageNoticeHtml;
  window.dismissStorageNotice = dismissStorageNotice;
  window.exportBackup = exportBackup;
  window.openBackupImport = openBackupImport;
  window.doImportBackup = doImportBackup;
  window.confirmClearLocalData = confirmClearLocalData;
  window.doClearLocalData = doClearLocalData;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initBackupInput);
  } else {
    initBackupInput();
  }
})();