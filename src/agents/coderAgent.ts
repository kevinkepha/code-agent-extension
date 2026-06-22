// The coder agent — drives the multi-step tool-use loop that reads files, proposes edits, and runs commands to fulfil a task.
import * as vscode from "vscode";
import { getClient, getConfig } from "../openaiClient";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import { listWorkspaceFiles, readWorkspaceFile } from "../tools/fileTools";
import { collectDiagnostics, formatDiagnostics } from "../tools/diagnosticsTools";
import { buildSemanticContext } from "../tools/semanticContextTools";
import { findDefinition, findReferences, renameSymbol, listCodeActions } from "../tools/symbolTools";
import { AgentTurnResult, CommandProposal, EditProposal, StreamCallback } from "./types";

// ── Tool definitions ──────────────────────────────────────────────────────────
// Each tool below is a JSON Schema description sent to the OpenAI API.
// The model decides which tool to call based on the description text —
// so the description IS the behaviour: write it well and the agent acts correctly.

// propose_edit: the only way the agent can change files.
// It sends the FULL new content, never a diff, so there's no ambiguity.
const PROPOSE_EDIT_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "propose_edit",
    description:
      "Propose a full replacement of the contents of a single file. The user will see a diff and explicitly accept or reject it before anything is written to disk. Only call this when you are ready to show concrete code, not for plain discussion.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Workspace-relative path of the file to edit." },
        newContent: { type: "string", description: "The complete new contents of the file." },
        explanation: { type: "string", description: "One or two sentences on what changed and why." },
      },
      required: ["filePath", "newContent", "explanation"],
    },
  },
};

// run_command: the only way the agent can execute shell commands.
// Always requires explicit user approval before anything runs.
const RUN_COMMAND_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "run_command",
    description:
      "Propose a shell command to run in the workspace, e.g. to execute a test suite or run a script after an edit. The user sees the exact command and an explanation and must explicitly approve it before it runs. Use this to verify an edit you just proposed, not for unrelated operations.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The exact shell command to run." },
        cwd: {
          type: "string",
          description: "Workspace-relative working directory. Omit to use the workspace root.",
        },
        explanation: { type: "string", description: "One sentence on why this should run now." },
      },
      required: ["command", "explanation"],
    },
  },
};

// list_files / read_file: read-only tools that resolve instantly with no approval.
// The model uses these to "look around" the workspace before making changes.
const LIST_FILES_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "list_files",
    description:
      "List file paths in the open workspace, optionally filtered by a glob pattern. Read-only, runs immediately without approval.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Optional glob, e.g. 'src/**/*.ts'. Omit to list everything." },
      },
    },
  },
};

const READ_FILE_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "read_file",
    description:
      "Read the contents of a single file by its workspace-relative path. Read-only, runs immediately without approval.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Workspace-relative path of the file to read." },
      },
      required: ["filePath"],
    },
  },
};

const GET_DIAGNOSTICS_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "get_diagnostics",
    description: "Return current diagnostics from the Problems panel, optionally filtered to one file.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Optional workspace-relative file path." },
      },
    },
  },
};

const SYMBOL_LOOKUP_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "symbol_lookup",
    description: "Find definitions, references, and code actions for a symbol near the given location.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string" },
        line: { type: "number" },
        character: { type: "number" },
      },
      required: ["filePath", "line", "character"],
    },
  },
};

const SYMBOL_RENAME_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "symbol_rename",
    description: "Rename a symbol across the workspace using language-server support.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string" },
        line: { type: "number" },
        character: { type: "number" },
        newName: { type: "string" },
      },
      required: ["filePath", "line", "character", "newName"],
    },
  },
};

const CONTEXT_SEARCH_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "search_context",
    description: "Return the most relevant workspace files for a given query.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
      },
      required: ["query"],
    },
  },
};

export function buildSystemMessage(): ChatCompletionMessageParam {
  return {
    role: "system",
    content: [
      "You are the coding agent in a two-agent system embedded in VS Code. A planning agent has already broken the user's overall request into steps; you are given one step at a time (or the whole request if it's simple), plus the active file and a workspace file listing as context.",
      "If you need to see a file other than the active one, call read_file with its workspace-relative path — this runs immediately, no approval needed, since it's read-only. Call list_files first if you're not sure of the exact path.",
      "When a code change is needed, call propose_edit with the FULL new file contents, not a diff or partial snippet.",
      "If it would help to verify a change (e.g. running a test file or script), call run_command — but only after the relevant edit has already been approved, never in the same turn as propose_edit.",
      "Never claim you edited a file or ran a command directly — the host always asks the human to approve propose_edit and run_command first, and tells you the outcome afterward.",
      "If the current step is just a question, answer in plain text without calling propose_edit or run_command.",
      "Keep prose responses brief — a sentence or two — since the user is watching this stream live.",
    ].join(" "),
  };
}

