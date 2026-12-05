import {
  DEFAULT_PRIVACY_CONFIG,
  type HarnessAdapter,
  type PriceCatalog,
  type TokenCounts,
  UsageEventSchema,
} from "@quotawarden/core";
import { describe, expect, it } from "vitest";

export interface AdapterFixtureCase {
  name: string;
  content: string;
  isSubagent?: boolean;
  expectedEventCount: number;
  expectedTokens: Partial<TokenCounts>;
  expectedVersion?: string | null;
  /** Strings present in the raw fixture (prompts, secrets, raw paths/branches) that MUST NEVER appear in parsed events. */
  forbiddenSubstrings: string[];
}

export function runAdapterConformanceSuite(
  adapter: HarnessAdapter,
  prices: PriceCatalog,
  fixtures: readonly AdapterFixtureCase[],
): void {
  describe(`${adapter.displayName} (${adapter.id}) conformance suite`, () => {
    for (const fixture of fixtures) {
      describe(`fixture: ${fixture.name}`, () => {
        const rawMachine = "raw-secret-hostname.internal";

        it("emits strictly valid UsageEvents and reconciles token sums", () => {
          const result = adapter.parseContent(fixture.content, {
            machineRaw: rawMachine,
            privacy: DEFAULT_PRIVACY_CONFIG,
            prices,
            isSubagent: fixture.isSubagent ?? false,
          });

          expect(result.events).toHaveLength(fixture.expectedEventCount);
          if (fixture.expectedVersion !== undefined) {
            expect(result.detectedVersion).toBe(fixture.expectedVersion);
          }

          const totals: TokenCounts = {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
            reasoning: 0,
          };

          for (const ev of result.events) {
            expect(() => UsageEventSchema.parse(ev)).not.toThrow();
            expect(ev.harness).toBe(adapter.id);
            totals.input += ev.tokens.input;
            totals.output += ev.tokens.output;
            totals.cacheRead += ev.tokens.cacheRead;
            totals.cacheWrite5m += ev.tokens.cacheWrite5m;
            totals.cacheWrite1h += ev.tokens.cacheWrite1h;
            totals.reasoning += ev.tokens.reasoning;
          }

          for (const [key, expectedValue] of Object.entries(fixture.expectedTokens)) {
            expect(totals[key as keyof TokenCounts]).toBe(expectedValue);
          }
        });

        it("is deterministic and idempotent across repeated parses", () => {
          const ctx = {
            machineRaw: rawMachine,
            privacy: DEFAULT_PRIVACY_CONFIG,
            prices,
            isSubagent: fixture.isSubagent ?? false,
          };
          const first = adapter.parseContent(fixture.content, ctx);
          const second = adapter.parseContent(fixture.content, ctx);
          expect(second.events).toEqual(first.events);
        });

        it("never leaks prompt text, response text, raw hostnames, paths, or branches", () => {
          const result = adapter.parseContent(fixture.content, {
            machineRaw: rawMachine,
            privacy: DEFAULT_PRIVACY_CONFIG,
            prices,
            isSubagent: fixture.isSubagent ?? false,
          });
          const serialized = JSON.stringify(result.events);
          expect(serialized).not.toContain(rawMachine);
          for (const forbidden of fixture.forbiddenSubstrings) {
            expect(serialized).not.toContain(forbidden);
          }
        });
      });
    }
  });
}
