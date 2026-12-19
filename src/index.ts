/**
 * index.ts — wiring and lifecycle only. No logic of its own: every decision lives in a
 * module that can be tested without a host, and this file only connects them.
 *
 * It plays two roles, because the same extension is loaded in the parent and in the child:
 *
 *   Parent — registers the `brief` tool and the `/agents` command, owns the session budget
 *            and the mention cache, and hands the permission rules to each child.
 *   Child  — when `PI_AGENT_BRIEF_RULES` is set, reads the rules at `session_start` and
 *            enforces them in the `tool_call` hook.
 *
 * The child role is why `readRulesFile` treats a set-but-unreadable variable as an error:
 * a child that silently ran with no rules would be a permission bypass.
 */

import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
  RpcClient,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { discoverAgents, type AgentConfig } from "./agents.ts";
import {
  DEFAULT_SESSION_BUDGET,
  MAX_COST_FLAG,
  MAX_TOKENS_FLAG,
  emptyBudget,
  formatCost,
  type BudgetScope,
} from "./budget.ts";
import { describeDecision, evaluatePermission, type PermissionRule } from "./permissions.ts";
import { appendBudget, appendChildUsage, appendRun, restoreBudget } from "./records.ts";
import { briefOutputSchema, formatResult, type BriefOutcome } from "./result.ts";
import {
  RULES_ENV,
  buildArgs,
  readRulesFile,
  runChild,
  writeRulesFile,
  type ChildClient,
} from "./runner.ts";
import { createMentionCache, discoverSkills, planSkills, PACKAGE_SKILLS_DIR } from "./skills.ts";
import { executePlan, MAX_CONCURRENT, MAX_CONCURRENT_FLAG, MAX_STEPS, planBrief, type DispatchDeps } from "./tool.ts";
import { agentsListing, createConversationStore, renderCall, renderResult, type BriefDetails } from "./ui.ts";

/** Read a numeric flag, ignoring anything that is not a positive number. */
function numericFlag(pi: ExtensionAPI, name: string): number | undefined {
  const raw = pi.getFlag(name);
  const value = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : undefined;
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** This package's entry point, resolved from this module, so the child loads the same code. */
const EXTENSION_ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url));

/** The package's prompt templates, registered with the host via `resources_discover` (Q51). */
const PACKAGE_PROMPTS_DIR = fileURLToPath(new URL("../prompts", import.meta.url));

