/**
 * Preflight for the real-VoiceOver rig — run before the suite (CI step) and
 * after any macOS update (TCC grants are per-binary and reset on upgrades).
 * Verifies each permission/control surface with an actionable message; no
 * app secrets required.
 *
 * Starts with machine self-healing: kill any wedged VoiceOver instance and
 * wake the display (observed live: a 15-run soak failed 15/15 with
 * "VoiceOver unable to move" after the rig sat overnight — stale VO/session
 * state, not code). The navigation round-trip runs with Safari frontmost on
 * a content page: moving across an empty desktop can legitimately fail.
 *
 *   Usage: tsx tools/a11y-judge/vo/doctor.ts
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMoveNotHandled, waitForFirstMove } from "./firstMove";
import { SafariHost } from "./safari";

interface Check {
  name: string;
  hint: string;
  run: () => Promise<void>;
}

const safari = new SafariHost();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DOCTOR_PAGE = "data:text/html,<h1>a11y doctor</h1><p>probe one</p><p>probe two</p><a href='%23'>probe link</a>";

/** Best-effort machine self-healing before any check runs. */
function selfHeal(): void {
  try {
    execFileSync("pkill", ["-x", "VoiceOver"], { stdio: "pipe" });
    console.log("[a11y:vo:doctor] killed a running VoiceOver instance (fresh start)");
  } catch {
    /* not running — fine */
  }
  try {
    // Simulate user activity so a slept/dimmed display wakes for the session.
    execFileSync("caffeinate", ["-u", "-t", "2"], { stdio: "pipe" });
  } catch {
    /* best-effort */
  }
}

/** Run a command and return its output, or the reason it failed. Never throws. */
function probe(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 30_000 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.error) return `error: ${result.error.message}`;
  return `exit ${result.status}${output ? `: ${output.slice(0, 600)}` : ""}`;
}

/**
 * Guidepup reports a missing plist, a missing disk image, a failed mount and a
 * refused write with one message, "Failed to mount Guidepup preferences". Walk
 * the same steps it takes and say which one fails for THIS process: macOS grants
 * file access per program, so Terminal and the runner can differ.
 */
function explainGuidepupMount(): void {
  const say = (line: string) => console.error(`   · ${line}`);
  try {
    const home = os.homedir();
    const darwin = os.release().split(".", 1)[0];
    say(
      `macOS kernel ${os.release()}, user ${os.userInfo().username}, parent ${probe("ps", ["-o", "comm=", "-p", String(process.ppid)])}`
    );

    const group = path.join(home, "Library/Group Containers/group.com.apple.VoiceOver/Library/Preferences");
    const prefs = fs.existsSync(group) ? group : path.join(home, "Library/Preferences");
    const plist = path.join(prefs, "com.apple.VoiceOver4.local.plist");
    say(`preferences folder: ${prefs}`);
    say(`local plist visible: ${fs.existsSync(plist)}`);
    say(`list folder: ${probe("ls", ["-la", prefs])}`);
    say(
      `read plist: ${probe("/usr/libexec/PlistBuddy", ["-c", "Print :SCRCUserDefaultsAlwaysUsePortableIDs", plist])}`
    );
    try {
      fs.accessSync(prefs, fs.constants.W_OK);
      say("folder writable: true");
    } catch (e) {
      say(`folder writable: false (${e instanceof Error ? e.message : e})`);
    }

    const cache = process.env.GUIDEPUP_SCREEN_READERS_PATH ?? path.join(home, "Library/Caches/guidepup");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "node_modules/@guidepup/guidepup/manifest.json"), "utf8")
    ) as { screenReaders: { id: string; assets: { platformVersion: string; version: string; asset: string }[] }[] };
    const asset = manifest.screenReaders
      .find((r) => r.id === "voiceover")
      ?.assets.find((a) => a.platformVersion === darwin);
    if (!asset) {
      say(`the pinned Guidepup has no VoiceOver settings for kernel ${darwin}`);
      return;
    }
    const dmg = path.join(cache, "voiceover", asset.platformVersion, asset.version, asset.asset);
    say(`disk image expected at: ${dmg}`);
    say(`disk image present: ${fs.existsSync(dmg)}`);
    say(`cached images: ${probe("find", [cache, "-name", "*.dmg*"])}`);
    if (!fs.existsSync(dmg)) return;

    const mount = "/Volumes/GuidepupVoiceOverPreferences";
    say(`mount point before: ${probe("ls", ["-la", mount])}`);
    say(`detach: ${probe("/usr/bin/hdiutil", ["detach", mount])}`);
    say(`attach: ${probe("/usr/bin/hdiutil", ["attach", dmg, "-mountpoint", mount, "-shadow"])}`);
    say(`detach again: ${probe("/usr/bin/hdiutil", ["detach", mount])}`);
  } catch (e) {
    say(`diagnosis stopped: ${e instanceof Error ? e.message : e}`);
  }
}

