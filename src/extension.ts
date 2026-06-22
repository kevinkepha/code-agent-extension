// Entry point of the VS Code extension — registers the webview, commands, and wires all services together on activation.
import * as vscode from "vscode";
import { ChatViewProvider } from "./webview/chatViewProvider";
import { ProposalContentProvider, PROPOSAL_SCHEME } from "./tools/editTools";
import { PersistenceManager } from "./storage/persistenceManager";
import { AuditLogger } from "./logging/auditLogger";

export function activate(context: vscode.ExtensionContext) {
  // Holds proposed file contents in memory so the diff view can display them without touching disk.
  const proposalProvider = new ProposalContentProvider();

  // Saves conversation history to VS Code's global state so chats survive restarts.
  const persistence = new PersistenceManager(context);

  // Logs every agent action to disk — edits proposed, commands run, approvals given.
  const auditLogger = new AuditLogger(context);

  // Register the custom URI scheme ("code-agent-proposal://") that powers the diff view.
  // Without this, VS Code wouldn't know how to serve the "proposed" side of the diff.
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(PROPOSAL_SCHEME, proposalProvider)
  );

  // Register the sidebar chat panel — this is the main UI the user interacts with.
  const chatProvider = new ChatViewProvider(context.extensionUri, proposalProvider, persistence, auditLogger);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatProvider)
  );

  context.subscriptions.push(
    // Opens the sidebar panel and focuses the chat input.
    vscode.commands.registerCommand("codeAgent.openChat", async () => {
      await vscode.commands.executeCommand("workbench.view.extension.codeAgentContainer");
      await vscode.commands.executeCommand("codeAgent.chatView.focus");
    }),
    // Resets the conversation history and clears the chat UI.
    vscode.commands.registerCommand("codeAgent.clearChat", () => {
      chatProvider.clearConversation();
    }),
    // Reveals the audit log folder in the OS file explorer.
    vscode.commands.registerCommand("codeAgent.openAuditLogs", async () => {
      const dir = auditLogger.getAuditDirectory();
      if (!dir) {
        vscode.window.showErrorMessage("Code Agent: no workspace folder open for audit logs.");
        return;
      }
      const uri = vscode.Uri.file(dir);
      await vscode.workspace.fs.createDirectory(uri);
      await vscode.commands.executeCommand("revealFileInOS", uri);
    })
  );
}

// Called when the extension is unloaded — nothing to clean up beyond VS Code's subscription disposal.
export function deactivate() {}
