// Semantic context tools — ranks and excerpts the most relevant workspace files based on token overlap with the user's query.
import * as vscode from "vscode";
import { readWorkspaceFile } from "./fileTools";
import { resolveContainedUri } from "../security/guard";

export interface RankedContextItem {
  filePath: string;
  score: number;
  excerpt: string;
}

const TOKEN_RE = /[A-Za-z0-9_]{3,}/g;
const MAX_CANDIDATES = 120;

function tokenize(text: string): string[] {
  return text.toLowerCase().match(TOKEN_RE) ?? [];
}

function scoreText(queryTokens: string[], text: string): number {
  const haystack = text.toLowerCase();
  let score = 0;
  for (const token of queryTokens) {
    if (haystack.includes(token)) {
      score += token.length >= 8 ? 3 : 1;
    }
  }
  return score;
}

export async function rankWorkspaceFiles(query: string): Promise<RankedContextItem[]> {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return [];

  const uris = await vscode.workspace.findFiles("**/*", "{**/node_modules/**,**/.git/**,**/out/**,**/dist/**,**/*.lock,**/package-lock.json}", MAX_CANDIDATES);
  const ranked: RankedContextItem[] = [];

  for (const uri of uris) {
    const relativePath = vscode.workspace.asRelativePath(uri);
    if (!resolveContainedUri(relativePath)) continue;
    const content = await readWorkspaceFile(relativePath);
    const score = scoreText(queryTokens, relativePath) * 2 + scoreText(queryTokens, content);
    if (score > 0) {
      ranked.push({
        filePath: relativePath,
        score,
        excerpt: content.slice(0, 400).replace(/\s+/g, " "),
      });
    }
  }

  return ranked.sort((a, b) => b.score - a.score).slice(0, 12);
}

export async function buildSemanticContext(query: string): Promise<string> {
  const ranked = await rankWorkspaceFiles(query);
  if (ranked.length === 0) return "(no relevant files found)";
  return ranked
    .map((item) => `- ${item.filePath} [score=${item.score}]\n  ${item.excerpt}`)
    .join("\n");
}