import type { LessonPayload } from '../../shared/types.ts';

export interface ModuleCtx {
  /** Cached lesson payload; null for live modules. */
  lesson: LessonPayload | null;
  /**
   * Log an event. Stamped with this module and the lesson's current "learn from this" flag.
   * Pass `{ state: true }` for progress/position events that must be kept even when learning is switched off.
   */
  emit(type: string, payload: unknown, opts?: { state?: boolean }): Promise<void>;
  /** Call this module's server routes (POST /api/m/<id>/<path>). Throws on error / offline. */
  api<T>(path: string, body?: unknown): Promise<T>;
  online(): boolean;
  /** Enter a deeper screen: browser Back returns to the previous one (via the onBack handler). */
  pushScreen(): void;
  /** Go back one screen (same as the browser Back button). */
  back(): void;
  /** Called with the screen depth you're returning to (0 = the module's first screen). */
  onBack(cb: (depth: number) => void): void;
  /** Stop (true) or resume (false) the practice timer, for screens that aren't practice. Resets when the lesson ends. */
  setTimerPaused(paused: boolean): void;
  /** Device-local storage for this module (preferences, personal bests). Not synced. */
  storage: { get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void> };
}

export interface MountResult {
  cleanup?(): void;
  /** Called when the user taps Finish, before the session ends. */
  /** Return false to cancel finishing (e.g. to show a summary first); the user can tap Finish again. */
  onFinish?(): void | boolean | Promise<void | boolean>;
}

export interface ClientModule {
  id: string;
  name: string;
  /** Matches the server module: false = live, needs a connection. */
  offline: boolean;
  /** Does this module feed learning feedback? Controls whether the in-lesson switch is shown. */
  learns: boolean;
  mount(el: HTMLElement, ctx: ModuleCtx): MountResult | void;
}
