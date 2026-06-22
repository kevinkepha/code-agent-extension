// Reads extension configuration and exposes a shared OpenAI client instance used by both agents.
import * as vscode from "vscode";
import OpenAI from "openai";

export function getConfig() {
  const cfg = vscode.workspace.getConfiguration("codeAgent");
  const fallbackModelsRaw = cfg.get<string>("fallbackModels") || "";
  return {
    apiKey: process.env.OPENAI_API_KEY || cfg.get<string>("openaiApiKey") || "",
    model: cfg.get<string>("model") || "gpt-4.1",
    maxContextChars: cfg.get<number>("maxContextChars") ?? 12000,
    useDockerSandbox: cfg.get<boolean>("useDockerSandbox") ?? false,
    sandboxContainerName: cfg.get<string>("sandboxContainerName") || "code-agent-sandbox",
    sandboxWorkspaceMount: cfg.get<string>("sandboxWorkspaceMount") || "/workspace",
    sandboxExecutionMode: cfg.get<string>("sandboxExecutionMode") || "auto",
    sandboxWslCommand: cfg.get<string>("sandboxWslCommand") || "wsl",
    sandboxDockerCommand: cfg.get<string>("sandboxDockerCommand") || "docker",
    fallbackModels: fallbackModelsRaw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  };
}

let client: OpenAI | undefined;

export function getClient(): OpenAI {
  const { apiKey } = getConfig();
  if (!apiKey) {
    throw new Error(
      "No OpenAI API key found. Set the OPENAI_API_KEY environment variable, or set codeAgent.openaiApiKey in settings."
    );
  }
  if (!client) {
    client = new OpenAI({ apiKey });
  }
  return client;
}
