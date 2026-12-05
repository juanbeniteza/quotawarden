export interface ServiceTemplateOptions {
  commandPath?: string;
  /** Directory containing the `node` binary (important for macOS launchd with Homebrew/nvm/fnm). */
  nodeBinDir?: string;
  hubUrl?: string;
  tokenEnvVar?: string;
  interval?: string;
}

export function renderSystemdUnit(opts: ServiceTemplateOptions = {}): string {
  const bin = opts.commandPath ?? "quotawarden";
  const args = ["collector", "run", "--interval", opts.interval ?? "30s"];
  if (opts.hubUrl) {
    args.push("--hub", opts.hubUrl);
  }
  const tokenEnv = opts.tokenEnvVar ?? "QUOTAWARDEN_TOKEN";

  return `[Unit]
Description=QuotaWarden Usage Collector
After=network-online.target

[Service]
Type=simple
ExecStart=${bin} ${args.join(" ")}
Restart=always
RestartSec=5
# Set ${tokenEnv} in ~/.config/quotawarden/collector.env (chmod 600)
EnvironmentFile=-%h/.config/quotawarden/collector.env

[Install]
WantedBy=default.target
`;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function renderLaunchdPlist(opts: ServiceTemplateOptions = {}): string {
  const bin = opts.commandPath ?? "/opt/homebrew/bin/quotawarden";
  const args = [bin, "collector", "run", "--interval", opts.interval ?? "30s"];
  if (opts.hubUrl) {
    args.push("--hub", opts.hubUrl);
  }
  const argXml = args.map((a) => `      <string>${xmlEscape(a)}</string>`).join("\n");

  // launchd runs with a minimal PATH that omits Homebrew (/opt/homebrew/bin),
  // nvm/fnm/volta, and ~/.local/bin. Include them so `#!/usr/bin/env node` resolves cleanly.
  const pathParts = [
    ...(opts.nodeBinDir ? [opts.nodeBinDir] : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const dedupedPath = Array.from(new Set(pathParts)).join(":");

  const tokenBlock = opts.hubUrl
    ? `      <key>QUOTAWARDEN_TOKEN</key>
      <string>REPLACE_WITH_COLLECTOR_TOKEN</string>\n`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>dev.quotawarden.collector</string>
    <key>ProgramArguments</key>
    <array>
${argXml}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key>
      <string>${xmlEscape(dedupedPath)}</string>
${tokenBlock}    </dict>
    <key>StandardOutPath</key>
    <string>/tmp/quotawarden-collector.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/quotawarden-collector.log</string>
  </dict>
</plist>
`;
}
