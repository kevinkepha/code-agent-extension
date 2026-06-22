// Symbol tools — exposes go-to-definition, find-references, rename, and code-action capabilities from the language server to the agent.
import * as vscode from "vscode";
import { resolveContainedUri } from "../security/guard";

export interface SymbolLocationSummary {
  filePath: string;
  line: number;
  character: number;
  preview: string;
}

function toSummary(uri: vscode.Uri, position: vscode.Position, preview: string): SymbolLocationSummary {
  return {
    filePath: vscode.workspace.asRelativePath(uri),
    line: position.line + 1,
    character: position.character + 1,
    preview,
  };
}

async function openDocument(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
  try {
    return await vscode.workspace.openTextDocument(uri);
  } catch {
    return undefined;
  }
}

export async function findDefinition(filePath: string, position: vscode.Position): Promise<SymbolLocationSummary[]> {
  const uri = resolveContainedUri(filePath);
  if (!uri) return [];
  const doc = await openDocument(uri);
  if (!doc) return [];
  const defs = await vscode.commands.executeCommand<vscode.Location[] | undefined>(
    "vscode.executeDefinitionProvider",
    uri,
    position
  );
  if (!defs || defs.length === 0) return [];
  return defs.slice(0, 20).map((location) => {
    const lineText = doc.lineAt(Math.min(location.range.start.line, doc.lineCount - 1))?.text ?? "";
    return toSummary(location.uri, location.range.start, lineText.trim().slice(0, 200));
  });
}

export async function findReferences(filePath: string, position: vscode.Position): Promise<SymbolLocationSummary[]> {
  const uri = resolveContainedUri(filePath);
  if (!uri) return [];
  const refs = await vscode.commands.executeCommand<vscode.Location[] | undefined>(
    "vscode.executeReferenceProvider",
    uri,
    position
  );
  if (!refs || refs.length === 0) return [];
  const summaries: SymbolLocationSummary[] = [];
  for (const location of refs.slice(0, 50)) {
    const doc = await openDocument(location.uri);
    const lineText = doc ? doc.lineAt(Math.min(location.range.start.line, doc.lineCount - 1)).text : "";
    summaries.push(toSummary(location.uri, location.range.start, lineText.trim().slice(0, 200)));
  }
  return summaries;
}

export async function renameSymbol(filePath: string, position: vscode.Position, newName: string): Promise<boolean> {
  const uri = resolveContainedUri(filePath);
  if (!uri) return false;
  const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
    "vscode.prepareRename",
    uri,
    position
  );
  if (edit === undefined) {
    return false;
  }
  const workspaceEdit = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
    "vscode.executeDocumentRenameProvider",
    uri,
    position,
    newName
  );
  if (!workspaceEdit) return false;
  return vscode.workspace.applyEdit(workspaceEdit);
}

export async function listCodeActions(filePath: string, range: vscode.Range): Promise<string[]> {
  const uri = resolveContainedUri(filePath);
  if (!uri) return [];
  const actions = await vscode.commands.executeCommand<vscode.CodeAction[] | undefined>(
    "vscode.executeCodeActionProvider",
    uri,
    range,
    vscode.CodeActionKind.QuickFix.value
  );
  return (actions ?? []).slice(0, 20).map((action) => action.title);
}