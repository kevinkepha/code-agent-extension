// The planner agent — takes the user's request and breaks it into a short ordered list of steps before handing off to the coder agent.
import { getClient, getConfig } from "../openaiClient";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { PlanStep } from "./types";

// This system prompt is what makes this a "planner" rather than a direct coder.
// It instructs the model to think first, decompose the task, and return structured JSON
// instead of jumping straight into writing code — which is what makes multi-step tasks reliable.
const PLANNER_SYSTEM = [
  "You are the planning agent in a two-agent coding assistant.",
  "Given the user's request and workspace context, break it into 1-4 small, concrete, ordered steps that a second agent (with file read/edit/run access) will execute one at a time.",
  "Keep steps concrete and scoped to one file or one action where possible, e.g. 'Add input validation to borrow() in q1.py' or 'Run q1.py to confirm it still works'.",
  "If the request is simple enough to be one step, return exactly one step.",
  "If the request is a question that needs no code change (e.g. 'what does this function do'), return an empty steps array — the coder agent will just answer directly.",
  // Force structured output so the response is always machine-parseable, never free prose.
  "Respond with ONLY a JSON object: {\"steps\": [{\"title\": string, \"detail\": string}]}. No markdown fences, no commentary outside the JSON.",
].join(" ");

/**
 * Produces a short plan for a user request. Never touches files or runs
 * anything — this is a single, fast, tool-free completion.
 */
export async function createPlan(
  userMessage: string,
  contextBlock: string
): Promise<PlanStep[]> {
  const { model, fallbackModels } = getConfig();
  const openai = getClient();

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: PLANNER_SYSTEM },
    // Include the full workspace context so the planner can make informed decisions about scope.
    { role: "user", content: `${userMessage}\n\n---\n${contextBlock}` },
  ];

  let raw = "{}";
  try {
    // Model fallback: try the primary model first, then each fallback in order.
    // This means the extension keeps working even if one model is rate-limited or unavailable.
    const models = [model, ...fallbackModels.filter((item) => item !== model)];
    let completed = false;
    let lastError: unknown;
    for (const candidateModel of models) {
      try {
        const completion = await openai.chat.completions.create({
          model: candidateModel,
          messages,
          // response_format forces the model to return valid JSON — no markdown fences or prose.
          response_format: { type: "json_object" },
        });
        raw = completion.choices[0]?.message?.content ?? "{}";
        completed = true;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!completed) {
      throw lastError instanceof Error ? lastError : new Error("All model candidates failed.");
    }
  } catch {
    // If planning fails entirely, return an empty plan — the coder agent will handle it as a single step.
    return [];
  }

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.steps)) {
      // Filter out any malformed steps — the model sometimes returns incomplete objects.
      return parsed.steps.filter(
        (s: any) => s && typeof s.title === "string" && typeof s.detail === "string"
      );
    }
  } catch {
    // fall through to empty plan
  }
  return [];
}
