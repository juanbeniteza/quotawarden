import type { BudgetDecision, BudgetStatus } from "@quotawarden/core";

export interface BudgetAlert {
  budgetName: string;
  previousStatus: BudgetStatus;
  status: BudgetStatus;
  window: BudgetDecision["window"];
  unit: BudgetDecision["unit"];
  current: number;
  limit: number;
  ratio: number;
  reason: string;
  timestamp: string;
}

export type FetchFn = typeof globalThis.fetch;

export interface AlertSink {
  readonly id: string;
  send(alert: BudgetAlert): Promise<void>;
}

export interface WebhookSinkConfig {
  id?: string;
  url: string;
  headers?: Record<string, string>;
  fetchImpl?: FetchFn;
}

export class WebhookSink implements AlertSink {
  readonly id: string;
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: FetchFn;

  constructor(config: WebhookSinkConfig) {
    this.id = config.id ?? "webhook";
    this.url = config.url;
    this.headers = config.headers ?? {};
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  async send(alert: BudgetAlert): Promise<void> {
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...this.headers,
      },
      body: JSON.stringify({
        source: "quotawarden",
        ...alert,
      }),
    });
    if (!res.ok) {
      throw new Error(`Webhook sink returned HTTP ${res.status}`);
    }
  }
}

export interface NtfySinkConfig {
  id?: string;
  topicUrl: string;
  token?: string;
  fetchImpl?: FetchFn;
}

export class NtfySink implements AlertSink {
  readonly id: string;
  private readonly topicUrl: string;
  private readonly token?: string;
  private readonly fetchImpl: FetchFn;

  constructor(config: NtfySinkConfig) {
    this.id = config.id ?? "ntfy";
    this.topicUrl = config.topicUrl;
    this.token = config.token;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  async send(alert: BudgetAlert): Promise<void> {
    const priority = alert.status === "block" ? "5" : alert.status === "warn" ? "4" : "3";
    const tags =
      alert.status === "block"
        ? "rotating_light"
        : alert.status === "warn"
          ? "warning"
          : "white_check_mark";
    const headers: Record<string, string> = {
      Title: `QuotaWarden ${alert.status.toUpperCase()}: ${alert.budgetName}`,
      Priority: priority,
      Tags: tags,
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const res = await this.fetchImpl(this.topicUrl, {
      method: "POST",
      headers,
      body: alert.reason,
    });
    if (!res.ok) {
      throw new Error(`ntfy sink returned HTTP ${res.status}`);
    }
  }
}

export interface TelegramSinkConfig {
  id?: string;
  botToken: string;
  chatId: string;
  apiBaseUrl?: string;
  fetchImpl?: FetchFn;
}

export class TelegramSink implements AlertSink {
  readonly id: string;
  private readonly url: string;
  private readonly chatId: string;
  private readonly fetchImpl: FetchFn;

  constructor(config: TelegramSinkConfig) {
    this.id = config.id ?? "telegram";
    const base = (config.apiBaseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.url = `${base}/bot${config.botToken}/sendMessage`;
    this.chatId = config.chatId;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  async send(alert: BudgetAlert): Promise<void> {
    const icon = alert.status === "block" ? "[BLOCK]" : alert.status === "warn" ? "[WARN]" : "[OK]";
    const text = `${icon} QuotaWarden: ${alert.budgetName}\n${alert.reason}`;
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: this.chatId,
        text,
      }),
    });
    if (!res.ok) {
      throw new Error(`Telegram sink returned HTTP ${res.status}`);
    }
  }
}

const SEVERITY: Record<BudgetStatus, number> = {
  allow: 0,
  warn: 1,
  block: 2,
};

export interface DispatchResult {
  alertsTriggered: number;
  deliveries: Array<{ sinkId: string; budgetName: string; ok: boolean; error?: string }>;
}

export interface AlertDispatcherOptions {
  sinks: readonly AlertSink[];
  cooldownMs?: number;
  notifyRecovery?: boolean;
}

export class AlertDispatcher {
  private readonly sinks: readonly AlertSink[];
  private readonly cooldownMs: number;
  private readonly notifyRecovery: boolean;
  private readonly lastStatus = new Map<string, BudgetStatus>();
  private readonly lastSentAt = new Map<string, number>();

  constructor(options: AlertDispatcherOptions) {
    this.sinks = options.sinks;
    this.cooldownMs = options.cooldownMs ?? 30 * 60 * 1000;
    this.notifyRecovery = options.notifyRecovery ?? false;
  }

  async processDecisions(
    decisions: readonly BudgetDecision[],
    now: Date = new Date(),
  ): Promise<DispatchResult> {
    const nowMs = now.getTime();
    const alerts: BudgetAlert[] = [];

    for (const d of decisions) {
      const prev = this.lastStatus.get(d.budgetName) ?? "allow";
      this.lastStatus.set(d.budgetName, d.status);

      const escalated = SEVERITY[d.status] > SEVERITY[prev];
      const recovered = this.notifyRecovery && SEVERITY[d.status] < SEVERITY[prev];
      const sameBadState = d.status !== "allow" && d.status === prev;

      if (!escalated && !recovered && !sameBadState) {
        continue;
      }

      // Apply cooldown on repeated non-escalating alerts
      const lastSent = this.lastSentAt.get(d.budgetName) ?? 0;
      if (!escalated && !recovered && nowMs - lastSent < this.cooldownMs) {
        continue;
      }

      // Skip initial same-state check if we already sent recently and didn't escalate
      if (sameBadState && nowMs - lastSent < this.cooldownMs) {
        continue;
      }

      const reason =
        d.reason ??
        (d.status === "allow"
          ? `Budget '${d.budgetName}' (${d.window}) recovered to ALLOW (${Math.round(d.ratio * 100)}%).`
          : `Budget '${d.budgetName}' (${d.window}) is ${d.status.toUpperCase()} (${d.current}/${d.limit} ${d.unit}).`);

      alerts.push({
        budgetName: d.budgetName,
        previousStatus: prev,
        status: d.status,
        window: d.window,
        unit: d.unit,
        current: d.current,
        limit: d.limit,
        ratio: d.ratio,
        reason,
        timestamp: now.toISOString(),
      });
      this.lastSentAt.set(d.budgetName, nowMs);
    }

    const deliveries: DispatchResult["deliveries"] = [];
    for (const alert of alerts) {
      for (const sink of this.sinks) {
        try {
          await sink.send(alert);
          deliveries.push({ sinkId: sink.id, budgetName: alert.budgetName, ok: true });
        } catch (err) {
          deliveries.push({
            sinkId: sink.id,
            budgetName: alert.budgetName,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return {
      alertsTriggered: alerts.length,
      deliveries,
    };
  }
}
