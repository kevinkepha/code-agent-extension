// Persistence manager — saves and restores conversation history and task checkpoints using VS Code's global state storage.
import * as vscode from "vscode";

export interface StoredConversation {
  history: unknown[];
  updatedAt: number;
}

export interface StoredTaskCheckpoint {
  id: string;
  label: string;
  status: "queued" | "running" | "blocked" | "done" | "failed" | "cancelled";
  updatedAt: number;
  details?: string;
}

const CONVERSATION_KEY = "codeAgent.conversation";
const CHECKPOINTS_KEY = "codeAgent.taskCheckpoints";

export class PersistenceManager {
  constructor(private readonly context: vscode.ExtensionContext) {}

  loadConversation(): StoredConversation | undefined {
    return this.context.workspaceState.get<StoredConversation>(CONVERSATION_KEY);
  }

  saveConversation(history: unknown[]): Thenable<void> {
    return this.context.workspaceState.update(CONVERSATION_KEY, {
      history,
      updatedAt: Date.now(),
    });
  }

  clearConversation(): Thenable<void> {
    return this.context.workspaceState.update(CONVERSATION_KEY, undefined);
  }

  loadCheckpoints(): StoredTaskCheckpoint[] {
    return this.context.workspaceState.get<StoredTaskCheckpoint[]>(CHECKPOINTS_KEY, []);
  }

  saveCheckpoint(checkpoint: StoredTaskCheckpoint): Thenable<void> {
    const existing = this.loadCheckpoints().filter((item) => item.id !== checkpoint.id);
    existing.unshift(checkpoint);
    return this.context.workspaceState.update(CHECKPOINTS_KEY, existing.slice(0, 50));
  }

  clearCheckpoints(): Thenable<void> {
    return this.context.workspaceState.update(CHECKPOINTS_KEY, []);
  }
}