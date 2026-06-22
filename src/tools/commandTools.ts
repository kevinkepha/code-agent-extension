// Command tools — safely executes approved shell commands in the workspace, with sandbox (Docker/WSL) support and output limits.
import * as vscode from "vscode";
import { exec } from "child_process";
import { isHardBlockedCommand, resolveContainedUri } from "../security/guard";
import { getConfig } from "../openaiClient";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Set if the command was refused outright instead of run. */
  blocked?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_CHARS = 8_000;

function truncate(s: string): string {
  return s.length > MAX_OUTPUT_CHARS
    ? s.slice(0, MAX_OUTPUT_CHARS) + "\n...[output truncated]"
    : s;
}

function quoteForBashSingleString(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function toContainerPath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

type SandboxExecutionMode = "auto" | "wsl" | "native";

function pickSandboxExecutionMode(configValue: string): SandboxExecutionMode {
  if (configValue === "wsl" || configValue === "native") {
    return configValue;
  }
  return process.platform === "win32" ? "wsl" : "native";
}

function sandboxSetupHint(mode: SandboxExecutionMode): string {
  if (mode === "wsl") {
    return "Run setup.bat (or start the container in WSL) and retry.";
  }
  return "Start the container (for example via setup.sh or docker run) and retry.";
}

function execCommand(command: string, cwd: string | undefined, timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve) => {
    exec(
      command,
      { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const timedOut =
          !!error && (error as any).killed && (error as any).signal === "SIGTERM";
        resolve({
          stdout: truncate(stdout?.toString() ?? ""),
          stderr: truncate(stderr?.toString() ?? ""),
          exitCode: error ? (typeof error.code === "number" ? error.code : null) : 0,
          timedOut,
        });
      }
    );
  });
}

async function runInDockerSandbox(
  command: string,
  cwdRelative: string | undefined,
  timeoutMs: number
): Promise<CommandResult> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return {
      stdout: "",
      stderr: "No workspace folder is open.",
      exitCode: 1,
      timedOut: false,
    };
  }

  const root = folders[0].uri;
  const cwdUri = resolveContainedUri(cwdRelative ?? ".") ?? root;
  const relativeCwd = vscode.workspace.asRelativePath(cwdUri, false);
  const {
    sandboxContainerName,
    sandboxWorkspaceMount,
    sandboxExecutionMode,
    sandboxWslCommand,
    sandboxDockerCommand,
  } = getConfig();
  const mode = pickSandboxExecutionMode(sandboxExecutionMode);
  const containerCwd = `${sandboxWorkspaceMount.replace(/\/+$/, "")}/${toContainerPath(relativeCwd)}`;
  const inner = `cd ${quoteForBashSingleString(containerCwd)} && ${command}`;
  const dockerExec = `${sandboxDockerCommand} exec ${quoteForBashSingleString(
    sandboxContainerName
  )} bash -lc ${quoteForBashSingleString(inner)}`;
  const outer = mode === "wsl" ? `${sandboxWslCommand} ${dockerExec}` : dockerExec;

  const result = await execCommand(outer, undefined, timeoutMs);
  if (result.exitCode === 0 || result.timedOut) {
    return result;
  }

  const lower = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (lower.includes("no such container") || lower.includes("is not running")) {
    return {
      ...result,
      stderr:
        `${result.stderr}\nSandbox container '${sandboxContainerName}' is unavailable. ` +
        sandboxSetupHint(mode),
    };
  }

  return result;
}

/**
 * Runs a command that has already been approved by the user.
 * Two layers of protection beyond the approval click itself:
 *  - a hard blocklist for catastrophic patterns, checked again here even
 *    though the same check already ran before showing the approval prompt
 *  - cwd is always resolved through resolveContainedUri, so the command's
 *    working directory can't be pointed outside the workspace
 * There is no OS-level sandbox: an approved command still runs with your
 * real user permissions. Don't approve anything you wouldn't type yourself.
 */
export function runApprovedCommand(
  command: string,
  cwdRelative: string | undefined,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<CommandResult> {
  if (isHardBlockedCommand(command)) {
    return Promise.resolve({
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: false,
      blocked:
        "This command matches a hard-blocked destructive pattern and was not run, even though it was approved.",
    });
  }

  const { useDockerSandbox } = getConfig();
  if (useDockerSandbox) {
    return runInDockerSandbox(command, cwdRelative, timeoutMs);
  }

  const folders = vscode.workspace.workspaceFolders;
  let cwd: string | undefined;
  if (folders && folders.length > 0) {
    const uri = resolveContainedUri(cwdRelative ?? ".");
    cwd = uri ? uri.fsPath : folders[0].uri.fsPath;
  }

  return execCommand(command, cwd, timeoutMs);
}
