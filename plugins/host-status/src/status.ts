import type { Runner } from "@apollo/plugin-sdk";

export interface HostStatus {
  os: string;
  uptime: string;
  memoryTotalBytes: number | null;
  memoryAvailableBytes: number | null;
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  services: { name: string; running: boolean }[];
  ollama: { name: string; sizeBytes: number | null; expiresAt: string | null }[];
}

const POSIX = `printf 'OS:'; uname -s
printf 'UP:'; uptime
printf 'DISK:'; df -kP . | tail -n 1
printf 'MEM_TOTAL:'; (sysctl -n hw.memsize 2>/dev/null || true)
printf 'VMSTAT:'; (vm_stat 2>/dev/null || cat /proc/meminfo 2>/dev/null || true)
printf '\\nSERVICES:\\n'; if command -v launchctl >/dev/null 2>&1; then launchctl list; elif command -v systemctl >/dev/null 2>&1; then systemctl --user --no-pager --plain --type=service --state=running list-units; fi`;

const WINDOWS = `$ErrorActionPreference='Stop'
$os=Get-CimInstance Win32_OperatingSystem
$drive=Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'"
$services=@(Get-Service | Where-Object Status -eq 'Running' | Select-Object -First 60 | ForEach-Object { @{name=$_.Name;running=$true} })
$up=New-TimeSpan -Start $os.LastBootUpTime -End (Get-Date)
$upText=if($up.Days -gt 0){"$($up.Days)d $($up.Hours)h"} elseif($up.Hours -gt 0){"$($up.Hours)h $($up.Minutes)m"} else {"$($up.Minutes)m"}
[pscustomobject]@{os='Windows';uptime=$upText;memoryTotalBytes=[double]$os.TotalVisibleMemorySize*1024;memoryAvailableBytes=[double]$os.FreePhysicalMemory*1024;diskTotalBytes=[double]$drive.Size;diskFreeBytes=[double]$drive.FreeSpace;services=$services}|ConvertTo-Json -Compress -Depth 3`;

const number = (text: string | undefined): number | null => {
  if (!text?.trim()) return null;
  const n = Number(text.replaceAll(",", ""));
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const marker = (text: string, key: string, next: string): string => {
  const start = text.indexOf(key);
  if (start < 0) return "";
  const end = text.indexOf(next, start + key.length);
  return text.slice(start + key.length, end < 0 ? undefined : end).trim();
};

export function parsePosix(text: string): HostStatus {
  const disk = marker(text, "DISK:", "MEM_TOTAL:").split(/\s+/);
  const vm = marker(text, "VMSTAT:", "SERVICES:");
  const total = number(marker(text, "MEM_TOTAL:", "VMSTAT:").split(/\s+/)[0]);
  const page = number(/page size of (\d+) bytes/.exec(vm)?.[1]);
  const free = number(/Pages free:\s*([\d.]+)/.exec(vm)?.[1]);
  const inactive = number(/Pages inactive:\s*([\d.]+)/.exec(vm)?.[1]);
  const speculative = number(/Pages speculative:\s*([\d.]+)/.exec(vm)?.[1]);
  const linuxTotal = number(/MemTotal:\s*(\d+) kB/.exec(vm)?.[1]);
  const linuxFree = number(/MemAvailable:\s*(\d+) kB/.exec(vm)?.[1]);
  const services = marker(text, "SERVICES:", "\0").split("\n").filter((line) => line.trim() !== "PID Status Label").slice(0, 100).flatMap((line) => {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 3 || !fields[2] || fields[2] === "Label") return [];
    if (/^\d+$/.test(fields[0]!) || fields[0] === "-") return [{ name: fields.slice(2).join(" ").slice(0, 100), running: fields[0] !== "-" }];
    return fields[0]?.endsWith(".service") ? [{ name: fields[0].slice(0, 100), running: true }] : [];
  }).slice(0, 60);
  const up = marker(text, "UP:", "DISK:").split("\n")[0]?.trim() ?? "";
  const diskTotal = number(disk[1]), diskFree = number(disk[3]);
  return {
    os: marker(text, "OS:", "UP:").split("\n")[0] || "Unknown",
    uptime: /\bup\s+([^,]+)/.exec(up)?.[1] ?? (up || "Unknown"),
    diskTotalBytes: disk.length >= 4 && diskTotal !== null ? diskTotal * 1024 : null,
    diskFreeBytes: disk.length >= 4 && diskFree !== null ? diskFree * 1024 : null,
    memoryTotalBytes: total ?? (linuxTotal === null ? null : linuxTotal * 1024),
    memoryAvailableBytes: page !== null && free !== null ? (free + (inactive ?? 0) + (speculative ?? 0)) * page : (linuxFree === null ? null : linuxFree * 1024),
    services, ollama: [],
  };
}