export default function briefExtension(pi: ExtensionAPI): void {
  const mentionCache = createMentionCache();
  const conversations = createConversationStore();

  let agents: AgentConfig[] = [];
  let sessionRules: PermissionRule[] = [];
  let rulesError: string | undefined;
  let lastUserPrompt = "";
  let childTemperature: number | undefined;
  let childSeed: number | undefined;
  const counter = { state: emptyBudget() };

  const sessionLimits = (): BudgetScope => {
    const maxTokens = numericFlag(pi, MAX_TOKENS_FLAG) ?? DEFAULT_SESSION_BUDGET.maxTokens;
    const maxCostUsd = numericFlag(pi, MAX_COST_FLAG);
    return maxCostUsd === undefined ? { maxTokens } : { maxTokens, maxCostUsd };
  };

  pi.registerFlag(MAX_TOKENS_FLAG, {
    description: "Per-session token ceiling for brief (default 1000000)",
    type: "string",
  });
  pi.registerFlag(MAX_COST_FLAG, {
    description: "Per-session USD ceiling for brief, enforced only when the provider reports cost",
    type: "string",
  });
  pi.registerFlag(MAX_CONCURRENT_FLAG, {
    description: "Maximum concurrent brief children (default 4, ceiling 8)",
    type: "string",
  });

  /** Concurrency limit for `tasks[]`, from the flag, clamped to the step ceiling (Q10=b). */
  const concurrency = (): number => {
    const value = numericFlag(pi, MAX_CONCURRENT_FLAG);
    return value === undefined ? MAX_CONCURRENT : Math.min(value, MAX_STEPS);
  };

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    agents = discoverAgents(ctx.cwd, getAgentDir()).agents;

    // Child role: the parent left rules behind for us.
    const handoff = readRulesFile(process.env[RULES_ENV]);
    if (handoff !== undefined) {
      if ("error" in handoff) {
        rulesError = handoff.error;
        sessionRules = [];
      } else {
        rulesError = undefined;
        sessionRules = handoff.file.rules;
      }

      // Child role: temperature/seed are passed by the parent via env (Q49).
      const rawTemp = process.env.PI_AGENT_BRIEF_TEMPERATURE;
      const rawSeed = process.env.PI_AGENT_BRIEF_SEED;
      if (rawTemp !== undefined) {
        const t = Number(rawTemp);
        if (Number.isFinite(t) && t >= 0 && t <= 2) childTemperature = t;
      }
      if (rawSeed !== undefined) {
        const s = Number(rawSeed);
        if (Number.isFinite(s) && Number.isInteger(s) && s >= 0) childSeed = s;
      }
    }

    // Parent role: recover the session budget from the branch, never from message sums.
    const restored = restoreBudget(ctx.sessionManager.getBranch() as never);
    if ("error" in restored) {
      // A corrupt record means the spend is unknown. Refusing is the only safe answer.
      rulesError = restored.error;
    } else {
      counter.state = restored.state;
    }
  });

  // Child role: force the agent's temperature/seed on the provider payload (Q49).
  // Registered once at factory level, so repeated `session_start` (reload, new, resume)
  // never stacks duplicate handlers. In the parent role both values stay undefined and
  // the payload passes through untouched.
  pi.on("before_provider_request", async (event) => {
    if (childTemperature === undefined && childSeed === undefined) return;
    const payload = event.payload as Record<string, unknown>;
    if (childTemperature !== undefined) payload.temperature = childTemperature;
    if (childSeed !== undefined) payload.seed = childSeed;
    return payload;
  });

  // The host discovers package-shipped resources via `resources_discover` (Q51):
  // `/implement-and-review` and the `review-checklist` skill work without any `.pi/` copy.
  pi.on("resources_discover", async () => ({
    promptPaths: [PACKAGE_PROMPTS_DIR],
    skillPaths: [PACKAGE_SKILLS_DIR],
  }));

  pi.on("before_agent_start", async (event) => {
    // Only a user message can name a manual skill; a custom message carries no prompt text.
    if (event.messageType === "user") {
      lastUserPrompt = event.prompt;
      mentionCache.setPrompt(event.prompt);
    }
  });

  // Child role: the fine level of enforcement (Q17).
  pi.on("tool_call", async (event) => {
    if (rulesError !== undefined) {
      return { block: true, reason: `permission rules are unusable: ${rulesError}` };
    }
    if (sessionRules.length === 0) return;

    const input = event.input as Record<string, unknown>;
    const path = typeof input.path === "string" ? input.path : undefined;
    const command = typeof input.command === "string" ? input.command : undefined;
    const resource = path ?? command;
    if (resource === undefined) return;

    const decision = evaluatePermission(sessionRules, {
      action: event.toolName,
      resource,
      kind: path !== undefined ? "path" : "command",
      cwd: process.cwd(),
    });
    if (decision.effect === "deny") {
      return { block: true, reason: describeDecision(decision, {
        action: event.toolName,
        resource,
        kind: path !== undefined ? "path" : "command",
        cwd: process.cwd(),
      }) };
    }
  });

  pi.registerCommand("agents", {
    description: "List the agents available to brief",
    handler: async (_args, ctx) => {
      ctx.ui.notify(agentsListing(agents), "info");
    },
  });

  pi.registerTool({
    name: "brief",
    label: "Brief",
    description:
      "Delegate a task to an isolated Pi session and get a bounded digest back. Every run has a hard cost ceiling and reports exact token and cost figures. " +
      "Available agents: scout (read-only codebase exploration), worker (general-purpose default, no domain), reviewer (read-only code review). " +
      "Use /agents to list all available agents.",
    parameters: Type.Object({
      agent: Type.Optional(Type.String({ description: "Agent name. Defaults to worker." })),
      task: Type.Optional(Type.String({ description: "The task for one child." })),
      tasks: Type.Optional(
        Type.Array(
          Type.Object(
            {
              agent: Type.Optional(Type.String()),
              task: Type.String(),
              label: Type.Optional(Type.String()),
            },
            { required: ["task"] },
          ),
          { description: "Independent tasks, up to 8, four at a time." },
        ),
      ),
      chain: Type.Optional(
        Type.Array(
          Type.Object(
            {
              agent: Type.Optional(Type.String()),
              task: Type.String(),
              label: Type.Optional(Type.String()),
            },
            { required: ["task"] },
          ),
          { description: "Sequential steps; each sees the previous step's output." },
        ),
      ),
      skills: Type.Optional(Type.Array(Type.String(), { description: "Skills to arm." })),
      maxTokens: Type.Optional(Type.Number({ description: "Per-call token ceiling." })),
      maxCostUsd: Type.Optional(Type.Number({ description: "Per-call USD ceiling." })),
      timeoutMs: Type.Optional(
        Type.Number({ description: "Wall-clock checkpoint; the session survives for resume." }),
      ),
    }),
    outputSchema: briefOutputSchema,
    promptSnippet: "brief: delegate to an isolated agent with a hard cost ceiling",
    promptGuidelines: [
      "Use brief when a task would flood the context with exploration or produce a large diff.",
      "Every brief call reports tokens and cost; check them before starting more work.",
      "Call /agents to see the full list of available agents before choosing one.",
    ],

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const planned = planBrief(params);
      if ("error" in planned) {
        return {
          content: [{ type: "text", text: `brief: ${planned.error}` }],
          details: {},
          isError: true,
        };
      }
      const plan = planned.plan;

      const skills = discoverSkills(ctx.cwd, getAgentDir());
      const deps: DispatchDeps = {
        cwd: ctx.cwd,
        sessionLimits: sessionLimits(),
        counter,
        maxConcurrent: concurrency(),
        resolveAgent: (name) => agents.find((agent) => agent.name === name),
        skillPointers: (agent, callSkills) =>
          planSkills(skills.skills, agent.skills, callSkills, lastUserPrompt).pointers,
        createClient: (agent) => createClient(agent, ctx.cwd),
        runChild,
        now: () => Date.now(),
      };

      const result = await executePlan(plan, deps);

      if (result.refused !== undefined) {
        return {
          content: [{ type: "text", text: `brief: ${result.refused}` }],
          details: {},
          isError: true,
        };
      }

      const blocks: string[] = [];
      let last: BriefDetails | undefined;
      for (const outcome of result.outcomes) {
        const formatted = formatResult(outcome);
        blocks.push(formatted.content);
        last = { ...formatted.structuredContent, text: outcome.text };
        conversations.add({ label: outcome.label, text: outcome.text, at: Date.now() });
        appendRun(pi, {
          label: outcome.label,
          status: outcome.status,
          tokens: outcome.tokens,
          ...(outcome.cost === undefined ? {} : { cost: outcome.cost }),
          ...(outcome.sessionFile === undefined ? {} : { sessionFile: outcome.sessionFile }),
          at: Date.now(),
        });
      }
      appendBudget(pi, counter.state);

      return {
        content: [{ type: "text", text: blocks.join("\n\n") }],
        details: last ?? {},
        structuredContent: last ?? {},
      };
    },

    renderCall: (args, theme) => renderCall(args, theme),
    renderResult: (result, options, theme) => renderResult(result.details as BriefDetails, options.expanded, theme),
  });
}

