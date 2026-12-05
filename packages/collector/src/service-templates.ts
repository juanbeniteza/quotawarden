export interface ServiceTemplateOptions {
  commandPath?: string;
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

export function renderLaunchdPlist(opts: ServiceTemplateOptions = {}): string {
  const bin = opts.commandPath ?? "/usr/local/bin/quotawarden";
  const args = [bin, "collector", "run", "--interval", opts.interval ?? "30s"];
  if (opts.hubUrl) {
    args.push("--hub", opts.hubUrl);
  }
  const argXml = args.map((a) => `      <string>${a}</string>`).join("\n");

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
      <key>QUOTAWARDEN_TOKEN</key>
      <string>REPLACE_WITH_COLLECTOR_TOKEN</string>
    </dict>
  </dict>
</plist>
`;
}
