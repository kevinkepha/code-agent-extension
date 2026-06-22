// Shared TypeScript interfaces and types used across both agents and the webview (proposals, turn results, message history).
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

export interface EditProposal {
  filePath: string;
  newContent: string;
  explanation: string;
}

export interface CommandProposal {
  command: string;
  cwd?: string;
  explanation: string;
}

export interface AgentTurnResult {
  /** Final assistant text for this turn, if it ended in plain text. */
  message?: string;
  /** Assistant message containing a pending tool call, when the turn pauses for approval. */
  assistantMessage?: ChatCompletionMessageParam;
  /** A proposed edit, if the model asked to make one. */
  proposal?: EditProposal;
  /** A proposed shell command, if the model asked to run one. */
  command?: CommandProposal;
  /** id of whichever tool call produced proposal/command. */
  toolCallId?: string;
  /** Updated conversation history including everything that happened this turn. */
  history: ChatCompletionMessageParam[];
}

export interface PlanStep {
  title: string;
  detail: string;
}

export type StreamEvent =
  | { type: "textDelta"; text: string }
  | { type: "toolStatus"; text: string }
  | { type: "activity"; text: string };

export type StreamCallback = (event: StreamEvent) => void;
