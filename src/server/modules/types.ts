import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { LessonPayload, Settings } from '../../shared/types.ts';

export interface StoredEvent {
  id: string;
  type: string;
  v: number;
  ts: number;
  payload: unknown;
}

export interface ModuleCtx {
  db: DatabaseSync;
  /** Rebuild this module's planned lessons (including today's) soon, e.g. after importing a book. */
  replan(): void;
}

export interface PlanCtx extends ModuleCtx {
  day: string;
  /** Target length from the plans file, when it gave one. */
  minutes?: number;
  now: number;
  settings: Settings;
}

export interface ServerModule {
  id: string;
  name: string;
  /**
   * true: a lesson is pre-generated and cached by clients (works offline).
   * false: live/online-only; the plan entry carries no payload.
   */
  offline: boolean;
  /** Module tables must be named mod_<id>_*. Bump schemaVersion on any change (pre-1.0: tables are dropped). */
  schemaVersion?: number;
  createSchema?(db: DatabaseSync): void;
  /** Upgrade an existing module schema in place (from the stored version). Without it, a version bump pre-1.0 recreates the tables. */
  migrate?(db: DatabaseSync, from: number): void;
  /** Required when offline is true. */
  planLesson?(ctx: PlanCtx): Promise<LessonPayload> | LessonPayload;
  /**
   * Fingerprint of everything a lesson built now would depend on (progress, cached translations…), or null when it
   * shouldn't be cached. Lets the server keep a ready on-demand lesson and rebuild it in the background.
   */
  lessonStamp?(db: DatabaseSync): string | null;
  /** Receives only events the user allowed to feed learning (fb=true). */
  ingestEvents?(ctx: ModuleCtx, events: StoredEvent[]): void;
  /** Mounted under /api/m/<id>/ */
  routes?(app: FastifyInstance, ctx: ModuleCtx): void;
}