export function buildContextBlock(
  filePath: string | undefined,
  fileContent: string | undefined,
  fileTree?: string,
  diagnostics?: string,
  semanticContext?: string
): string {
  const { maxContextChars } = getConfig();
  const activeFileSection =
    !filePath || !fileContent
      ? "(No active file open in the editor.)"
      : (() => {
          const truncated =
            fileContent.length > maxContextChars
              ? fileContent.slice(0, maxContextChars) + "\n...[truncated]"
              : fileContent;
          return `Active file: ${filePath}\n\`\`\`\n${truncated}\n\`\`\``;
        })();
  const treeSection = fileTree ? `Workspace files:\n${fileTree}` : "";
  const diagnosticsSection = diagnostics ? `Diagnostics:\n${diagnostics}` : "";
  const semanticSection = semanticContext ? `Relevant files:\n${semanticContext}` : "";
  return [activeFileSection, treeSection, diagnosticsSection, semanticSection].filter(Boolean).join("\n\n");
}

export function appendToolResult(
  history: ChatCompletionMessageParam[],
  toolCallId: string,
  resultText: string
): ChatCompletionMessageParam[] {
  return [
    ...history,
    { role: "tool", tool_call_id: toolCallId, content: resultText } as ChatCompletionMessageParam,
  ];
}

function describeToolStart(name: string): string {
  switch (name) {
    case "list_files":
      return "Looking through the workspace...";
    case "read_file":
      return "Reading a file...";
    case "propose_edit":
      return "Preparing a code change...";
    case "run_command":
      return "Preparing a command...";
    default:
      return `Calling ${name}...`;
  }
}

function describeToolDone(name: string): string {
  switch (name) {
    case "list_files":
      return "Finished listing files.";
    case "read_file":
      return "Finished reading file.";
    default:
      return `Completed ${name}.`;
  }
}

async function streamOneCompletion(
  history: ChatCompletionMessageParam[],
  onEvent?: StreamCallback
): Promise<{
  message: ChatCompletionMessageParam;
  toolCall?: { id: string; name: string; arguments: string };
}> {
  const { model } = getConfig();
  const openai = getClient();

  const stream = await openai.chat.completions.create({
    model,
    messages: history,
    tools: [PROPOSE_EDIT_TOOL, RUN_COMMAND_TOOL, LIST_FILES_TOOL, READ_FILE_TOOL],
    tool_choice: "auto",
    parallel_tool_calls: false,
    stream: true,
  });

  let content = "";
  let toolCallId: string | undefined;
  let toolName: string | undefined;
  let toolArgs = "";
  let announcedTool = false;

  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta;
    if (!delta) continue;

    if (delta.content) {
      content += delta.content;
      onEvent?.({ type: "textDelta", text: delta.content });
    }

    const tc = delta.tool_calls?.[0];
    if (tc) {
      if (tc.id) toolCallId = tc.id;
      if (tc.function?.name) {
        toolName = tc.function.name;
        if (!announcedTool) {
          onEvent?.({ type: "toolStatus", text: describeToolStart(toolName) });
          onEvent?.({ type: "activity", text: describeToolStart(toolName) });
          announcedTool = true;
        }
      }
      if (tc.function?.arguments) toolArgs += tc.function.arguments;
    }
  }

  const message: ChatCompletionMessageParam = toolCallId
    ? ({
        role: "assistant",
        content: content || null,
        tool_calls: [
          { id: toolCallId, type: "function", function: { name: toolName!, arguments: toolArgs } },
        ],
      } as any)
    : { role: "assistant", content };

  return {
    message,
    toolCall: toolCallId ? { id: toolCallId, name: toolName!, arguments: toolArgs } : undefined,
  };
}

// Maximum number of tool calls the agent can chain before we force a stop.
// This prevents infinite loops if the model gets stuck in a read-file cycle.
const MAX_TOOL_HOPS = 6;

/**
 * Runs one agent turn, streaming text as it arrives via onEvent. Read-only
 * tool calls (list_files / read_file) are resolved internally and looped
 * automatically, up to MAX_TOOL_HOPS. Returns as soon as the model produces
 * plain text, or a propose_edit / run_command call that needs human approval.
 */
