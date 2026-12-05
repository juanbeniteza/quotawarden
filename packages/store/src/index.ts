import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type BudgetStateSnapshot,
  BudgetStateSnapshotSchema,
  type UsageEvent,
  UsageEventSchema,
  totalTokens,
} from "@quotawarden/core";

export type GroupByDimension = "project" | "machine" | "model" | "harness" | "session";

export interface FileWatermark {
  filePath: string;
  sizeBytes: number;
  mtimeMs: number;
  lastSyncedAt: string;
}

export interface PauseState {
  paused: boolean;
  pauseUntil: string | null;
  pauseReason: string | null;
}

export interface AggregateRow {
  key: string;
  eventCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  unpricedEvents: number;
  unattributedEvents: number;
}

export interface AggregateReport {
  groupBy: GroupByDimension;
  since: string;
  until: string;
  rows: AggregateRow[];
  totals: Omit<AggregateRow, "key">;
}

export interface CollectorTokenRecord {
  tokenId: string;
  label: string;
  createdAt: string;
  revokedAt: string | null;
  lastSeenAt: string | null;
}

export interface CreatedCollectorToken extends CollectorTokenRecord {
  /** Plaintext token shown once at creation time; only its SHA-256 hash is stored. */
  token: string;
}

export interface QueuedOutboundEvent {
  eventId: string;
  event: UsageEvent;
  attempts: number;
  nextRetryAtMs: number;
}

export interface DailyRollupRow {
  day: string;
  harness: string;
  machine: string;
  project: string;
  model: string;
  eventCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  unpricedEvents: number;
  unattributedEvents: number;
}

export interface CompactionResult {
  eventsCompacted: number;
  rollupBucketsUpdated: number;
  cutoffIso: string;
}

export interface StoreBackup {
  schemaVersion: 1;
  exportedAt: string;
  events: UsageEvent[];
  dailyRollups: DailyRollupRow[];
}

export interface QueryEventsOptions {
  sinceMs?: number;
  untilMs?: number;
  sessionId?: string;
  machine?: string;
  project?: string;
  harness?: string;
}

interface EventDbRow {
  event_id: string;
  timestamp: string;
  harness: string;
  harness_version: string | null;
  machine: string;
  project: string;
  branch: string | null;
  session_id: string;
  is_subagent: number;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  reasoning_tokens: number;
  estimated_cost_usd: number | null;
  pricing_status: "estimated" | "unpriced" | "zero";
  attribution: "attributed" | "unattributed";
}

interface AggregateDbRow {
  group_key: string;
  event_count: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number;
  unpriced_events: number;
  unattributed_events: number;
}

const GROUP_COLUMNS: Record<GroupByDimension, string> = {
  project: "project",
  machine: "machine",
  model: "model",
  harness: "harness",
  session: "session_id",
};