/**
 * Build a child client. The rules file is written here, so the child reads exactly the
 * rules this call was authorised with, and cleaned up when the child stops.
 *
 * `--extension` points at this package's entry, so the child enforces the rules whether or
 * not the package is installed globally.
 */
function createClient(agent: AgentConfig, cwd: string): ChildClient {
  const handoff = writeRulesFile(agent.permissions ?? [], cwd);
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...handoff.env,
  };
  if (agent.temperature !== undefined) env.PI_AGENT_BRIEF_TEMPERATURE = String(agent.temperature);
  if (agent.seed !== undefined) env.PI_AGENT_BRIEF_SEED = String(agent.seed);
  const client = new RpcClient({
    cwd,
    env,
    ...(agent.model === undefined ? {} : splitModel(agent.model)),
    args: buildArgs(agent, EXTENSION_ENTRY),
  });

  const stop = client.stop.bind(client);
  client.stop = async () => {
    try {
      await stop();
    } finally {
      handoff.cleanup();
    }
  };

  return client as unknown as ChildClient;
}

/** `provider/modelId` only — fuzzy resolution is out (Q25). */
function splitModel(model: string): { provider: string; model: string } {
  const slash = model.indexOf("/");
  if (slash <= 0) return { provider: "", model };
  return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

/** Re-exported for the entry stub and for tests that need the flag names. */
export { MAX_COST_FLAG, MAX_TOKENS_FLAG, formatCost, appendChildUsage, type BriefOutcome };
