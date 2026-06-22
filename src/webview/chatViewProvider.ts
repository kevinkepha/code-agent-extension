// Chat view provider — renders the sidebar chat UI via a webview and orchestrates the planner→coder agent pipeline on each user message.
import * as vscode from "vscode";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { createPlan } from "../agents/plannerAgent";
import {
  appendToolResult,
  buildContextBlock,
  buildSystemMessage,
  runAgentTurn,
} from "../agents/coderAgent";
import { AgentTurnResult, CommandProposal, EditProposal } from "../agents/types";
import { ProposalContentProvider, showProposalDiff, applyProposal } from "../tools/editTools";
import { runApprovedCommand } from "../tools/commandTools";
import { buildFileTreeSummary } from "../tools/fileTools";
import {
  isHardBlockedCommand,
  isSensitiveCommand,
  isSensitivePath,
  explainCommandPolicy,
  explainPathPolicy,
} from "../security/guard";
import { PersistenceManager } from "../storage/persistenceManager";
import { collectDiagnostics, formatDiagnostics } from "../tools/diagnosticsTools";
import { buildSemanticContext } from "../tools/semanticContextTools";
import { AuditLogger } from "../logging/auditLogger";

type PendingAction =
  | { kind: "edit"; toolCallId: string; proposal: EditProposal; originalUri: vscode.Uri }
  | { kind: "command"; toolCallId: string; proposal: CommandProposal };

interface CommandExecutionOutcome {
  kind: "command";
  executed: boolean;
  success: boolean;
}

interface EditExecutionOutcome {
  kind: "edit";
  applied: boolean;
}

type ApprovalOutcome = CommandExecutionOutcome | EditExecutionOutcome;

interface StepLoopState {
  editsApplied: number;
  commandsExecuted: number;
  successfulVerifications: number;
}