/** Send one AppleScript command to VoiceOver and return its reply or its error. */
function askVoiceOver(command: string): string {
  return probe("/usr/bin/osascript", [
    "-e",
    `with timeout of 5 seconds\ntell application "VoiceOver" to ${command}\nend timeout`
  ]);
}

/**
 * VoiceOver runs but refuses to move. Report what it can still do and what is
 * in front of it, then start it the way Guidepup did before 0.37 and try again.
 * Call this before stop(), while Guidepup's VoiceOver settings are mounted.
 */
async function explainRefusedMove(): Promise<void> {
  const say = (line: string) => console.error(`   · ${line}`);
  const describe = (label: string) => {
    say(`${label}: VoiceOver process ${probe("pgrep", ["-lx", "VoiceOver"])}`);
    say(`${label}: last phrase ${askVoiceOver("get content of last phrase")}`);
    say(`${label}: text under cursor ${askVoiceOver("get text under cursor of vo cursor")}`);
    say(`${label}: move right ${askVoiceOver("tell vo cursor to move right")}`);
  };
  say(`macOS ${probe("sw_vers", ["-productVersion"])}, build ${probe("sw_vers", ["-buildVersion"])}`);
  say(`app in front: ${probe("/bin/sh", ["-c", 'lsappinfo info -only name "$(lsappinfo front)"'])}`);
  say(
    `system dialogs: ${probe("pgrep", ["-l", "UserNotificationCenter|universalAccessAuthWarn|CoreServicesUIAgent|SecurityAgent"])}`
  );
  describe("current start");

  probe("pkill", ["-x", "VoiceOver"]);
  await sleep(2_000);
  say(`VoiceOverStarter: ${probe("/System/Library/CoreServices/VoiceOver.app/Contents/MacOS/VoiceOverStarter", [])}`);
  await sleep(12_000);
  describe("old start");
}

