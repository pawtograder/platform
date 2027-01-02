/**
 * Always-on diagnostic log for the real-VoiceOver runner. Every entry is
 * mirrored to the console (CI log) AND appended immediately to
 * a11y-vo-artifacts/<runId>/debug/debug.jsonl, so a run that dies mid-login
 * still leaves a complete trace in the uploaded artifact.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AtStepRecord } from "../agent/atHarness";
import { ARTIFACT_ROOT } from "./report";

export class VoDebugLog {
  private readonly file: string;
  private readonly dir: string;

  constructor(runId: string) {
    this.dir = path.join(ARTIFACT_ROOT, runId, "debug");
    fs.mkdirSync(this.dir, { recursive: true });
    this.file = path.join(this.dir, "debug.jsonl");
  }

  /** Free-form stage marker ("login attempt 2: magic link opened"). */
  log(stage: string, detail?: Record<string, unknown>): void {
    const entry = { ts: new Date().toISOString(), stage, ...detail };
    console.log(`[a11y:vo:debug] ${stage}${detail ? " " + JSON.stringify(detail) : ""}`);
    this.append(entry);
  }

  /** Full harness command record (written live, unlike the per-task steps.json). */
  step(record: AtStepRecord): void {
    const durationMs = new Date(record.endedTimestamp).getTime() - new Date(record.startedTimestamp).getTime();
    console.log(
      `[a11y:vo:debug] cmd#${record.index} ${record.command}${record.arg ? `(${JSON.stringify(record.arg)})` : ""} ` +
        `${durationMs}ms item=${JSON.stringify(record.observation.currentItem.slice(0, 120))} ` +
        `spoken=${record.rawSpoken.length}${record.observation.error ? ` ERROR=${record.observation.error}` : ""}`
    );
    this.append({ ts: record.endedTimestamp, stage: "command", durationMs, ...record });
  }

  /**
   * Log which app is in front when something fails. A macOS dialog over Safari
   * takes the VoiceOver cursor, and the page trace alone does not show that.
   *
   * Deliberately not a screenshot: this repository is public, so its artifacts
   * are too, and a full-screen capture shows the Mac owner's desktop. It also
   * raises a macOS permission prompt that traps the cursor in the next attempt.
   */
  async frontApp(label: string): Promise<void> {
    await new Promise<void>((resolve) => {
      execFile(
        "/bin/sh",
        ["-c", 'lsappinfo info -only name "$(lsappinfo front)"'],
        { timeout: 10_000 },
        (error, stdout) => {
          this.log("app in front", { label, app: error ? `unknown (${error.message.split("\n")[0]})` : stdout.trim() });
          resolve();
        }
      );
    });
  }

  fatal(error: unknown): void {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    fs.writeFileSync(path.join(this.dir, "fatal.txt"), `${new Date().toISOString()}\n${message}\n`);
    this.append({ ts: new Date().toISOString(), stage: "fatal", message });
  }

  private append(entry: Record<string, unknown>): void {
    try {
      fs.appendFileSync(this.file, JSON.stringify(entry) + "\n");
    } catch {
      /* the console mirror already has it */
    }
  }
}
