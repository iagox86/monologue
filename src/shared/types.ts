export type ScheduleMode = 'single' | 'random' | 'rotate';

export interface Settings {
  goalMinutes: number;
  dayStartHour: number;
  reminderEnabled: boolean;
  reminderHour: number;
  scheduleMode: ScheduleMode;
  /** Used when scheduleMode is 'single'. */
  singleModule: string;
  /** Ordered; the rotation order, and the pool for 'random'. */
  enabledModules: string[];
}

export const DEFAULT_SETTINGS: Settings = {
  goalMinutes: 10,
  dayStartHour: 3,
  reminderEnabled: true,
  reminderHour: 22,
  scheduleMode: 'rotate',
  singleModule: 'freeform',
  enabledModules: ['freeform', 'improv', 'memdeck', 'french', 'frenchimprov', 'frenchquiz'],
};

export interface SyncEvent {
  id: string;
  module?: string | null;
  type: string;
  v: number;
  ts: number;
  /** Learning feedback: false when the user turned "learn from this lesson" off. */
  fb?: boolean;
  payload: unknown;
}

export interface SyncRequest {
  deviceId: string;
  events: SyncEvent[];
  /** This device's practice seconds per logical day. */
  practice: Record<string, number>;
}

export interface SyncResponse {
  settings: Settings;
  /** Practice seconds per day summed over all *other* devices. */
  others: Record<string, number>;
  /** Changes whenever the plan does; the client refetches /api/plan on change. */
  planVersion: string;
  serverTime: number;
  /** Who the proxy says this is; null in dev mode. */
  user: string | null;
}

/** A self-contained lesson. `data` is module-specific and versioned by `v`. */
export interface LessonPayload {
  v: number;
  module: string;
  kind: string;
  title: string;
  estimateMinutes: number;
  data: unknown;
}

export interface PlanItem {
  module: string;
  /** Target length from the plan file, if it gave one. */
  minutes?: number;
  /** null for live (online-only) modules. */
  lesson: LessonPayload | null;
}

/** One day's lessons, in the order to do them. */
export interface PlanDay {
  day: string;
  items: PlanItem[];
}

export interface PlanResponse {
  version: string;
  days: PlanDay[];
  /** Where the schedule comes from: a plans file, or the simple mode/modules settings. */
  source: 'user' | 'file' | 'settings';
  /** The plans file was present but invalid (the settings schedule is used meanwhile). */
  error?: string;
}
