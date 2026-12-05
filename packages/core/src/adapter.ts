import type { PriceCatalog } from "./pricing.js";
import type { PrivacyConfig } from "./privacy.js";
import type { UsageEvent } from "./schema.js";

export interface DiscoveredLogFile {
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  isSubagent: boolean;
}

export interface DiscoverOptions {
  rootDir?: string;
}

export interface ParseContext {
  machineRaw: string;
  privacy: PrivacyConfig;
  prices: PriceCatalog;
  filePath?: string;
  isSubagent?: boolean;
}

export interface ParseResult {
  events: UsageEvent[];
  skippedLines: number;
  detectedVersion: string | null;
}

export interface HarnessAdapter {
  readonly id: string;
  readonly displayName: string;
  discover(options?: DiscoverOptions): Promise<DiscoveredLogFile[]>;
  parseContent(content: string, context: ParseContext): ParseResult;
}