export class UsageStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;

      CREATE TABLE IF NOT EXISTS usage_events (
        event_id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        harness TEXT NOT NULL,
        harness_version TEXT,
        machine TEXT NOT NULL,
        project TEXT NOT NULL,
        branch TEXT,
        session_id TEXT NOT NULL,
        is_subagent INTEGER NOT NULL DEFAULT 0,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL,
        estimated_cost_usd REAL,
        pricing_status TEXT NOT NULL,
        attribution TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(timestamp_ms);
      CREATE INDEX IF NOT EXISTS idx_usage_events_session ON usage_events(session_id);
      CREATE INDEX IF NOT EXISTS idx_usage_events_project ON usage_events(project);
      CREATE INDEX IF NOT EXISTS idx_usage_events_machine ON usage_events(machine);
      CREATE INDEX IF NOT EXISTS idx_usage_events_model ON usage_events(model);

      CREATE TABLE IF NOT EXISTS file_watermarks (
        file_path TEXT PRIMARY KEY,
        size_bytes INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        last_synced_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS control_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS collector_tokens (
        token_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        last_seen_at TEXT
      );

      CREATE TABLE IF NOT EXISTS outbound_queue (
        event_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_outbound_queue_retry ON outbound_queue(next_retry_at_ms);

      CREATE TABLE IF NOT EXISTS daily_rollups (
        day TEXT NOT NULL,
        harness TEXT NOT NULL,
        machine TEXT NOT NULL,
        project TEXT NOT NULL,
        model TEXT NOT NULL,
        event_count INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_5m_tokens INTEGER NOT NULL,
        cache_write_1h_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        estimated_cost_usd REAL NOT NULL,
        unpriced_events INTEGER NOT NULL,
        unattributed_events INTEGER NOT NULL,
        PRIMARY KEY (day, harness, machine, project, model)
      );

      CREATE INDEX IF NOT EXISTS idx_daily_rollups_day ON daily_rollups(day);
    `);
  }

  close(): void {
    this.db.close();
  }

  upsertEvents(events: readonly UsageEvent[]): { insertedOrUpdated: number } {
    if (events.length === 0) {
      return { insertedOrUpdated: 0 };
    }

    const stmt = this.db.prepare(`
      INSERT INTO usage_events (
        event_id, timestamp, timestamp_ms, harness, harness_version,
        machine, project, branch, session_id, is_subagent, model,
        input_tokens, output_tokens, cache_read_tokens,
        cache_write_5m_tokens, cache_write_1h_tokens, reasoning_tokens,
        total_tokens, estimated_cost_usd, pricing_status, attribution
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?
      )
      ON CONFLICT(event_id) DO UPDATE SET
        timestamp = excluded.timestamp,
        timestamp_ms = excluded.timestamp_ms,
        harness_version = COALESCE(excluded.harness_version, usage_events.harness_version),
        machine = excluded.machine,
        project = excluded.project,
        branch = excluded.branch,
        is_subagent = excluded.is_subagent,
        model = excluded.model,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_write_5m_tokens = excluded.cache_write_5m_tokens,
        cache_write_1h_tokens = excluded.cache_write_1h_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        total_tokens = excluded.total_tokens,
        estimated_cost_usd = excluded.estimated_cost_usd,
        pricing_status = excluded.pricing_status,
        attribution = excluded.attribution
      WHERE excluded.output_tokens > usage_events.output_tokens
         OR (excluded.output_tokens = usage_events.output_tokens AND excluded.total_tokens > usage_events.total_tokens)
         OR (usage_events.pricing_status = 'unpriced' AND excluded.pricing_status != 'unpriced')
    `);

    let changed = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const raw of events) {
        const ev = UsageEventSchema.parse(raw);
        const tsMs = Date.parse(ev.timestamp);
        const res = stmt.run(
          ev.eventId,
          ev.timestamp,
          tsMs,
          ev.harness,
          ev.harnessVersion,
          ev.machine,
          ev.project,
          ev.branch,
          ev.sessionId,
          ev.isSubagent ? 1 : 0,
          ev.model,
          ev.tokens.input,
          ev.tokens.output,
          ev.tokens.cacheRead,
          ev.tokens.cacheWrite5m,
          ev.tokens.cacheWrite1h,
          ev.tokens.reasoning,
          totalTokens(ev.tokens),
          ev.estimatedCostUsd,
          ev.pricingStatus,
          ev.attribution,
        );
        if (res.changes > 0) {
          changed++;
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return { insertedOrUpdated: changed };
  }

  getWatermark(filePath: string): FileWatermark | null {
    const row = this.db
      .prepare(
        "SELECT file_path, size_bytes, mtime_ms, last_synced_at FROM file_watermarks WHERE file_path = ?",
      )
      .get(filePath) as
      | { file_path: string; size_bytes: number; mtime_ms: number; last_synced_at: string }
      | undefined;
    if (!row) return null;
    return {
      filePath: row.file_path,
      sizeBytes: row.size_bytes,
      mtimeMs: row.mtime_ms,
      lastSyncedAt: row.last_synced_at,
    };
  }

  setWatermark(wm: FileWatermark): void {
    this.db
      .prepare(`
        INSERT INTO file_watermarks (file_path, size_bytes, mtime_ms, last_synced_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(file_path) DO UPDATE SET
          size_bytes = excluded.size_bytes,
          mtime_ms = excluded.mtime_ms,
          last_synced_at = excluded.last_synced_at
      `)
      .run(wm.filePath, wm.sizeBytes, wm.mtimeMs, wm.lastSyncedAt);
  }

  clearWatermarks(): void {
    this.db.exec("DELETE FROM file_watermarks");
  }

  queryEvents(opts: QueryEventsOptions = {}): UsageEvent[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (opts.sinceMs !== undefined) {
      conditions.push("timestamp_ms >= ?");
      params.push(opts.sinceMs);
    }
    if (opts.untilMs !== undefined) {
      conditions.push("timestamp_ms <= ?");
      params.push(opts.untilMs);
    }
    if (opts.sessionId !== undefined) {
      conditions.push("session_id = ?");
      params.push(opts.sessionId);
    }
    if (opts.machine !== undefined) {
      conditions.push("machine = ?");
      params.push(opts.machine);
    }
    if (opts.project !== undefined) {
      conditions.push("project = ?");
      params.push(opts.project);
    }
    if (opts.harness !== undefined) {
      conditions.push("harness = ?");
      params.push(opts.harness);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`
        SELECT
          event_id, timestamp, harness, harness_version, machine, project, branch,
          session_id, is_subagent, model, input_tokens, output_tokens,
          cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
          reasoning_tokens, estimated_cost_usd, pricing_status, attribution
        FROM usage_events
        ${whereClause}
        ORDER BY timestamp_ms ASC, event_id ASC
      `)
      .all(...params) as unknown as EventDbRow[];

    return rows.map((r) => ({
      schemaVersion: 1,
      eventId: r.event_id,
      timestamp: r.timestamp,
      harness: r.harness,
      harnessVersion: r.harness_version,
      machine: r.machine,
      project: r.project,
      branch: r.branch,
      sessionId: r.session_id,
      isSubagent: r.is_subagent === 1,
      model: r.model,
      tokens: {
        input: r.input_tokens,
        output: r.output_tokens,
        cacheRead: r.cache_read_tokens,
        cacheWrite5m: r.cache_write_5m_tokens,
        cacheWrite1h: r.cache_write_1h_tokens,
        reasoning: r.reasoning_tokens,
      },
      estimatedCostUsd: r.estimated_cost_usd,
      pricingStatus: r.pricing_status,
      attribution: r.attribution,
    }));
  }

  aggregate(opts: { since: Date; until: Date; groupBy: GroupByDimension }): AggregateReport {
    const col = GROUP_COLUMNS[opts.groupBy];
    const sinceMs = opts.since.getTime();
    const untilMs = opts.until.getTime();

    const rows = this.db
      .prepare(`
        SELECT
          ${col} AS group_key,
          COUNT(*) AS event_count,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_write_5m_tokens + cache_write_1h_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(COALESCE(estimated_cost_usd, 0)), 0) AS estimated_cost_usd,
          SUM(CASE WHEN pricing_status = 'unpriced' THEN 1 ELSE 0 END) AS unpriced_events,
          SUM(CASE WHEN attribution = 'unattributed' THEN 1 ELSE 0 END) AS unattributed_events
        FROM usage_events
        WHERE timestamp_ms >= ? AND timestamp_ms <= ?
        GROUP BY ${col}
        ORDER BY estimated_cost_usd DESC, total_tokens DESC, group_key ASC
      `)
      .all(sinceMs, untilMs) as unknown as AggregateDbRow[];

    const mappedMap = new Map<string, AggregateRow>();
    for (const r of rows) {
      mappedMap.set(r.group_key, {
        key: r.group_key,
        eventCount: Number(r.event_count),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        cacheReadTokens: Number(r.cache_read_tokens),
        cacheWriteTokens: Number(r.cache_write_tokens),
        totalTokens: Number(r.total_tokens),
        estimatedCostUsd: Math.round(Number(r.estimated_cost_usd) * 1e6) / 1e6,
        unpricedEvents: Number(r.unpriced_events),
        unattributedEvents: Number(r.unattributed_events),
      });
    }

    // Merge historical daily_rollups for dimensions preserved in rollups
    if (opts.groupBy !== "session") {
      const sinceDay = opts.since.toISOString().slice(0, 10);
      const untilDay = opts.until.toISOString().slice(0, 10);
      const rollupRows = this.db
        .prepare(`
          SELECT
            ${col} AS group_key,
            COALESCE(SUM(event_count), 0) AS event_count,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(cache_write_5m_tokens + cache_write_1h_tokens), 0) AS cache_write_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
            COALESCE(SUM(unpriced_events), 0) AS unpriced_events,
            COALESCE(SUM(unattributed_events), 0) AS unattributed_events
          FROM daily_rollups
          WHERE day >= ? AND day <= ?
          GROUP BY ${col}
        `)
        .all(sinceDay, untilDay) as unknown as AggregateDbRow[];

      for (const r of rollupRows) {
        const existing = mappedMap.get(r.group_key);
        if (existing) {
          existing.eventCount += Number(r.event_count);
          existing.inputTokens += Number(r.input_tokens);
          existing.outputTokens += Number(r.output_tokens);
          existing.cacheReadTokens += Number(r.cache_read_tokens);
          existing.cacheWriteTokens += Number(r.cache_write_tokens);
          existing.totalTokens += Number(r.total_tokens);
          existing.estimatedCostUsd =
            Math.round((existing.estimatedCostUsd + Number(r.estimated_cost_usd)) * 1e6) / 1e6;
          existing.unpricedEvents += Number(r.unpriced_events);
          existing.unattributedEvents += Number(r.unattributed_events);
        } else {
          mappedMap.set(r.group_key, {
            key: r.group_key,
            eventCount: Number(r.event_count),
            inputTokens: Number(r.input_tokens),
            outputTokens: Number(r.output_tokens),
            cacheReadTokens: Number(r.cache_read_tokens),
            cacheWriteTokens: Number(r.cache_write_tokens),
            totalTokens: Number(r.total_tokens),
            estimatedCostUsd: Math.round(Number(r.estimated_cost_usd) * 1e6) / 1e6,
            unpricedEvents: Number(r.unpriced_events),
            unattributedEvents: Number(r.unattributed_events),
          });
        }
      }
    }

    const mapped: AggregateRow[] = Array.from(mappedMap.values()).sort(
      (a, b) =>
        b.estimatedCostUsd - a.estimatedCostUsd ||
        b.totalTokens - a.totalTokens ||
        a.key.localeCompare(b.key),
    );

    const totals: Omit<AggregateRow, "key"> = {
      eventCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      unpricedEvents: 0,
      unattributedEvents: 0,
    };

    for (const r of mapped) {
      totals.eventCount += r.eventCount;
      totals.inputTokens += r.inputTokens;
      totals.outputTokens += r.outputTokens;
      totals.cacheReadTokens += r.cacheReadTokens;
      totals.cacheWriteTokens += r.cacheWriteTokens;
      totals.totalTokens += r.totalTokens;
      totals.estimatedCostUsd += r.estimatedCostUsd;
      totals.unpricedEvents += r.unpricedEvents;
      totals.unattributedEvents += r.unattributedEvents;
    }
    totals.estimatedCostUsd = Math.round(totals.estimatedCostUsd * 1e6) / 1e6;

    return {
      groupBy: opts.groupBy,
      since: opts.since.toISOString(),
      until: opts.until.toISOString(),
      rows: mapped,
      totals,
    };
  }

  getPauseState(now: Date = new Date()): PauseState {
    const row = this.db.prepare("SELECT value FROM control_state WHERE key = 'pause'").get() as
      | { value: string }
      | undefined;

    if (!row) {
      return { paused: false, pauseUntil: null, pauseReason: null };
    }

    try {
      const parsed = JSON.parse(row.value) as PauseState;
      if (parsed.paused && parsed.pauseUntil) {
        if (Date.parse(parsed.pauseUntil) <= now.getTime()) {
          return { paused: false, pauseUntil: null, pauseReason: null };
        }
      }
      return {
        paused: Boolean(parsed.paused),
        pauseUntil: parsed.pauseUntil ?? null,
        pauseReason: parsed.pauseReason ?? null,
      };
    } catch {
      return { paused: false, pauseUntil: null, pauseReason: null };
    }
  }

  setPauseState(state: PauseState): void {
    this.db
      .prepare(`
        INSERT INTO control_state (key, value)
        VALUES ('pause', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `)
      .run(JSON.stringify(state));
  }

  countEvents(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM usage_events").get() as {
      cnt: number;
    };
    return Number(row.cnt);
  }

  createCollectorToken(label: string, now: Date = new Date()): CreatedCollectorToken {
    const tokenId = `tok_${randomBytes(6).toString("hex")}`;
    const token = `qw_${randomBytes(24).toString("hex")}`;
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const createdAt = now.toISOString();

    this.db
      .prepare(`
        INSERT INTO collector_tokens (token_id, label, token_hash, created_at)
        VALUES (?, ?, ?, ?)
      `)
      .run(tokenId, label.trim() || "collector", tokenHash, createdAt);

    return {
      tokenId,
      label: label.trim() || "collector",
      createdAt,
      revokedAt: null,
      lastSeenAt: null,
      token,
    };
  }

  verifyCollectorToken(token: string, now: Date = new Date()): CollectorTokenRecord | null {
    if (!token) return null;
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const row = this.db
      .prepare(`
        SELECT token_id, label, created_at, revoked_at, last_seen_at
        FROM collector_tokens
        WHERE token_hash = ? AND revoked_at IS NULL
      `)
      .get(tokenHash) as
      | {
          token_id: string;
          label: string;
          created_at: string;
          revoked_at: string | null;
          last_seen_at: string | null;
        }
      | undefined;

    if (!row) return null;

    const seen = now.toISOString();
    this.db
      .prepare("UPDATE collector_tokens SET last_seen_at = ? WHERE token_id = ?")
      .run(seen, row.token_id);

    return {
      tokenId: row.token_id,
      label: row.label,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
      lastSeenAt: seen,
    };
  }

  listCollectorTokens(): CollectorTokenRecord[] {
    const rows = this.db
      .prepare(`
        SELECT token_id, label, created_at, revoked_at, last_seen_at
        FROM collector_tokens
        ORDER BY created_at DESC
      `)
      .all() as Array<{
      token_id: string;
      label: string;
      created_at: string;
      revoked_at: string | null;
      last_seen_at: string | null;
    }>;

    return rows.map((r) => ({
      tokenId: r.token_id,
      label: r.label,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
      lastSeenAt: r.last_seen_at,
    }));
  }

  revokeCollectorToken(tokenId: string, now: Date = new Date()): boolean {
    const res = this.db
      .prepare(
        "UPDATE collector_tokens SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL",
      )
      .run(now.toISOString(), tokenId);
    return Number(res.changes) > 0;
  }

  hasActiveCollectorTokens(): boolean {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM collector_tokens WHERE revoked_at IS NULL")
      .get() as { cnt: number };
    return Number(row.cnt) > 0;
  }

  hasAnyCollectorTokens(): boolean {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM collector_tokens").get() as {
      cnt: number;
    };
    return Number(row.cnt) > 0;
  }

  enqueueOutbound(events: readonly UsageEvent[], now: Date = new Date()): number {
    if (events.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO outbound_queue (event_id, payload_json, attempts, next_retry_at_ms, created_at)
      VALUES (?, ?, 0, 0, ?)
      ON CONFLICT(event_id) DO UPDATE SET
        payload_json = excluded.payload_json,
        next_retry_at_ms = 0
    `);
    const createdAt = now.toISOString();
    let count = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const raw of events) {
        const ev = UsageEventSchema.parse(raw);
        stmt.run(ev.eventId, JSON.stringify(ev), createdAt);
        count++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return count;
  }

  peekDueOutbound(nowMs: number, limit = 500): QueuedOutboundEvent[] {
    const rows = this.db
      .prepare(`
        SELECT event_id, payload_json, attempts, next_retry_at_ms
        FROM outbound_queue
        WHERE next_retry_at_ms <= ?
        ORDER BY created_at ASC, event_id ASC
        LIMIT ?
      `)
      .all(nowMs, limit) as Array<{
      event_id: string;
      payload_json: string;
      attempts: number;
      next_retry_at_ms: number;
    }>;

    return rows.map((r) => ({
      eventId: r.event_id,
      event: UsageEventSchema.parse(JSON.parse(r.payload_json)),
      attempts: Number(r.attempts),
      nextRetryAtMs: Number(r.next_retry_at_ms),
    }));
  }

  ackOutbound(eventIds: readonly string[]): number {
    if (eventIds.length === 0) return 0;
    const stmt = this.db.prepare("DELETE FROM outbound_queue WHERE event_id = ?");
    let deleted = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of eventIds) {
        const res = stmt.run(id);
        deleted += Number(res.changes);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return deleted;
  }

  markOutboundRetry(
    eventIds: readonly string[],
    nowMs: number,
    maxBackoffMs = 5 * 60 * 1000,
  ): void {
    if (eventIds.length === 0) return;
    const getStmt = this.db.prepare("SELECT attempts FROM outbound_queue WHERE event_id = ?");
    const updStmt = this.db.prepare(
      "UPDATE outbound_queue SET attempts = ?, next_retry_at_ms = ? WHERE event_id = ?",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of eventIds) {
        const row = getStmt.get(id) as { attempts: number } | undefined;
        const nextAttempts = (row ? Number(row.attempts) : 0) + 1;
        const delayMs = Math.min(maxBackoffMs, 2000 * 2 ** Math.min(nextAttempts, 10));
        updStmt.run(nextAttempts, nowMs + delayMs, id);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  countOutboundQueue(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM outbound_queue").get() as {
      cnt: number;
    };
    return Number(row.cnt);
  }

  /**
   * Rolls raw events older than `retentionDays` into `daily_rollups` and deletes
   * the compacted raw rows inside a single SQLite transaction.
   */
  compactRetention(options: { retentionDays?: number; now?: Date } = {}): CompactionResult {
    const retentionDays = options.retentionDays ?? 90;
    const now = options.now ?? new Date();
    const cutoffMs = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
    const cutoffIso = new Date(cutoffMs).toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const countRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM usage_events WHERE timestamp_ms < ?")
        .get(cutoffMs) as { cnt: number };
      const eventsCompacted = Number(countRow.cnt);

      if (eventsCompacted === 0) {
        this.db.exec("COMMIT");
        return { eventsCompacted: 0, rollupBucketsUpdated: 0, cutoffIso };
      }

      const rollupRes = this.db
        .prepare(`
          INSERT INTO daily_rollups (
            day, harness, machine, project, model,
            event_count, input_tokens, output_tokens, cache_read_tokens,
            cache_write_5m_tokens, cache_write_1h_tokens, reasoning_tokens,
            total_tokens, estimated_cost_usd, unpriced_events, unattributed_events
          )
          SELECT
            substr(timestamp, 1, 10) AS day,
            harness, machine, project, model,
            COUNT(*) AS event_count,
            COALESCE(SUM(input_tokens), 0),
            COALESCE(SUM(output_tokens), 0),
            COALESCE(SUM(cache_read_tokens), 0),
            COALESCE(SUM(cache_write_5m_tokens), 0),
            COALESCE(SUM(cache_write_1h_tokens), 0),
            COALESCE(SUM(reasoning_tokens), 0),
            COALESCE(SUM(total_tokens), 0),
            COALESCE(SUM(COALESCE(estimated_cost_usd, 0)), 0),
            SUM(CASE WHEN pricing_status = 'unpriced' THEN 1 ELSE 0 END),
            SUM(CASE WHEN attribution = 'unattributed' THEN 1 ELSE 0 END)
          FROM usage_events
          WHERE timestamp_ms < ?
          GROUP BY day, harness, machine, project, model
          ON CONFLICT(day, harness, machine, project, model) DO UPDATE SET
            event_count = daily_rollups.event_count + excluded.event_count,
            input_tokens = daily_rollups.input_tokens + excluded.input_tokens,
            output_tokens = daily_rollups.output_tokens + excluded.output_tokens,
            cache_read_tokens = daily_rollups.cache_read_tokens + excluded.cache_read_tokens,
            cache_write_5m_tokens = daily_rollups.cache_write_5m_tokens + excluded.cache_write_5m_tokens,
            cache_write_1h_tokens = daily_rollups.cache_write_1h_tokens + excluded.cache_write_1h_tokens,
            reasoning_tokens = daily_rollups.reasoning_tokens + excluded.reasoning_tokens,
            total_tokens = daily_rollups.total_tokens + excluded.total_tokens,
            estimated_cost_usd = daily_rollups.estimated_cost_usd + excluded.estimated_cost_usd,
            unpriced_events = daily_rollups.unpriced_events + excluded.unpriced_events,
            unattributed_events = daily_rollups.unattributed_events + excluded.unattributed_events
        `)
        .run(cutoffMs);

      this.db.prepare("DELETE FROM usage_events WHERE timestamp_ms < ?").run(cutoffMs);
      this.db.exec("COMMIT");

      return {
        eventsCompacted,
        rollupBucketsUpdated: Number(rollupRes.changes),
        cutoffIso,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  queryDailyRollups(opts: { sinceDay?: string; untilDay?: string } = {}): DailyRollupRow[] {
    const conds: string[] = [];
    const params: string[] = [];
    if (opts.sinceDay) {
      conds.push("day >= ?");
      params.push(opts.sinceDay);
    }
    if (opts.untilDay) {
      conds.push("day <= ?");
      params.push(opts.untilDay);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`
        SELECT
          day, harness, machine, project, model,
          event_count, input_tokens, output_tokens, cache_read_tokens,
          cache_write_5m_tokens, cache_write_1h_tokens, reasoning_tokens,
          total_tokens, estimated_cost_usd, unpriced_events, unattributed_events
        FROM daily_rollups
        ${where}
        ORDER BY day ASC, project ASC, model ASC
      `)
      .all(...params) as Array<{
      day: string;
      harness: string;
      machine: string;
      project: string;
      model: string;
      event_count: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_5m_tokens: number;
      cache_write_1h_tokens: number;
      reasoning_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number;
      unpriced_events: number;
      unattributed_events: number;
    }>;

    return rows.map((r) => ({
      day: r.day,
      harness: r.harness,
      machine: r.machine,
      project: r.project,
      model: r.model,
      eventCount: Number(r.event_count),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWrite5mTokens: Number(r.cache_write_5m_tokens),
      cacheWrite1hTokens: Number(r.cache_write_1h_tokens),
      reasoningTokens: Number(r.reasoning_tokens),
      totalTokens: Number(r.total_tokens),
      estimatedCostUsd: Math.round(Number(r.estimated_cost_usd) * 1e6) / 1e6,
      unpricedEvents: Number(r.unpriced_events),
      unattributedEvents: Number(r.unattributed_events),
    }));
  }

  exportBackup(now: Date = new Date()): StoreBackup {
    return {
      schemaVersion: 1,
      exportedAt: now.toISOString(),
      events: this.queryEvents(),
      dailyRollups: this.queryDailyRollups(),
    };
  }

  restoreBackup(backup: StoreBackup): { eventsUpserted: number; rollupsUpserted: number } {
    const { insertedOrUpdated } = this.upsertEvents(backup.events);
    let rollupsUpserted = 0;

    if (backup.dailyRollups.length > 0) {
      const stmt = this.db.prepare(`
        INSERT INTO daily_rollups (
          day, harness, machine, project, model,
          event_count, input_tokens, output_tokens, cache_read_tokens,
          cache_write_5m_tokens, cache_write_1h_tokens, reasoning_tokens,
          total_tokens, estimated_cost_usd, unpriced_events, unattributed_events
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(day, harness, machine, project, model) DO UPDATE SET
          event_count = MAX(daily_rollups.event_count, excluded.event_count),
          input_tokens = MAX(daily_rollups.input_tokens, excluded.input_tokens),
          output_tokens = MAX(daily_rollups.output_tokens, excluded.output_tokens),
          cache_read_tokens = MAX(daily_rollups.cache_read_tokens, excluded.cache_read_tokens),
          cache_write_5m_tokens = MAX(daily_rollups.cache_write_5m_tokens, excluded.cache_write_5m_tokens),
          cache_write_1h_tokens = MAX(daily_rollups.cache_write_1h_tokens, excluded.cache_write_1h_tokens),
          reasoning_tokens = MAX(daily_rollups.reasoning_tokens, excluded.reasoning_tokens),
          total_tokens = MAX(daily_rollups.total_tokens, excluded.total_tokens),
          estimated_cost_usd = MAX(daily_rollups.estimated_cost_usd, excluded.estimated_cost_usd),
          unpriced_events = MAX(daily_rollups.unpriced_events, excluded.unpriced_events),
          unattributed_events = MAX(daily_rollups.unattributed_events, excluded.unattributed_events)
      `);

      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const r of backup.dailyRollups) {
          const res = stmt.run(
            r.day,
            r.harness,
            r.machine,
            r.project,
            r.model,
            r.eventCount,
            r.inputTokens,
            r.outputTokens,
            r.cacheReadTokens,
            r.cacheWrite5mTokens,
            r.cacheWrite1hTokens,
            r.reasoningTokens,
            r.totalTokens,
            r.estimatedCostUsd,
            r.unpricedEvents,
            r.unattributedEvents,
          );
          if (Number(res.changes) > 0) rollupsUpserted++;
        }
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }

    return { eventsUpserted: insertedOrUpdated, rollupsUpserted };
  }
}

export function writeBudgetStateSnapshot(
  snapshotPath: string,
  snapshot: BudgetStateSnapshot,
): void {
  const validated = BudgetStateSnapshotSchema.parse(snapshot);
  mkdirSync(dirname(snapshotPath), { recursive: true });
  const tmpPath = `${snapshotPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  renameSync(tmpPath, snapshotPath);
}