export function parseWindows(text: string): HostStatus {
  const v: unknown = JSON.parse(text);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("invalid Windows host status");
  const status = v as Record<string, unknown>;
  if (status.os !== "Windows" || !Array.isArray(status.services)) throw new Error("invalid Windows host status");
  return {
    os: "Windows", uptime: String(status.uptime ?? "Unknown"),
    memoryTotalBytes: typeof status.memoryTotalBytes === "number" ? status.memoryTotalBytes : null,
    memoryAvailableBytes: typeof status.memoryAvailableBytes === "number" ? status.memoryAvailableBytes : null,
    diskTotalBytes: typeof status.diskTotalBytes === "number" ? status.diskTotalBytes : null,
    diskFreeBytes: typeof status.diskFreeBytes === "number" ? status.diskFreeBytes : null,
    services: status.services.slice(0, 60).flatMap((s: unknown) => s && typeof s === "object" && !Array.isArray(s) && typeof (s as Record<string, unknown>).name === "string"
      ? [{ name: String((s as Record<string, unknown>).name).slice(0, 100), running: (s as Record<string, unknown>).running === true }] : []),
    ollama: [],
  };
}

/** Ollama's own default address on the probed machine (setting `ollamaUrl` overrides it). */
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";

/**
 * The services to show (setting `services`): each listed name matches a running service whose name equals it or contains
 * it, case-insensitively, in the listed order; a listed name with no match shows as not running. Unset or empty: all.
 */
export function pickServices(all: HostStatus["services"], wanted: unknown): HostStatus["services"] {
  const names = Array.isArray(wanted) ? wanted.filter((w): w is string => typeof w === "string" && w.trim() !== "").map((w) => w.trim()) : [];
  if (names.length === 0) return all;
  return names.slice(0, 60).flatMap((name) => {
    const n = name.toLowerCase();
    const hits = all.filter((s) => s.name.toLowerCase() === n || s.name.toLowerCase().includes(n));
    return hits.length ? hits : [{ name, running: false }];
  });
}

/** Only an http(s) loopback-or-host URL with no quotes or spaces may reach the probe's command line. */
function ollamaBase(url: string | undefined): string {
  if (!url || !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol) || /['"`\s$;&|<>]/.test(url)) return DEFAULT_OLLAMA_URL;
  return url.replace(/\/+$/, "");
}

export async function readHostStatus(runner: Runner, shell: "sh" | "powershell" | "cmd", ollamaUrl?: string): Promise<HostStatus> {
  const windows = shell !== "sh";
  const probe = windows ? WINDOWS : POSIX;
  const result = await runner.exec(shell === "cmd"
    ? `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(probe, "utf16le").toString("base64")}` : probe,
    { timeoutMs: 15_000, maxOutputBytes: 64 * 1024 });
  if (result.exitCode !== 0 || result.truncated || result.timedOut) throw new Error("host status probe failed");
  const status = windows ? parseWindows(result.stdout) : parsePosix(result.stdout);
  const ps = `${ollamaBase(ollamaUrl)}/api/ps`;
  const modelCommand = windows
    ? `try {(Invoke-RestMethod -Uri '${ps}' -TimeoutSec 2)|ConvertTo-Json -Compress -Depth 4} catch {'{}'}`
    : `curl -fsS --max-time 2 '${ps}' 2>/dev/null || true`;
  const models = await runner.exec(shell === "cmd"
    ? `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(modelCommand, "utf16le").toString("base64")}` : modelCommand,
    { timeoutMs: 4_000, maxOutputBytes: 16 * 1024 }).catch(() => null);
  if (models?.stdout && !models.truncated) {
    try {
      const data: unknown = JSON.parse(models.stdout);
      if (data && typeof data === "object" && !Array.isArray(data) && Array.isArray((data as Record<string, unknown>).models)) {
        status.ollama = ((data as Record<string, unknown>).models as unknown[]).slice(0, 32).flatMap((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return [];
          const m = item as Record<string, unknown>;
          return typeof m.name === "string" ? [{ name: m.name.slice(0, 150), sizeBytes: typeof m.size === "number" ? m.size : null,
            expiresAt: typeof m.expires_at === "string" ? m.expires_at : null }] : [];
        });
      }
    } catch { /* Ollama is optional on a generic connection. */ }
  }
  return status;
}
