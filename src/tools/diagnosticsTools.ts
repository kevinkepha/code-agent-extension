// Diagnostics tools — collects and formats VS Code language-server errors and warnings so the agent can see and fix them.
import * as vscode from "vscode";
import { resolveContainedUri } from "../security/guard";

export interface DiagnosticSummary {
  filePath: string;
  line: number;
  character: number;
  severity: string;
  message: string;
  source?: string;
}

function severityName(severity: vscode.DiagnosticSeverity): string {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return "error";
    case vscode.DiagnosticSeverity.Warning:
      return "warning";
    case vscode.DiagnosticSeverity.Information:
      return "info";
    case vscode.DiagnosticSeverity.Hint:
      return "hint";
  }
}

export function collectDiagnostics(filePath?: string): DiagnosticSummary[] {
  const entries = vscode.languages.getDiagnostics();
  const wantedUri = filePath ? resolveContainedUri(filePath)?.toString() : undefined;
  const result: DiagnosticSummary[] = [];
  for (const [uri, diagnostics] of entries) {
    if (wantedUri && uri.toString() !== wantedUri) continue;
    for (const diagnostic of diagnostics) {
      result.push({
        filePath: vscode.workspace.asRelativePath(uri),
        line: diagnostic.range.start.line + 1,
        character: diagnostic.range.start.character + 1,
        severity: severityName(diagnostic.severity),
        message: diagnostic.message,
        source: diagnostic.source,
      });
    }
  }
  return result;
}

export function formatDiagnostics(diagnostics: DiagnosticSummary[], maxEntries = 40): string {
  if (diagnostics.length === 0) return "(no diagnostics found)";
  return diagnostics
    .slice(0, maxEntries)
    .map((item) => `${item.filePath}:${item.line}:${item.character} [${item.severity}] ${item.message}${item.source ? ` (${item.source})` : ""}`)
    .join("\n");
}