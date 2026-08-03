/* ============================================================
 * FitPulse 本地持久化层（localForage + IndexedDB）
 * ------------------------------------------------------------
 * 设计要点：
 *  1) 用户私有数据用 localForage（默认 IndexedDB）分仓存储；
 *  2) 内存镜像 + 异步写队列：业务层同步读、后台异步写，不阻塞渲染；
 *  3) 4 个业务仓库：trainingPlans / trainingRecords / bodyMetrics / userSettings，
 *    另加 1 个 legacy 兼容仓库承载既有扩展集合（饮食/课程/教练/预约）；
 *  4) 公共动作库（exercises 静态 JSON）只读 fetch，绝不写入本模块；
 *  5) 首次启动自动迁移旧版 localStorage 单 key（brofit_data）；
 *  6) localForage 加载失败或 IndexedDB 被禁用时降级为 localStorage 适配器；
 *  7) 所有写入走串行队列并捕获异常（容量超限、权限拒绝等）。
 * ============================================================ */
(function (global) {
  'use strict';

  /* ---------- 常量 ---------- */
  var DB_NAME = 'fitpulse';              // IndexedDB 库名
  var LEGACY_KEY = 'brofit_data';        // 旧版 localStorage 整包 key（迁移用）
  var FALLBACK_PREFIX = 'brofit_v2_';    // 降级模式 localStorage key 前缀

  // 4 大业务仓库 + 1 个兼容仓库
  var STORE_NAMES = [
    'trainingPlans', 'trainingRecords', 'bodyMetrics', 'userSettings', 'legacy'
  ];

  // 集合 -> [仓库名, 键名] 映射（业务侧保持原集合名不变）
  var COLLECTION_MAP = {
    exerciseRecords: ['trainingRecords', 'exercise'],  // 训练打卡历史
    trainingPlans:   ['trainingPlans', 'user'],        // 用户自定义训练计划
    dailyPlans:      ['trainingPlans', 'default'],     // 默认七日计划
    bodyDataRecords: ['bodyMetrics', 'body'],          // 身体数据（体重/围度）
    userProfile:     ['userSettings', 'profile'],      // 个人资料
    prefs:           ['userSettings', 'prefs'],        // 偏好（深色模式/筛选/提示）
    dietRecords:     ['legacy', 'diet'],               // 兼容集合
    privateCourses:  ['legacy', 'privateCourses'],
    groupCourses:    ['legacy', 'groupCourses'],
    coaches:         ['legacy', 'coaches'],
    reservations:    ['legacy', 'reservations']
  };

  var PREFS_DEFAULTS = {
    darkMode: false,
    filterPrefs: {},
    storageNoticeDismissed: false
  };

  var DEFAULTS = {
    exerciseRecords: [],
    dietRecords: [],
    bodyDataRecords: [],
    privateCourses: [],
    groupCourses: [],
    coaches: [],
    trainingPlans: [],
    dailyPlans: [],
    userProfile: { nickname: '健身爱好者', avatar: 'svg:default' },
    prefs: JSON.parse(JSON.stringify(PREFS_DEFAULTS)),
    reservations: []
  };

  /* ---------- 内部状态 ---------- */
  var memory = deepCopy(DEFAULTS);   // 内存镜像：业务同步读的数据源
  var readyPromise = null;           // 首次水合 Promise（幂等）
  var writeQueue = Promise.resolve();// 串行写队列，保证 IndexedDB 写入顺序
  var dirty = new Set();             // 待写集合（脏标记）
  var storePool = {};                // localForage 实例池

  /* ---------- 工具 ---------- */
  function deepCopy(value) { return JSON.parse(JSON.stringify(value)); }

  function hasLocalForage() {
    return !!(global.localforage && typeof global.localforage.createInstance === 'function');
  }

  /* 全局错误提示钩子：页面提供 showToast 时自动弹出，否则仅 console */
  function notifyError(msg) {
    try {
      if (typeof global.showToast === 'function') global.showToast(msg, 'error');
    } catch (e) { /* ignore */ }
    try { console.error('[FitPulse 存储] ' + msg); } catch (e) { /* ignore */ }
  }

  /* ---------- 驱动获取 ---------- */
  function getStore(name) {
    if (!storePool[name]) {
      storePool[name] = hasLocalForage()
        ? global.localforage.createInstance({
            name: DB_NAME,
            storeName: name,
            description: 'FitPulse 用户私有数据仓库: ' + name
          })
        : createFallbackStore(name);
    }
    return storePool[name];
  }

  /*
   * 降级适配器：仅实现本层用到的 localForage API 子集
   * （getItem / setItem / removeItem / clear / keys）。
   * 键名带仓库前缀，互不串扰；数据仍 JSON 序列化存储。
   */
  function createFallbackStore(name) {
    var prefix = FALLBACK_PREFIX + name + ':';
    function rawKeys() {
      var keys = [];
      try {
        for (var i = 0; i < global.localStorage.length; i++) {
          var k = global.localStorage.key(i);
          if (k && k.indexOf(prefix) === 0) keys.push(k.slice(prefix.length));
        }
      } catch (e) { /* ignore */ }
      return keys;
    }
    return {
      getItem: function (key) {
        try {
          var raw = global.localStorage.getItem(prefix + key);
          return Promise.resolve(raw == null ? null : JSON.parse(raw));
        } catch (e) { return Promise.reject(e); }
      },
      setItem: function (key, value) {
        try {
          global.localStorage.setItem(prefix + key, JSON.stringify(value));
          return Promise.resolve(value);
        } catch (e) { return Promise.reject(e); } // 容量超限等错误上抛
      },
      removeItem: function (key) {
        try { global.localStorage.removeItem(prefix + key); return Promise.resolve(); }
        catch (e) { return Promise.reject(e); }
      },
      clear: function () {
        try {
          rawKeys().forEach(function (k) { global.localStorage.removeItem(prefix + k); });
          return Promise.resolve();
        } catch (e) { return Promise.reject(e); }
      },
      keys: function () { return Promise.resolve(rawKeys()); }
    };
  }

  /* ---------- 水合（启动加载） ---------- */
  function readLegacy() {
    try {
      var raw = global.localStorage.getItem(LEGACY_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; } // 旧数据损坏时静默忽略
  }

  /*
   * 从各仓库读回内存镜像。
   * 仓库为空时回退旧版 localStorage 数据（一次性迁移），再整体回写一次。
   */
  function hydrate() {
    return Promise.resolve().then(function () {
      var legacy = readLegacy();
      // 逐仓库读取；迁移成功（legacy 数据首次入库）后整体回写一次
      return hydrateCollections(legacy).then(function (migrated) {
        // 尽力申请持久化存储（降低浏览器按配额回收/清除风险；非必需）
        if (global.navigator && global.navigator.storage && global.navigator.storage.persist) {
          try { global.navigator.storage.persist(); } catch (e) { /* ignore */ }
        }
        return migrated;
      }).then(function (migrated) {
        if (!migrated) return null;
        // 迁移成功：全部标记脏后整体回写（首次入库）
        Object.keys(COLLECTION_MAP).forEach(function (coll) { markDirty(coll); });
        return saveAll();
      });
    }).catch(function (err) {
      // 水合失败不阻断启动：内存保留默认值，页面照常渲染
      notifyError("本地数据加载失败（已使用默认数据）：" + (err && err.message || err));
    });
  }

  /* 逐仓库逐集合读取（串行，避免 IndexedDB 并发读异常） */
  function hydrateCollections(legacy) {
    var migrated = false;
    var chain = Promise.resolve();
    Object.keys(COLLECTION_MAP).forEach(function (coll) {
      chain = chain.then(function () {
        var pair = COLLECTION_MAP[coll];
        return getStore(pair[0]).getItem(pair[1]).then(function (stored) {
          if (stored != null) {
            memory[coll] = normalizeStored(coll, stored);
            return;
          }
          // 仓库无该键：优先用旧版数据完成迁移
          if (legacy && legacy[coll] != null) {
            memory[coll] = normalizeStored(coll, legacy[coll]);
            migrated = true;
          }
        }).catch(function (err) {
          notifyError('读取仓库 ' + pair[0] + '/' + pair[1] + ' 失败：' + (err && err.message || err));
        });
      });
    });
    return chain.then(function () { return migrated; });
  }

  /* 按集合类型归一化存储值（数组集合强制数组；对象集合合并默认值） */
  function normalizeStored(coll, value) {
    if (Array.isArray(DEFAULTS[coll])) return Array.isArray(value) ? value : deepCopy(DEFAULTS[coll]);
    if (value && typeof value === 'object') return Object.assign(deepCopy(DEFAULTS[coll]), value);
    return deepCopy(DEFAULTS[coll]);
  }

  /* ---------- 异步写入 ---------- */
  function enqueue(task) {
    writeQueue = writeQueue.then(task).catch(function (err) {
      // 捕获容量超限 / 权限拒绝 / 序列化等所有写入错误
      notifyError('本地存储写入失败（请检查浏览器存储空间）：' + (err && err.message || err));
    });
    return writeQueue;
  }

  function saveCollection(coll) {
    var pair = COLLECTION_MAP[coll];
    return enqueue(function () {
      return getStore(pair[0]).setItem(pair[1], deepCopy(memory[coll]));
    });
  }

  function markDirty(coll) { if (COLLECTION_MAP[coll]) dirty.add(coll); }

  function save(coll) { dirty.delete(coll); return saveCollection(coll); }

  function saveAll() {
    var cols = Array.from(dirty);
    dirty.clear();
    if (!cols.length) return Promise.resolve();
    return Promise.all(cols.map(saveCollection));
  }

  /* ---------- 内存重置（原地替换，保持 Store 引用有效） ---------- */
  function resetMemory() {
    var fresh = deepCopy(DEFAULTS);
    Object.keys(fresh).forEach(function (k) { memory[k] = fresh[k]; });
  }

  /* ---------- 公开 API ---------- */
  var Persistence = {
    /* 内存镜像引用（Store 经它做同步读） */
    memory: memory,

    /* 幂等初始化：水合各仓库（带 3s 兜底，防止个别浏览器 IndexedDB 挂起） */
    init: function () {
      if (!readyPromise) {
        readyPromise = Promise.race([
          hydrate(),
          new Promise(function (resolve) { setTimeout(resolve, 3000); })
        ]);
      }
      return readyPromise;
    },

    isReady: function () { return readyPromise != null; },

    /* 集合级写入 */
    save: save,
    saveAll: saveAll,
    markDirty: markDirty,
    flush: function () { return writeQueue; },

    /* 存储后端信息（用于页面提示） */
    getBackend: function () {
      return hasLocalForage() ? 'IndexedDB (localForage)' : 'localStorage (降级模式)';
    },

    /* 偏好设置快捷方法 */
    getPrefs: function () { return memory.prefs; },
    setPrefs: function (patch) {
      Object.assign(memory.prefs, patch || {});
      markDirty('prefs');
      save('prefs');
    },

    /* 导出备份：等待写队列排空后，按仓库结构生成可恢复的 JSON 对象 */
    exportAll: function () {
      return Persistence.flush().then(function () {
        var data = {};
        STORE_NAMES.forEach(function (storeName) {
          data[storeName] = {};
          Object.keys(COLLECTION_MAP).forEach(function (coll) {
            if (COLLECTION_MAP[coll][0] === storeName) {
              data[storeName][COLLECTION_MAP[coll][1]] = deepCopy(memory[coll]);
            }
          });
        });
        return {
          app: 'fitpulse',
          kind: 'fitpulse-backup',
          version: 1,
          exportedAt: new Date().toISOString(),
          backend: Persistence.getBackend(),
          data: data
        };
      });
    },

    /*
     * 导入恢复：整包替换语义。
     * 先重置为默认值，再把备份中存在的集合逐一写回内存并持久化。
     * 返回 { applied, total }；结构非法时抛出错误由调用方提示。
     */
    importAll: function (payload) {
      if (!payload || payload.app !== 'fitpulse' || payload.kind !== 'fitpulse-backup') {
        throw new Error('不是有效的 FitPulse 备份文件');
      }
      if (!payload.data || typeof payload.data !== 'object') {
        throw new Error('备份文件缺少 data 字段');
      }
      var data = payload.data;
      var applied = 0;
      var total = Object.keys(COLLECTION_MAP).length;

      resetMemory();
      Object.keys(COLLECTION_MAP).forEach(function (coll) {
        var pair = COLLECTION_MAP[coll];
        var storeData = data[pair[0]];
        if (!storeData || !(pair[1] in storeData)) return; // 缺失集合保留默认值
        try {
          memory[coll] = normalizeStored(coll, storeData[pair[1]]);
          applied++;
        } catch (e) { /* 单集合损坏跳过 */ }
      });
      Object.keys(COLLECTION_MAP).forEach(function (coll) { markDirty(coll); });

      return Persistence.saveAll().then(function () {
        return { applied: applied, total: total };
      });
    },

    /* 清空全部本地数据（四个仓库 + 兼容仓库），并重置内存为默认值 */
    clearAll: function () {
      return Promise.all(STORE_NAMES.map(function (name) {
        return getStore(name).clear().catch(function (err) {
          notifyError('清空仓库 ' + name + ' 失败：' + (err && err.message || err));
        });
      })).then(function () {
        // 清空语义：只清仓库 + 重置内存，不落空默认值（下次写入按需重建）
        resetMemory();
        dirty.clear();
      });
    },

    /* 启动检测：IndexedDB 不可用时给出数据丢失风险告警 */
    startupCheck: function () {
      var backend = Persistence.getBackend();
      if (backend.indexOf('降级') > -1) {
        notifyError('检测到 IndexedDB 不可用（可能为无痕模式或浏览器禁用），数据降级保存于 localStorage，清除浏览数据会丢失！');
      }
    }
  };

  global.Persistence = Persistence;
})(typeof window !== 'undefined' ? window : globalThis);