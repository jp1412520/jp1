/* ============================================================
 * FitPulse 本地持久化层 — TypeScript 类型定义
 * ------------------------------------------------------------
 * 当前项目为原生 JS + localForage 实现；
 * 本文件是数据结构与 API 契约，供后续 React/Vue + TS 迁移直接复用。
 *
 * 公共动作库（exercises 静态 JSON）为只读查询数据，
 * 不属于本模块存储范围，不定义在用户私有数据结构中。
 * ============================================================ */

/** 记录基础字段（Store.add 自动生成） */
export interface BaseRecord {
  /** 自增主键 */
  id: number;
  /** 创建时间戳（ms） */
  createdAt: number;
}

/** 训练打卡记录（trainingRecords 仓库 / exercise 键） */
export interface ExerciseRecord extends BaseRecord {
  /** 运动类型（如 跑步/力量/HIIT） */
  type: string;
  /** 时长（分钟） */
  duration: number;
  /** 消耗热量（千卡） */
  calories: number;
  /** 打卡日期 YYYY-MM-DD */
  date: string;
  /** 备注 */
  note?: string;
}

/** 饮食记录（legacy 兼容集合） */
export interface DietRecord extends BaseRecord {
  mealType: string;
  foodName: string;
  calories: number;
  date: string;
  note?: string;
}

/** 身体数据（bodyMetrics 仓库 / body 键）：体重与围度 */
export interface BodyMetric extends BaseRecord {
  /** 测量日期 YYYY-MM-DD */
  date: string;
  /** 体重 kg */
  weight?: number;
  /** 身高 cm（用于 BMI） */
  height?: number;
  /** 腰围 cm（用于体脂率） */
  waist?: number;
  /** 臀围 cm */
  hip?: number;
  /** 颈围 cm（美国海军法） */
  neck?: number;
  /** 胸围 cm */
  chest?: number;
  /** 臂围 cm */
  arm?: number;
  /** 腿围 cm */
  leg?: number;
}

/** 用户自定义训练计划（trainingPlans 仓库 / user 键） */
export interface TrainingPlan extends BaseRecord {
  name: string;
  planType: string;
  target: string;
  days: number;
  description?: string;
}

/** 默认七日计划（trainingPlans 仓库 / default 键） */
export interface DailyPlan extends BaseRecord {
  dayOfWeek: string;
  targetMuscle: string;
  exercises: string;
  duration: number;
  note?: string;
}

/** 私教课（legacy 兼容集合） */
export interface PrivateCourse extends BaseRecord {
  name: string;
  coachName: string;
  price: number;
  duration: number;
  description?: string;
}

/** 团课（legacy 兼容集合） */
export interface GroupCourse extends BaseRecord {
  name: string;
  courseType: string;
  coachName: string;
  time: string;
  maxStudents: number;
}

/** 教练（legacy 兼容集合） */
export interface Coach extends BaseRecord {
  name: string;
  specialties: string;
  rating?: number;
  studentCount?: number;
}

/** 课程预约（legacy 兼容集合） */
export interface Reservation extends BaseRecord {
  [key: string]: unknown;
}

/** 个人资料（userSettings 仓库 / profile 键） */
export interface UserProfile {
  nickname: string;
  avatar: string; // 'svg:default' | 头像 key | data:URL
}

/** 系统偏好（userSettings 仓库 / prefs 键） */
export interface UserPrefs {
  /** 深色模式（预留：当前版本未接入主题切换） */
  darkMode: boolean;
  /** 各页面筛选偏好（课程/动作筛选等） */
  filterPrefs: Record<string, unknown>;
  /** 首页本地存储提示是否已关闭 */
  storageNoticeDismissed: boolean;
}

/** 内存镜像：业务层同步读取的数据源 */
export interface PersistenceMemory {
  exerciseRecords: ExerciseRecord[];
  dietRecords: DietRecord[];
  bodyDataRecords: BodyMetric[];
  privateCourses: PrivateCourse[];
  groupCourses: GroupCourse[];
  coaches: Coach[];
  trainingPlans: TrainingPlan[];
  dailyPlans: DailyPlan[];
  userProfile: UserProfile;
  prefs: UserPrefs;
  reservations: Reservation[];
}

/** 仓库名（4 大业务仓库 + 1 个兼容仓库） */
export type StoreName =
  | 'trainingPlans'
  | 'trainingRecords'
  | 'bodyMetrics'
  | 'userSettings'
  | 'legacy';

/** 备份文件结构（导出/导入契约） */
export interface BackupPayload {
  app: 'fitpulse';
  kind: 'fitpulse-backup';
  version: number;
  exportedAt: string;
  backend: string;
  data: Record<StoreName, Record<string, unknown>>;
}

/** 导入结果摘要 */
export interface ImportSummary {
  /** 成功恢复的集合数 */
  applied: number;
  /** 备份文件涉及的集合总数 */
  total: number;
}

/** 持久化层公开 API（对应 window.Persistence） */
export interface PersistenceAPI {
  readonly memory: PersistenceMemory;
  /** 幂等初始化：异步水合各仓库 */
  init(): Promise<void>;
  isReady(): boolean;
  /** 写入单个集合（脏标记自动清理） */
  save(coll: keyof PersistenceMemory): Promise<unknown>;
  /** 写入全部脏集合 */
  saveAll(): Promise<unknown>;
  /** 标记集合为待写入 */
  markDirty(coll: keyof PersistenceMemory): void;
  /** 等待写队列排空 */
  flush(): Promise<unknown>;
  /** 存储后端描述：IndexedDB (localForage) 或 localStorage (降级模式) */
  getBackend(): string;
  getPrefs(): UserPrefs;
  setPrefs(patch: Partial<UserPrefs>): void;
  /** 导出备份 JSON 对象（不落盘，由调用方触发下载） */
  exportAll(): Promise<BackupPayload>;
  /** 导入并覆盖全部本地数据；结构非法时抛出 Error */
  importAll(payload: unknown): Promise<ImportSummary>;
  /** 清空全部仓库并重置为默认数据 */
  clearAll(): Promise<void>;
  /** 启动时检测存储可用性并给出数据丢失风险提示 */
  startupCheck(): void;
}

declare global {
  interface Window {
    Persistence: PersistenceAPI;
    /** localForage 全局实例（CDN 引入） */
    localforage?: unknown;
  }
}

export {};