const checks: Check[] = [
  {
    name: "macOS host",
    hint: "real VoiceOver only exists on macOS — this runner must be the Mac (labels: self-hosted, macOS, voiceover)",
    run: async () => {
      if (process.platform !== "darwin") throw new Error(`platform is ${process.platform}`);
    }
  },
  {
    name: "Console session unlocked",
    hint: "the Mac's screen is locked or nobody is at the console — VoiceOver starts but cursor moves fail. Unlock the session and fix runbook §1 (auto-login, screen lock NEVER, pmset)",
    run: async () => {
      // IOConsoleUsers shows who owns the console session. IOConsoleLocked alone
      // is not enough: it read false on crocubot while the screen was locked, so
      // also check the session's own flag, which is absent when unlocked.
      const ioreg = execFileSync("ioreg", ["-n", "Root", "-d1", "-a"], { stdio: "pipe" }).toString();
      const locked = /<key>IOConsoleLocked<\/key>\s*<true\s*\/>/.test(ioreg);
      const onConsole = /<key>kCGSSessionOnConsoleKey<\/key>\s*<true\s*\/>/.test(ioreg);
      const screenLocked = /<key>CGSSessionScreenIsLocked<\/key>\s*<true\s*\/>/.test(ioreg);
      console.log(`   (IOConsoleLocked=${locked}, screenLocked=${screenLocked}, sessionOnConsole=${onConsole})`);
      if (locked || screenLocked) throw new Error("console session is LOCKED");
      if (!onConsole) throw new Error("no user session on the console");
    }
  },
  {
    name: "Safari AppleScript automation",
    hint: "grant Automation (Safari) to the runner process in System Settings ▸ Privacy & Security ▸ Automation (runbook §3)",
    run: async () => {
      await safari.openUrl(DOCTOR_PAGE);
    }
  },
  {
    name: "Safari JavaScript from Apple Events",
    hint: "enable Safari ▸ Develop ▸ Allow JavaScript from Apple Events (runbook §4)",
    run: async () => {
      const result = await safari.evalJs("1 + 1");
      // Safari on macOS 26+ stringifies the numeric result as "2.0"; older
      // Safari returns "2". Compare numerically so the capability check isn't
      // gated on the OS's number-to-string formatting.
      if (Number(result) !== 2) throw new Error(`evalJs returned ${JSON.stringify(result)}`);
    }
  },
  {
    name: "VoiceOver AppleScript control",
    hint: "run `npx @guidepup/setup setup` and `npx @guidepup/setup install` from this checkout, then re-grant Accessibility + Automation in System Settings ▸ Privacy & Security (runbook §3)",
    run: async () => {
      // Lazy: @guidepup/guidepup throws at import time off-macOS.
      const { voiceOver } = await import("@guidepup/guidepup");
      if (!voiceOver.detect()) throw new Error("guidepup does not detect VoiceOver support");
      await voiceOver.start();
      try {
        const phrase = await voiceOver.lastSpokenPhrase();
        if (typeof phrase !== "string") throw new Error("no spoken phrase captured");
      } finally {
        await voiceOver.stop().catch(() => {});
      }
    }
  },
  {
    name: "VoiceOver navigation round-trip",
    hint: "a VO move failed — check the console session is unlocked/awake, no VoiceOver Utility first-run dialog, and speech isn't wedged (pkill VoiceOver, re-run)",
    run: async () => {
      const { voiceOver } = await import("@guidepup/guidepup");
      // Safari frontmost on the probe page so the cursor has content to
      // traverse — "VoiceOver unable to move" on a bare desktop is ambiguous.
      await safari.openUrl(DOCTOR_PAGE);
      await sleep(1000);
      await voiceOver.start({ capture: "initial" });
      try {
        // Exercise the real command path (keystroke → capture polling); a
        // hang here would otherwise surface as a 30s timeout mid-login.
        const startedAt = Date.now();
        const attempts = await waitForFirstMove(() =>
          Promise.race([
            voiceOver.next({ capture: "initial" }),
            new Promise((_, reject) => setTimeout(() => reject(new Error("vo.next() hung for 15s")), 15_000))
          ])
        );
        console.log(`   (cursor moved on attempt ${attempts}, ${Date.now() - startedAt}ms after start)`);
        const item = await voiceOver.itemText();
        console.log(`   (cursor on: ${JSON.stringify(item.slice(0, 80))})`);
      } catch (error) {
        if (isMoveNotHandled(error)) await explainRefusedMove();
        throw error;
      } finally {
        await voiceOver.stop().catch(() => {});
      }
    }
  },
  {
    name: "VoiceOver keyboard control",
    hint:
      `macOS refused keystrokes from this process. In System Settings ▸ Privacy & Security ▸ Accessibility, add and turn on ` +
      `${fs.realpathSync(process.execPath)} (a new Node version needs its own entry), then restart the runner (runbook §3)`,
    run: async () => {
      // Cursor moves go through VoiceOver's own AppleScript; interact, jump and
      // typing are real keystrokes, which need the Accessibility permission.
      const { voiceOver } = await import("@guidepup/guidepup");
      await safari.openUrl(DOCTOR_PAGE);
      await sleep(1000);
      await voiceOver.start({ capture: "initial" });
      try {
        await voiceOver.perform(voiceOver.keyboardCommands.moveCursorToKeyboardFocus, { capture: false });
      } finally {
        await voiceOver.stop().catch(() => {});
      }
    }
  },
  {
    name: "OpenBao client",
    hint: "brew install openbao; set BAO_ADDR and place AppRole creds at ~/.config/pawtograder/bao/ (runbook §6)",
    run: async () => {
      execFileSync("bao", ["--version"], { stdio: "pipe" });
      if (!process.env.BAO_ADDR) throw new Error("BAO_ADDR is not set");
    }
  }
];

/** macOS privacy protection, not a missing install: say which switch to flip. */
const FULL_DISK_ACCESS_HINT =
  "macOS blocked writing to VoiceOver's settings folder. In System Settings ▸ Privacy & Security ▸ Full Disk Access, " +
  "add /bin/bash, the runner's Runner.Listener and the node binary printed above, then restart the runner " +
  "(`./svc.sh stop && ./svc.sh start`). For manual runs, add Terminal. See runbook §3";

async function main(): Promise<void> {
  selfHeal();
  let failures = 0;
  for (const check of checks) {
    try {
      await check.run();
      console.log(`✅ ${check.name}`);
    } catch (e) {
      failures++;
      console.error(`❌ ${check.name}: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
      let blockedByMacos = false;
      // Surface the underlying cause — guidepup wraps the real failure (e.g. an
      // AppleScript permission error or waitForRunning timeout) as `cause`.
      for (let c = e instanceof Error ? e.cause : undefined; c; c = c instanceof Error ? c.cause : undefined) {
        const cause = c instanceof Error ? c.message : String(c);
        console.error(`   cause: ${cause}`);
        if (/EPERM/.test(cause) && /Group Containers/.test(cause)) blockedByMacos = true;
      }
      if (check.name === "VoiceOver AppleScript control") explainGuidepupMount();
      if (blockedByMacos) console.error(`   · node binary: ${fs.realpathSync(process.execPath)}`);
      console.error(`   → ${blockedByMacos ? FULL_DISK_ACCESS_HINT : check.hint}`);
    }
  }
  await safari.closeAllWindows();
  if (failures > 0) {
    console.error(`\n[a11y:vo:doctor] ${failures}/${checks.length} checks failed`);
    process.exit(1);
  }
  console.log(`\n[a11y:vo:doctor] all ${checks.length} checks passed`);
}

main().catch((e) => {
  console.error(`[a11y:vo:doctor] fatal: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