export async function runAgentTurn(
  history: ChatCompletionMessageParam[],
  onEvent?: StreamCallback
): Promise<AgentTurnResult> {
  let currentHistory = history;

  // This is the core agent loop. Each iteration sends the current history to the model
  // and handles the response. Read-only tools (list_files, read_file, get_diagnostics,
  // search_context, symbol_lookup) are resolved automatically and the loop continues.
  // The loop exits as soon as the model either:
  //   a) Returns plain text (the agent has answered or summarised)
  //   b) Calls propose_edit or run_command (requires human approval — we bubble it up)
  for (let hop = 0; hop < MAX_TOOL_HOPS; hop++) {
    const { message, toolCall } = await streamOneCompletion(currentHistory, onEvent);
    currentHistory = [...currentHistory, message];

    // No tool call means the model produced a plain-text final answer.
    if (!toolCall) {
      const text = (message as any).content as string | undefined;
      return {
        message: text && text.trim() ? text : "I’m here. What would you like to change?",
        history: currentHistory,
      };
    }

    // propose_edit and run_command need human approval — return immediately so the
    // chat provider can pause, show the diff/command to the user, and wait.
    if (toolCall.name === "propose_edit") {
      let args: EditProposal;
      try {
        args = JSON.parse(toolCall.arguments);
      } catch {
        return {
          message: "The model returned a malformed edit proposal. Please try rephrasing.",
          history: currentHistory,
        };
      }
      return { proposal: args, toolCallId: toolCall.id, assistantMessage: message, history: currentHistory };
    }

    if (toolCall.name === "run_command") {
      let args: CommandProposal;
      try {
        args = JSON.parse(toolCall.arguments);
      } catch {
        return {
          message: "The model returned a malformed command proposal. Please try rephrasing.",
          history: currentHistory,
        };
      }
      return { command: args, toolCallId: toolCall.id, assistantMessage: message, history: currentHistory };
    }

    if (toolCall.name === "list_files") {
      let pattern: string | undefined;
      try {
        pattern = JSON.parse(toolCall.arguments)?.pattern;
      } catch {
        pattern = undefined;
      }
      const files = await listWorkspaceFiles(pattern);
      currentHistory = appendToolResult(
        currentHistory,
        toolCall.id,
        files.length ? files.join("\n") : "(no matching files found)"
      );
      onEvent?.({ type: "activity", text: describeToolDone(toolCall.name) });
      continue;
    }

    if (toolCall.name === "get_diagnostics") {
      let filePath: string | undefined;
      try {
        filePath = JSON.parse(toolCall.arguments)?.filePath;
      } catch {
        filePath = undefined;
      }
      const diagnostics = collectDiagnostics(filePath);
      currentHistory = appendToolResult(currentHistory, toolCall.id, formatDiagnostics(diagnostics));
      continue;
    }

    if (toolCall.name === "search_context") {
      let query: string | undefined;
      try {
        query = JSON.parse(toolCall.arguments)?.query;
      } catch {
        query = undefined;
      }
      const context = query ? await buildSemanticContext(query) : "(no query provided)";
      currentHistory = appendToolResult(currentHistory, toolCall.id, context);
      continue;
    }

    if (toolCall.name === "symbol_lookup") {
      let filePath: string | undefined;
      let line = 1;
      let character = 1;
      try {
        const parsed = JSON.parse(toolCall.arguments);
        filePath = parsed.filePath;
        line = Number(parsed.line) || 1;
        character = Number(parsed.character) || 1;
      } catch {
        filePath = undefined;
      }
      if (!filePath) {
        currentHistory = appendToolResult(currentHistory, toolCall.id, "(no filePath provided)");
        continue;
      }
      const position = new vscode.Position(Math.max(0, line - 1), Math.max(0, character - 1));
      const defs = await findDefinition(filePath, position);
      const refs = await findReferences(filePath, position);
      const actions = await listCodeActions(filePath, new vscode.Range(position, position));
      const payload = [
        defs.length ? `Definitions:\n${defs.map((item) => `${item.filePath}:${item.line}:${item.character} ${item.preview}`).join("\n")}` : "Definitions:\n(no definitions found)",
        refs.length ? `References:\n${refs.map((item) => `${item.filePath}:${item.line}:${item.character} ${item.preview}`).join("\n")}` : "References:\n(no references found)",
        actions.length ? `Code actions:\n${actions.join("\n")}` : "Code actions:\n(no quick fixes found)",
      ].join("\n\n");
      currentHistory = appendToolResult(currentHistory, toolCall.id, payload);
      continue;
    }

    if (toolCall.name === "symbol_rename") {
      let filePath: string | undefined;
      let line = 1;
      let character = 1;
      let newName = "";
      try {
        const parsed = JSON.parse(toolCall.arguments);
        filePath = parsed.filePath;
        line = Number(parsed.line) || 1;
        character = Number(parsed.character) || 1;
        newName = String(parsed.newName || "");
      } catch {
        filePath = undefined;
      }
      if (!filePath || !newName) {
        currentHistory = appendToolResult(currentHistory, toolCall.id, "(missing filePath or newName)");
        continue;
      }
      const position = new vscode.Position(Math.max(0, line - 1), Math.max(0, character - 1));
      const ok = await renameSymbol(filePath, position, newName);
      currentHistory = appendToolResult(currentHistory, toolCall.id, ok ? `Renamed symbol to ${newName}.` : "Rename failed or was rejected by the language server.");
      continue;
    }

    if (toolCall.name === "read_file") {
      let filePath: string | undefined;
      try {
        filePath = JSON.parse(toolCall.arguments)?.filePath;
      } catch {
        filePath = undefined;
      }
      const content = filePath ? await readWorkspaceFile(filePath) : "(no filePath provided)";
      currentHistory = appendToolResult(currentHistory, toolCall.id, content);
      onEvent?.({ type: "activity", text: describeToolDone(toolCall.name) });
      continue;
    }

    return {
      message: `The model tried to call an unsupported tool (${toolCall.name}).`,
      history: currentHistory,
    };
  }

  return {
    message:
      "Stopped after several internal file lookups without a final answer — try a more specific question.",
    history: currentHistory,
  };
}
