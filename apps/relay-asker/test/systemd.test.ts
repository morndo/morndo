import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("the timer matches both Berlin windows to the minute", () => {
  const timer = readFileSync(new URL("../morndo-relay-asker.timer", import.meta.url), "utf8");
  expect(timer.match(/^OnCalendar=.*$/gm)).toEqual([
    "OnCalendar=*-*-* 07:30..59:00 Europe/Berlin",
    "OnCalendar=*-*-* 08..10:*:00 Europe/Berlin",
    "OnCalendar=*-*-* 11:00..29:00 Europe/Berlin",
    "OnCalendar=*-*-* 15..18:*:00 Europe/Berlin",
  ]);
});

test("the unit protects the host and limits process privileges", () => {
  const unit = readFileSync(new URL("../morndo-relay-asker.service", import.meta.url), "utf8");
  expect(unit.split("\n")).toEqual(expect.arrayContaining([
    "ProtectKernelTunables=yes", "ProtectKernelModules=yes", "ProtectKernelLogs=yes",
    "ProtectControlGroups=yes", "ProtectClock=yes", "ProtectHostname=yes", "ProtectProc=invisible",
    "RestrictNamespaces=yes", "RestrictSUIDSGID=yes", "RestrictRealtime=yes",
    "LockPersonality=yes", "SystemCallArchitectures=native", "RemoveIPC=yes",
  ]));
});
