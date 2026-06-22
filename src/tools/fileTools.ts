// File tools — provides read-only access to workspace files (list and read), safely contained within the open workspace folder.
import * as vscode from "vscode";
import { resolveContainedUri } from "../security/guard";

const EXCLUDE_GLOB =
  "{**/node_modules/**,**/.git/**,**/out/**,**/dist/**,**/.vscode-test/**,**/*.lock,**/package-lock.json}";
const MAX_FILES = 300;
const MAX_FILE_CHARS = 6000;

/** Lists workspace-relative file paths, optionally filtered by a glob. Read-only. */
export async function listWorkspaceFiles(pattern?: string): Promise<string[]> {
  const include = pattern && pattern.trim() ? pattern : "**/*";
  const uris = await vscode.workspace.findFiles(include, EXCLUDE_GLOB, MAX_FILES);
  return uris.map((u) => vscode.workspace.asRelativePath(u)).sort();
}

/** Reads a single file by workspace-relative path. Read-only, contained to the workspace. */
export async function readWorkspaceFile(filePath: string): Promise<string> {
  const uri = resolveContainedUri(filePath);
  if (!uri) {
    return `(refused: "${filePath}" is outside the open workspace folder)`;
  }
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    const text = Buffer.from(bytes).toString("utf8");
    return text.length > MAX_FILE_CHARS
      ? text.slice(0, MAX_FILE_CHARS) + "\n...[truncated]"
      : text;
  } catch (e: any) {
    return `(could not read ${filePath}: ${e?.message ?? e})`;
  }
}

/** Short text block of workspace file paths, capped so it's cheap to send every turn. */
export async function buildFileTreeSummary(maxEntries = 150): Promise<string> {
  const files = await listWorkspaceFiles();
  if (files.length === 0) {
    return "(no workspace folder open, or it contains no files)";
  }
  const shown = files.slice(0, maxEntries);
  const rest = files.length - shown.length;
  return shown.join("\n") + (rest > 0 ? `\n...and ${rest} more (use list_files to narrow)` : "");
}
