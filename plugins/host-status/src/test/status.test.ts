import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePosix, parseWindows, pickServices } from "../status.js";

test("Darwin host status converts APFS disk and vm_stat pages to bytes and preserves stopped services", () => {
  const status = parsePosix(`OS:Darwin
UP:12:00 up 4 days
DISK:/dev/disk3 1000 600 400 60% /
MEM_TOTAL:16384
VMSTAT:Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free: 2.
Pages inactive: 3.
Pages speculative: 1.
SERVICES:
PID Status Label
123 0 com.example.apollo
- 1 com.example.hindsight`);
  assert.equal(status.diskTotalBytes, 1024000);
  assert.equal(status.diskFreeBytes, 409600);
  assert.equal(status.memoryAvailableBytes, 98304);
  assert.equal(status.uptime, "4 days");
  assert.deepEqual(status.services, [
    { name: "com.example.apollo", running: true },
    { name: "com.example.hindsight", running: false },
  ]);
});

test("Linux host status includes first systemd service and MemAvailable instead of page size", () => {
  const status = parsePosix(`OS:Linux
UP: up 1 day
DISK:/dev/sda1 1000 600 400 60% /
MEM_TOTAL:
VMSTAT:MemTotal: 1000 kB
MemAvailable: 240 kB
SERVICES:
first.service loaded active running
second.service loaded active running`);
  assert.equal(status.memoryTotalBytes, 1024000);
  assert.equal(status.memoryAvailableBytes, 245760);
  assert.deepEqual(status.services.map((s) => s.name), ["first.service", "second.service"]);
});

test("Windows host status preserves bounded service health and byte values", () => {
  const status = parseWindows(JSON.stringify({ os: "Windows", uptime: "600 s", memoryTotalBytes: 4096,
    memoryAvailableBytes: 2048, diskTotalBytes: 8192, diskFreeBytes: 1024, services: [{ name: "Taursus", running: true }] }));
  assert.equal(status.diskFreeBytes, 1024);
  assert.equal(status.memoryAvailableBytes, 2048);
  assert.equal(status.services[0]?.running, true);
});

test("services setting: listed names in order, substring and case-insensitive; missing ones show as not running; empty shows all", () => {
  const all = [{ name: "com.example.web", running: true }, { name: "nginx.service", running: true }, { name: "Spooler", running: true }];
  assert.deepEqual(pickServices(all, undefined), all);
  assert.deepEqual(pickServices(all, []), all);
  assert.deepEqual(pickServices(all, ["spooler", "example.web", "missing-daemon", 7, " "]), [
    { name: "Spooler", running: true },
    { name: "com.example.web", running: true },
    { name: "missing-daemon", running: false },
  ]);
});