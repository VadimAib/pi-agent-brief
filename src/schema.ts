/**
 * schema.ts — the JSON schemas of the two tools, extracted from `index.ts` (Q104/Q111).
 *
 * Pure data: no host import, no logic. `index.ts` registers the tools with these schemas,
 * and `prepareArguments` repairs a JSON-string array before validation (Q109).
 */
import { Type } from "typebox";

/** Schema fragment for a confinement level (Q-confinement). */
const confinementSchema = Type.Optional(
  Type.Union([Type.Literal("none"), Type.Literal("policy"), Type.Literal("kernel")], {
    description:
      "Confinement level for this child: none (no sandbox), policy (advisory in-process guard), or kernel (real process boundary, slower; requires --agent-allow-kernel). Overrides the call, the agent and the pi-confinement extension level. Absent inherits.",
  }),
);

export const agentToolParameters = Type.Object({
  agent: Type.Optional(Type.String({ description: "Agent name. Defaults to worker." })),
  task: Type.Optional(Type.String({ description: "The task for one child." })),
  label: Type.Optional(
    Type.String({ description: "Display label for a single task; defaults to the agent name." }),
  ),
  tasks: Type.Optional(
    Type.Array(
      Type.Object(
        {
          agent: Type.Optional(Type.String()),
          task: Type.String(),
          label: Type.Optional(Type.String()),
          writes: Type.Optional(
            Type.Boolean({
              description: "True if the step may write; false runs it in parallel with other steps.",
            }),
          ),
          skills: Type.Optional(
            Type.Array(Type.String(), {
              description: "Skills for this step only; unioned with agent and call-level skills.",
            }),
          ),
          model: Type.Optional(
            Type.String({
              description:
                "Model for this step only, as provider/model-id. Overrides the call, the agent and the parent session.",
            }),
          ),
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
          skills: Type.Optional(
            Type.Array(Type.String(), {
              description: "Skills for this step only; unioned with agent and call-level skills.",
            }),
          ),
          model: Type.Optional(
            Type.String({
              description:
                "Model for this step only, as provider/model-id. Overrides the call, the agent and the parent session.",
            }),
          ),
          confinement: confinementSchema,
        },
        { required: ["task"] },
      ),
      { description: "Sequential steps; each sees the previous step's output." },
    ),
  ),
  skills: Type.Optional(Type.Array(Type.String(), { description: "Skills to arm." })),
  model: Type.Optional(
    Type.String({
      description:
        "Model for every step in this call, as provider/model-id. A step's own `model` wins; absent inherits the agent's model or the parent session's.",
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Number({ description: "Wall-clock checkpoint; the session survives for resume." }),
  ),
  resume: Type.Optional(
    Type.String({
      description:
        "Session file from a previous run; reopens it instead of starting fresh. With tasks[]/chain[], pair it with resumedStepIndex.",
    }),
  ),
  resumedStepIndex: Type.Optional(
    Type.Number({
      description:
        "Which step the resume path belongs to; steps before it are skipped. Defaults to 0.",
    }),
  ),
  context: Type.Optional(
    Type.String({
      description: "Call-scoped context prepended to the child prompt: task scope, check command, known facts.",
    }),
  ),
  confinement: confinementSchema,
});

export const agentResultParameters = Type.Object({
  jobId: Type.Optional(Type.String({ description: "Job id returned by a background agent call." })),
  cancel: Type.Optional(
    Type.Boolean({ description: "Stop a running job instead of collecting it." }),
  ),
});
