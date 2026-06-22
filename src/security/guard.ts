// Security guard — blocks destructive shell commands, enforces workspace path containment, and flags sensitive operations before they run.
import * as vscode from "vscode";
import * as path from "path";

/**
 * Commands that are refused even if the user clicks Approve — these are
 * catastrophic-by-construction (wipe a disk, force-format, fork bomb, etc.)
 * and there's no legitimate reason an editor agent needs to run them.
 */
const HARD_BLOCK_COMMAND_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+-rf\s+\/(?:\s|$)/i, reason: "destructive-root-delete" },
  { re: /\brm\s+-rf\s+~(?:\s|$)/i, reason: "destructive-home-delete" },
  { re: /\bdel\s+\/s\s+\/q\s+[a-z]:\\?\s*$/i, reason: "destructive-windows-delete" },
  { re: /\bformat\s+[a-z]:/i, reason: "disk-format" },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/, reason: "fork-bomb" },
  { re: />\s*\/dev\/sd[a-z]/i, reason: "raw-disk-overwrite" },
  { re: /\bmkfs\b/i, reason: "filesystem-format" },
  { re: /\bshutdown\b/i, reason: "host-shutdown" },
  { re: /\breg\s+delete\b/i, reason: "registry-delete" },
];

/**
 * Paths that, if an edit or read touches them, get a strong visual warning
 * in the approval UI — not blocked outright, since reading your own .env to
 * debug something is legitimate, but you should see the warning before
 * clicking Approve.
 */
const SENSITIVE_PATH_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(^|[\\/])\.ssh([\\/]|$)/i, reason: "ssh-config" },
  { re: /id_rsa/i, reason: "private-key-material" },
  { re: /id_ed25519/i, reason: "private-key-material" },
  { re: /\.pem$/i, reason: "certificate-key-file" },
  { re: /\.key$/i, reason: "private-key-file" },
  { re: /(^|[\\/])\.env(\.|$)/i, reason: "environment-secret-file" },
  { re: /(^|[\\/])\.aws([\\/]|$)/i, reason: "cloud-credentials" },
  { re: /(^|[\\/])\.npmrc$/i, reason: "registry-credentials" },
  { re: /(^|[\\/])\.git[\\/]config$/i, reason: "git-credentials-risk" },
  { re: /credentials/i, reason: "credential-material" },
  { re: /secrets?\./i, reason: "secret-material" },
];

/** Commands that aren't blocked but should be flagged loudly before approval. */
const SENSITIVE_COMMAND_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\bcurl\b.*\|\s*(sh|bash)\b/i, reason: "remote-script-execution" },
  { re: /\bsudo\b/i, reason: "privilege-escalation" },
  { re: /\bgit\s+push\s+--force\b/i, reason: "history-rewrite-risk" },
  { re: /\bgit\s+reset\s+--hard\b/i, reason: "destructive-repo-reset" },
  { re: /\bchmod\s+777\b/i, reason: "unsafe-permissions" },
  { re: /\bnpm\s+publish\b/i, reason: "package-publication" },
  { re: /\bssh-keygen\b/i, reason: "key-material-generation" },
  { re: /\bdel\b/i, reason: "delete-command" },
  { re: /\brm\b/i, reason: "delete-command" },
];

// Returns true if the command must be refused regardless of user approval.
export function isHardBlockedCommand(command: string): boolean {
  return HARD_BLOCK_COMMAND_PATTERNS.some(({ re }) => re.test(command));
}

// Returns true if the command should show a loud warning before the user approves.
export function isSensitiveCommand(command: string): boolean {
  return SENSITIVE_COMMAND_PATTERNS.some(({ re }) => re.test(command));
}

// Returns true if the file path touches credentials, keys, or other sensitive material.
export function isSensitivePath(filePath: string): boolean {
  return SENSITIVE_PATH_PATTERNS.some(({ re }) => re.test(filePath));
}

export function explainCommandPolicy(command: string): {
  hardBlocked: boolean;
  sensitive: boolean;
  hardBlockMatches: string[];
  sensitiveMatches: string[];
} {
  const hardBlockMatches = HARD_BLOCK_COMMAND_PATTERNS.filter(({ re }) => re.test(command)).map(({ re }) => re.source);
  const sensitiveMatches = SENSITIVE_COMMAND_PATTERNS.filter(({ re }) => re.test(command)).map(({ re }) => re.source);
  return {
    hardBlocked: hardBlockMatches.length > 0,
    sensitive: sensitiveMatches.length > 0,
    hardBlockMatches,
    sensitiveMatches,
  };
}

export function explainPathPolicy(filePath: string): {
  sensitive: boolean;
  sensitiveMatches: string[];
} {
  const sensitiveMatches = SENSITIVE_PATH_PATTERNS.filter(({ re }) => re.test(filePath)).map(({ re }) => re.source);
  return {
    sensitive: sensitiveMatches.length > 0,
    sensitiveMatches,
  };
}

/**
 * Resolves a workspace-relative (or absolute) path to a Uri, refusing to
 * resolve anything that escapes the first workspace folder. This is the
 * actual containment boundary: every file read/write/cwd in the extension
 * goes through this function. There is no OS-level sandbox underneath it —
 * commands you approve still run with your real user permissions — but
 * nothing the agent does can target a path outside the open folder.
 */
export function resolveContainedUri(filePath: string): vscode.Uri | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  const root = folders[0].uri;

  // Build an absolute Uri from either an already-absolute path or a workspace-relative one.
  const candidate = path.isAbsolute(filePath)
    ? vscode.Uri.file(filePath)
    : vscode.Uri.joinPath(root, filePath);

  const rootPath = path.normalize(root.fsPath);
  const candidatePath = path.normalize(candidate.fsPath);

  // Path traversal check: reject anything that resolves outside the workspace root
  // (e.g. "../../etc/passwd" would pass filename validation but fail this check).
  const isInside =
    candidatePath === rootPath ||
    candidatePath.startsWith(rootPath + path.sep);

  return isInside ? candidate : undefined;
}