const MAX_OUTER_HOPS_PER_STEP = 4;

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "codeAgent.chatView";

  private view?: vscode.WebviewView;
  private history: ChatCompletionMessageParam[] = [buildSystemMessage()];
  private pending?: PendingAction;
  private approvalResolver?: (accepted: boolean) => void;
  private busy = false;
  private queuedMessages: string[] = [];
  private pendingAttachments: Array<Array<{ label: string; relativePath: string }>> = [];
  private cancelRequested = false;
  private jobCounter = 0;
  private activeJobId?: string;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly proposalProvider: ProposalContentProvider,
    private readonly persistence: PersistenceManager,
    private readonly auditLogger: AuditLogger
  ) {}

  private attachments: Array<{ label: string; relativePath: string }> = [];

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    webviewView.webview.html = this.renderHtml(webviewView.webview);
    const storedConversation = this.persistence.loadConversation();
    if (storedConversation?.history) {
      this.restoreConversation(storedConversation.history as ChatCompletionMessageParam[]);
      this.post({ type: "history", history: storedConversation.history });
    }

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      try {
        if (msg.type === "userMessage") {
          const text = msg.text as string;
          const inlineAttachments = (msg.attachments as Array<{ label: string; relativePath: string }> | undefined) ?? [];
          // Merge any chips sent from the webview with the provider-side attachment state,
          // then clear so the next message starts fresh.
          const combined = [...this.attachments, ...inlineAttachments];
          this.attachments = [];
          this.queuedMessages.push(text);
          this.pendingAttachments.push(combined);
          void this.auditLogger.log({
            actor: "user",
            eventType: "user_message_queued",
            data: { queueDepth: this.queuedMessages.length, textPreview: String(text).slice(0, 160) },
          });
          void this.drainQueue();
        } else if (msg.type === "openFilePicker") {
          await this.handleFilePicker();
        } else if (msg.type === "queryFiles") {
          await this.handleQueryFiles((msg.prefix as string) ?? "");
        } else if (msg.type === "removeAttachment") {
          this.attachments = this.attachments.filter((a) => a.relativePath !== (msg.relativePath as string));
        } else if (msg.type === "accept") {
          this.approvalResolver?.(true);
          this.approvalResolver = undefined;
        } else if (msg.type === "reject") {
          this.approvalResolver?.(false);
          this.approvalResolver = undefined;
        } else if (msg.type === "cancel") {
          this.cancelRequested = true;
          this.queuedMessages = [];
          this.post({ type: "status", text: "Cancellation requested..." });
          void this.auditLogger.log({
            actor: "user",
            eventType: "job_cancel_requested",
            jobId: this.activeJobId,
          });
        }
      } catch (err: any) {
        this.busy = false;
        this.post({ type: "error", text: err?.message ?? String(err) });
      }
    });
  }

  public clearConversation() {
    this.history = [buildSystemMessage()];
    this.pending = undefined;
    this.approvalResolver = undefined;
    this.busy = false;
    this.cancelRequested = false;
    this.queuedMessages = [];
    this.pendingAttachments = [];
    this.attachments = [];
    void this.persistence.clearConversation();
    void this.auditLogger.log({ actor: "user", eventType: "conversation_cleared" });
    this.post({ type: "cleared" });
  }

  private async drainQueue() {
    if (this.busy) {
      return;
    }
    const next = this.queuedMessages.shift();
    const attachments = this.pendingAttachments.shift() ?? [];
    if (!next) {
      return;
    }
    this.busy = true;
    this.cancelRequested = false;
    this.activeJobId = `job-${++this.jobCounter}`;
    void this.auditLogger.log({
      actor: "system",
      eventType: "job_started",
      jobId: this.activeJobId,
      data: { queuedRemaining: this.queuedMessages.length },
    });
    try {
      await this.handleUserMessage(next, attachments);
    } finally {
      void this.auditLogger.log({ actor: "system", eventType: "job_finished", jobId: this.activeJobId });
      this.busy = false;
      this.approvalResolver = undefined;
      this.activeJobId = undefined;
      if (this.queuedMessages.length > 0 && !this.cancelRequested) {
        void this.drainQueue();
      }
    }
  }

  // ---- top-level flow: build context -> plan -> drive coder agent per step ----

  private async handleUserMessage(text: string, attachments: Array<{ label: string; relativePath: string }> = []) {
    const editor = vscode.window.activeTextEditor;
    const filePath = editor ? vscode.workspace.asRelativePath(editor.document.uri) : undefined;
    const fileContent = editor ? editor.document.getText() : undefined;
    // Include the workspace file tree so the planner knows what files exist.
    const fileTree = await buildFileTreeSummary();
    // Collect language server errors/warnings so the agent can see what's broken.
    const diagnostics = formatDiagnostics(collectDiagnostics(filePath));
    // Rank the most relevant workspace files by token-overlap with the user's message.
    const semanticContext = await buildSemanticContext(text);

    // Build attached-file context blocks.
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    let attachmentContext = "";
    for (const att of attachments) {
      if (!root) break;
      const uri = vscode.Uri.joinPath(root, att.relativePath);
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.type === vscode.FileType.Directory) {
          // For folders, list first-level files as a summary.
          const entries = await vscode.workspace.fs.readDirectory(uri);
          const listing = entries.map(([name, t]) => (t === vscode.FileType.Directory ? `  ${name}/` : `  ${name}`)).join("\n");
          attachmentContext += `\n\n---\n📁 Attached folder: ${att.relativePath}\n${listing}`;
        } else {
          const bytes = await vscode.workspace.fs.readFile(uri);
          const content = Buffer.from(bytes).toString("utf8").slice(0, 10000);
          attachmentContext += `\n\n---\n📎 Attached file: ${att.relativePath}\n\`\`\`\n${content}\n\`\`\``;
        }
      } catch {
        attachmentContext += `\n\n---\n📎 Attached (could not read): ${att.relativePath}`;
      }
    }

    const context = buildContextBlock(filePath, fileContent, fileTree, diagnostics, semanticContext) + attachmentContext;
    void this.auditLogger.log({
      actor: "agent",
      eventType: "context_built",
      jobId: this.activeJobId,
      data: {
        activeFile: filePath,
        diagnosticsIncluded: diagnostics !== "(no diagnostics found)",
        semanticContextIncluded: semanticContext !== "(no relevant files found)",
      },
    });

    this.post({ type: "status", text: "Planning..." });
    this.post({ type: "activity", text: "Planner agent is creating a step plan." });
    // Ask the planner agent to decompose the request into ordered steps.
    // For simple questions it returns an empty array, triggering single-step mode below.
    const plan = await createPlan(text, context);
    void this.auditLogger.log({
      actor: "agent",
      eventType: "plan_created",
      jobId: this.activeJobId,
      data: { stepCount: plan.length },
    });
    this.post({ type: "status", text: "" });

    if (plan.length <= 1) {
      // Single-step or question: skip the step-by-step UI and drive the agent directly.
      this.history.push({ role: "user", content: `${text}\n\n---\n${context}` });
      this.post({ type: "activity", text: "Coder agent started single-step execution." });
      void this.persistence.saveConversation(this.history);
      await this.driveAgent();
      return;
    }

    // Multi-step: show the plan in the UI, then execute each step sequentially.
    // Each step gets its own turn with the coder agent, maintaining shared history.
    this.post({ type: "plan", steps: plan.map((s) => s.title) });
    for (let i = 0; i < plan.length; i++) {
      const step = plan[i];
      this.post({ type: "stepStart", index: i + 1, total: plan.length, title: step.title });
      this.post({ type: "activity", text: `Starting step ${i + 1}/${plan.length}: ${step.title}` });
      this.history.push({
        role: "user",
        content: `(Step ${i + 1} of ${plan.length} for the request "${text}") ${step.title}: ${step.detail}\n\n---\n${context}`,
      });
      void this.persistence.saveConversation(this.history);
      await this.driveAgent();
    }
  }

  public restoreConversation(history: ChatCompletionMessageParam[]) {
    if (Array.isArray(history) && history.length > 0) {
      this.history = history;
    }
  }

  /**
   * The core agent-driving loop. Runs the coder agent and handles the three
   * possible outcomes each hop:
   *   1. Plain text answer — step is done, break.
   *   2. propose_edit or run_command — pause and ask the user to approve/reject,
   *      then feed the outcome back to the model and continue.
   *   3. The agent applied edits but hasn’t verified them — nudge it to run a test.
   * The human is only interrupted for #2; everything else runs autonomously.
   */
  private async driveAgent(): Promise<void> {
    const loopState: StepLoopState = {
      editsApplied: 0,
      commandsExecuted: 0,
      successfulVerifications: 0,
    };

    for (let hop = 0; hop < MAX_OUTER_HOPS_PER_STEP; hop++) {
      if (this.cancelRequested) {
        this.post({ type: "activity", text: "Job cancelled before the next hop.", level: "warning" });
        this.history = appendToolResult(this.history, `cancel-${Date.now()}`, "Job cancelled by user.");
        void this.persistence.saveConversation(this.history);
        void this.auditLogger.log({ actor: "system", eventType: "job_cancelled", jobId: this.activeJobId });
        break;
      }
      this.post({ type: "assistantStart" });
      const result = await runAgentTurn(this.history, (evt) => {
        if (evt.type === "textDelta") {
          this.post({ type: "assistantDelta", text: evt.text });
        } else if (evt.type === "toolStatus") {
          this.post({ type: "toolStatus", text: evt.text });
          if (evt.text) {
            this.post({ type: "activity", text: evt.text });
          }
        } else if (evt.type === "activity") {
          this.post({ type: "activity", text: evt.text });
        }
      });
      this.history = result.history;
      void this.persistence.saveConversation(this.history);
      this.post({ type: "assistantEnd" });
      this.post({ type: "toolStatus", text: "" });

      if (result.proposal || result.command) {
        // Pause the loop and wait for the user to click Accept or Reject in the chat panel.
        // The outcome (accepted/rejected + result text) is fed back into history so the
        // model knows what happened and can react appropriately.
        const outcome = await this.presentAndWaitForApproval(result);
        if (outcome?.kind === "edit" && outcome.applied) {
          loopState.editsApplied += 1;
        }
        if (outcome?.kind === "command" && outcome.executed) {
          loopState.commandsExecuted += 1;
          if (outcome.success) {
            loopState.successfulVerifications += 1;
          }
        }
        continue; // let the model react to the approval outcome
      }

      if (loopState.editsApplied > 0 && loopState.successfulVerifications === 0) {
        if (hop === MAX_OUTER_HOPS_PER_STEP - 1) {
          this.post({
            type: "activity",
            text: "Step ended without a successful verification command after edits.",
            level: "warning",
          });
          break;
        }

        // The agent made edits but never ran a test. Nudge it to verify before finishing.
        // This is what makes the agent self-correcting: it can’t just edit and declare victory.
        this.post({
          type: "activity",
          text: "Requesting verification run before finalizing this step.",
        });
        this.history.push({
          role: "user",
          content:
            "You have applied edits in this step but do not yet have a successful verification command result. Continue this step by proposing a focused run_command to validate correctness. If no runnable verification exists, answer with one sentence starting exactly with 'Verification skipped:' and explain why.",
        });
        continue;
      }

      break; // plain text — this step is done
    }
  }

  // ---- approval gating ----

  private async presentAndWaitForApproval(result: AgentTurnResult): Promise<ApprovalOutcome | undefined> {
    if (result.proposal && result.toolCallId) {
      return this.handleEditProposal(result.proposal, result.toolCallId);
    }
    if (result.command && result.toolCallId) {
      return this.handleCommandProposal(result.command, result.toolCallId);
    }
  }

  private async handleEditProposal(
    proposal: EditProposal,
    toolCallId: string
  ): Promise<EditExecutionOutcome> {
    let originalUri: vscode.Uri | undefined;
    try {
      originalUri = await showProposalDiff(proposal, this.proposalProvider);
    } catch (err: any) {
      const detail = err?.message ?? String(err);
      this.post({ type: "error", text: `Failed to preview edit for ${proposal.filePath}: ${detail}` });
      this.history = appendToolResult(
        this.history,
        toolCallId,
        `Could not render diff preview for ${proposal.filePath}: ${detail}`
      );
      return { kind: "edit", applied: false };
    }
    if (!originalUri) {
      this.history = appendToolResult(
        this.history,
        toolCallId,
        `Could not resolve "${proposal.filePath}" — it's outside the open workspace folder, so the edit was refused.`
      );
      return { kind: "edit", applied: false };
    }

    const sensitive = isSensitivePath(proposal.filePath);
    const policy = explainPathPolicy(proposal.filePath);
    this.pending = { kind: "edit", toolCallId, proposal, originalUri };
    this.post({
      type: "proposal",
      label: `Edit ${proposal.filePath}`,
      detail: proposal.explanation,
      sensitive,
    });
    void this.auditLogger.log({
      actor: "agent",
      eventType: "edit_proposed",
      jobId: this.activeJobId,
      policy,
      data: { filePath: proposal.filePath, explanation: proposal.explanation },
    });

    const accepted = await this.waitForApproval();
    this.pending = undefined;

    if (accepted) {
      await applyProposal(originalUri, proposal);
      this.post({ type: "applied", filePath: proposal.filePath });
      this.post({ type: "activity", text: `Applied approved edit to ${proposal.filePath}.` });
      this.history = appendToolResult(this.history, toolCallId, `User accepted the edit to ${proposal.filePath}.`);
      void this.auditLogger.log({
        actor: "user",
        eventType: "edit_approved",
        jobId: this.activeJobId,
        policy,
        data: { filePath: proposal.filePath },
      });
      return { kind: "edit", applied: true };
    } else {
      this.post({ type: "rejected", label: `Edit ${proposal.filePath}` });
      this.post({ type: "activity", text: `Skipped edit to ${proposal.filePath}.`, level: "warning" });
      this.history = appendToolResult(
        this.history,
        toolCallId,
        `User rejected the proposed edit to ${proposal.filePath}. Do not write to this file unless asked again.`
      );
      void this.auditLogger.log({
        actor: "user",
        eventType: "edit_rejected",
        jobId: this.activeJobId,
        policy,
        data: { filePath: proposal.filePath },
      });
      return { kind: "edit", applied: false };
    }
  }

  private async handleCommandProposal(
    proposal: CommandProposal,
    toolCallId: string
  ): Promise<CommandExecutionOutcome> {
    const sensitive = isSensitiveCommand(proposal.command) || isHardBlockedCommand(proposal.command);
    const policy = explainCommandPolicy(proposal.command);
    this.pending = { kind: "command", toolCallId, proposal };
    this.post({
      type: "proposal",
      label: `Run: ${proposal.command}`,
      detail: proposal.explanation,
      isCommand: true,
      sensitive,
    });
    void this.auditLogger.log({
      actor: "agent",
      eventType: "command_proposed",
      jobId: this.activeJobId,
      policy,
      data: { command: proposal.command, cwd: proposal.cwd, explanation: proposal.explanation },
    });

    const accepted = await this.waitForApproval();
    this.pending = undefined;

    if (!accepted) {
      this.post({ type: "rejected", label: `Run ${proposal.command}` });
      this.post({ type: "activity", text: `Skipped command: ${proposal.command}`, level: "warning" });
      this.history = appendToolResult(
        this.history,
        toolCallId,
        `User declined to run "${proposal.command}". Do not run it unless asked again.`
      );
      void this.auditLogger.log({
        actor: "user",
        eventType: "command_rejected",
        jobId: this.activeJobId,
        policy,
        data: { command: proposal.command },
      });
      return { kind: "command", executed: false, success: false };
    }

    this.post({ type: "status", text: `Running: ${proposal.command}` });
    this.post({ type: "activity", text: `Running approved command in sandbox flow: ${proposal.command}` });
    const cmdResult = await runApprovedCommand(proposal.command, proposal.cwd);
    this.post({ type: "status", text: "" });

    if (cmdResult.blocked) {
      this.post({ type: "commandOutput", text: `Blocked — not run: ${cmdResult.blocked}` });
      this.post({ type: "activity", text: `Hard block refused command: ${proposal.command}`, level: "warning" });
      this.history = appendToolResult(
        this.history,
        toolCallId,
        `The command was refused by a hard safety block and never ran: ${cmdResult.blocked}`
      );
      void this.auditLogger.log({
        actor: "system",
        eventType: "command_blocked",
        jobId: this.activeJobId,
        policy,
        data: { command: proposal.command, reason: cmdResult.blocked },
      });
      return { kind: "command", executed: false, success: false };
    }

    const summary = [
      `$ ${proposal.command}`,
      cmdResult.stdout ? `stdout:\n${cmdResult.stdout}` : "",
      cmdResult.stderr ? `stderr:\n${cmdResult.stderr}` : "",
      cmdResult.timedOut ? "(command timed out)" : `exit code: ${cmdResult.exitCode ?? "unknown"}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    this.post({ type: "commandOutput", text: summary });
    this.post({
      type: "activity",
      text: cmdResult.exitCode === 0 ? `Command succeeded: ${proposal.command}` : `Command failed: ${proposal.command}`,
      level: cmdResult.exitCode === 0 ? "info" : "warning",
    });
    this.history = appendToolResult(this.history, toolCallId, `Command executed. ${summary}`);
    void this.auditLogger.log({
      actor: "system",
      eventType: "command_executed",
      jobId: this.activeJobId,
      policy,
      data: {
        command: proposal.command,
        exitCode: cmdResult.exitCode,
        timedOut: cmdResult.timedOut,
        stdoutChars: cmdResult.stdout.length,
        stderrChars: cmdResult.stderr.length,
      },
    });
    return {
      kind: "command",
      executed: true,
      success: cmdResult.exitCode === 0 && !cmdResult.timedOut,
    };
  }

  private waitForApproval(): Promise<boolean> {
    return new Promise((resolve) => {
      this.approvalResolver = resolve;
    });
  }

  private async handleFilePicker(): Promise<void> {
    const result = await vscode.window.showOpenDialog({
      canSelectMany: true,
      canSelectFiles: true,
      canSelectFolders: true,
      openLabel: "Attach to message",
    });
    if (!result || result.length === 0) return;
    for (const uri of result) {
      const relativePath = vscode.workspace.asRelativePath(uri, false);
      const stat = await vscode.workspace.fs.stat(uri).then(s => s, () => null);
      const isFolder = stat?.type === vscode.FileType.Directory;
      const attachment = { label: relativePath, relativePath };
      this.attachments.push(attachment);
      this.post({ type: "attachmentAdded", label: relativePath, relativePath, isFolder });
    }
  }

  private async handleQueryFiles(prefix: string): Promise<void> {
    const suggestions: Array<{ label: string; description: string }> = [
      { label: "@workspace", description: "Entire workspace file tree" },
      { label: "@active", description: "Currently active file" },
    ];
    // Add open editor files matching the prefix.
    const openFiles = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputText)
      .map((t) => vscode.workspace.asRelativePath((t.input as vscode.TabInputText).uri, false))
      .filter((p) => !prefix || p.toLowerCase().includes(prefix.toLowerCase()))
      .slice(0, 12);
    for (const f of openFiles) {
      if (!suggestions.some((s) => s.label === f)) {
        suggestions.push({ label: f, description: "Open file" });
      }
    }
    this.post({ type: "fileSuggestions", suggestions });
  }

  private post(message: unknown) {
    this.view?.webview.postMessage(message);
  }

  private renderHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "main.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "main.css"));
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource}; script-src ${webview.cspSource};">
  <link rel="stylesheet" href="${styleUri}">
</head>
<body>
  <div id="activityPanel">
    <div id="activityTitle">Sandbox Activity</div>
    <div id="activityList"></div>
  </div>
  <div id="messages"></div>
  <div id="proposalBar" class="hidden">
    <span id="proposalText"></span>
    <button id="acceptBtn">Approve</button>
    <button id="rejectBtn">Skip</button>
    <button id="cancelBtn">Cancel</button>
  </div>
  <div id="inputArea">
    <div id="atDropdown" class="hidden"></div>
    <div id="chips"></div>
    <div id="inputRow">
      <button id="attachBtn" title="Attach file or folder">&#128206;</button>
      <textarea id="input" rows="2" placeholder="Ask anything… type @ to attach context or use the 📎 button"></textarea>
      <button id="sendBtn">Send</button>
    </div>
  </div>
  <script src="${scriptUri}"></script>
</body>
</html>`;
  }
}
