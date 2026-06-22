// Audit logger — records every significant agent action (edits, commands, decisions) to disk and VS Code global state for review.
import * as vscode from "vscode";
import * as fs from "fs/promises";
import * as path from "path";

export interface AuditEvent {
  seq: number;
  ts: string;
  sessionId: string;
  eventType: string;
  actor: "user" | "agent" | "system";
  jobId?: string;
  policy?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

const RECENT_EVENTS_KEY = "codeAgent.audit.recentEvents";

export class AuditLogger {
  private seq = 0;
  private readonly sessionId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  constructor(private readonly context: vscode.ExtensionContext) {}

  public getSessionId(): string {
    return this.sessionId;
  }

  public getAuditDirectory(): string | undefined {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) return undefined;
    return path.join(folder, ".code-agent", "audit");
  }

  public async log(input: Omit<AuditEvent, "seq" | "ts" | "sessionId">): Promise<void> {
    const event: AuditEvent = {
      seq: ++this.seq,
      ts: new Date().toISOString(),
      sessionId: this.sessionId,
      ...input,
    };

    await this.persistRecent(event);
    await this.appendJsonl(event);
  }

  private async persistRecent(event: AuditEvent): Promise<void> {
    const current = this.context.workspaceState.get<AuditEvent[]>(RECENT_EVENTS_KEY, []);
    current.push(event);
    const trimmed = current.slice(-500);
    await this.context.workspaceState.update(RECENT_EVENTS_KEY, trimmed);
  }

  private async appendJsonl(event: AuditEvent): Promise<void> {
    const logDir = this.getAuditDirectory();
    if (!logDir) return;
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(logDir, `${day}.jsonl`);

    await fs.mkdir(logDir, { recursive: true });
    await fs.appendFile(file, JSON.stringify(event) + "\n", "utf8");
  }
}