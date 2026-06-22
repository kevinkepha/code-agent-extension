// Edit tools — manages proposed file changes, shows a diff to the user, and applies or rejects edits only after explicit approval.
import * as vscode from "vscode";
import { EditProposal } from "../agents/types";
import { resolveContainedUri } from "../security/guard";

// Custom URI scheme for virtual "proposal" documents — VS Code sees these as real files
// in the diff view, but they only exist in memory and are never written to disk.
export const PROPOSAL_SCHEME = "code-agent-proposal";

/** Serves the "proposed new content" side of the diff view from memory. */
export class ProposalContentProvider implements vscode.TextDocumentContentProvider {
  private contents = new Map<string, string>();
  private onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  // VS Code listens to this event to re-fetch content when the proposed text changes.
  onDidChange = this.onDidChangeEmitter.event;

  set(uri: vscode.Uri, content: string) {
    this.contents.set(uri.toString(), content);
    // Notify VS Code that this virtual document has new content to display.
    this.onDidChangeEmitter.fire(uri);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? "";
  }
}

/** Opens a side-by-side diff: current file on disk vs. the proposed content. */
export async function showProposalDiff(
  proposal: EditProposal,
  provider: ProposalContentProvider
): Promise<vscode.Uri | undefined> {
  // Security check — refuse any path that escapes the workspace folder.
  const originalUri = resolveContainedUri(proposal.filePath);
  if (!originalUri) {
    vscode.window.showErrorMessage(
      `Code Agent: refused to propose an edit outside the open workspace folder ("${proposal.filePath}").`
    );
    return undefined;
  }

  // The timestamp query param (?t=...) busts the URI cache so VS Code always fetches fresh content
  // when multiple proposals are shown in sequence for the same file.
  const proposalUri = vscode.Uri.parse(
    `${PROPOSAL_SCHEME}:/${encodeURIComponent(proposal.filePath)}?t=${Date.now()}`
  );
  provider.set(proposalUri, proposal.newContent);

  let exists = true;
  try {
    await vscode.workspace.fs.stat(originalUri);
  } catch {
    exists = false;
  }

  const leftUri = exists
    ? originalUri
    : vscode.Uri.parse(
        `${PROPOSAL_SCHEME}:/__new__/${encodeURIComponent(proposal.filePath)}?t=${Date.now()}&side=before`
      );
  if (!exists) {
    // New file preview: left side is intentionally empty so the diff renders creation cleanly.
    provider.set(leftUri, "");
  }

  // This is the key UX moment: the user sees a real VS Code diff tab (left = current, right = proposed).
  // Nothing is written to disk yet — the user must click Accept in the chat panel.
  await vscode.commands.executeCommand(
    "vscode.diff",
    leftUri,
    proposalUri,
    `Code Agent proposal — ${proposal.filePath}`
  );

  return originalUri;
}

/** Writes the proposed content to disk via a WorkspaceEdit. Only call after explicit approval. */
export async function applyProposal(
  originalUri: vscode.Uri,
  proposal: EditProposal
): Promise<void> {
  const edit = new vscode.WorkspaceEdit();

  // Support creating brand-new files — not just editing existing ones.
  let exists = true;
  try {
    await vscode.workspace.fs.stat(originalUri);
  } catch {
    exists = false;
  }

  if (!exists) {
    // New file: create it and insert the full content at position 0.
    edit.createFile(originalUri, { ignoreIfExists: true });
    edit.insert(originalUri, new vscode.Position(0, 0), proposal.newContent);
  } else {
    // Existing file: replace the entire document content in one atomic edit.
    const doc = await vscode.workspace.openTextDocument(originalUri);
    const fullRange = new vscode.Range(
      doc.positionAt(0),
      doc.positionAt(doc.getText().length)
    );
    edit.replace(originalUri, fullRange, proposal.newContent);
  }

  // applyEdit goes through VS Code's undo stack — the user can Ctrl+Z to reverse it.
  const ok = await vscode.workspace.applyEdit(edit);
  if (!ok) {
    throw new Error("VS Code rejected the workspace edit.");
  }
  // Save immediately so the language server picks up the changes for diagnostics.
  const doc = await vscode.workspace.openTextDocument(originalUri);
  await doc.save();
}
