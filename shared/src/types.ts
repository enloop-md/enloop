import type { z } from "zod";
import type {
  stepTypeSchema,
  stepSchema,
  photoSpecSchema,
  screenshotOpSchema,
  runScreenshotSchema,
  stepGroupSchema,
  variableGeneratorSchema,
  testCaseDomainSchema,
  testCaseVariableSchema,
  testCaseVersionSchema,
  caseBookkeepingSchema,
  testCaseMetaSchema,
  commentAudienceSchema,
  runCommentSchema,
  runCommentDraftSchema,
  runStepStatusSchema,
  automatedResultSchema,
  runStepStateSchema,
  runFileSchema,
  runStepSchema,
  runStatusSchema,
  runTierSchema,
  runSchema,
  stepPatchSchema,
  freeRunFileSchema,
  runSwapSchema,
  agentQuestionFileSchema,
  agentQuestionAckSchema,
  agentQuestionProgressSchema,
  agentWatcherSchema,
  agentWatcherKindSchema,
  caseContextSchema,
  agentAnswerMetaSchema,
  agentCommandSourceFieldSchema,
  agentCommandRequestSchema,
  agentCommandStatusSchema,
} from "./schemas.js";

export type StepType = z.infer<typeof stepTypeSchema>;
/** A `### Photo` block — what the runner captures for a step. */
export type PhotoSpec = z.infer<typeof photoSpecSchema>;
/** `case` or `guide` — see `testCaseVersionSchema.kind`. */
export type CaseKind = z.infer<typeof testCaseVersionSchema>["kind"];
/** One drawn operation on a screenshot. */
export type ScreenshotOp = z.infer<typeof screenshotOpSchema>;
export type CropOp = Extract<ScreenshotOp, { tool: "crop" }>;
/** One screenshot record inside `run.json` / `free-run.json`. */
export type RunScreenshot = z.infer<typeof runScreenshotSchema>;
/** One step, parsed out of a case document's `## Steps` section. */
export type Step = z.infer<typeof stepSchema>;
export type StepGroup = z.infer<typeof stepGroupSchema>;

export type VariableGenerator = z.infer<typeof variableGeneratorSchema>;
/** One domain, parsed out of a case document's `# Domains` section. */
export type TestCaseDomain = z.infer<typeof testCaseDomainSchema>;
/** One variable, parsed out of a case document's `# Variables` section. */
export type TestCaseVariable = z.infer<typeof testCaseVariableSchema>;

/**
 * A fully self-contained version of a test case, parsed from one Markdown
 * file (`versions/vN.md`, or a verbatim copy of one as a run's frozen
 * `case.md`). `version`/`createdAt` are derived from the filename and the
 * file's mtime, not stored in the text; `changeNote` is an optional
 * `Change note: ...` line a human/tool may leave under the title.
 */
export type TestCaseVersion = z.infer<typeof testCaseVersionSchema>;

/** On-disk `meta.json` — pure extension bookkeeping, not test content. */
export type CaseBookkeeping = z.infer<typeof caseBookkeepingSchema>;

/** Composed view: bookkeeping + the current version's parsed content. */
export type TestCaseMeta = z.infer<typeof testCaseMetaSchema>;

/** Who a comment is addressed to — see `commentAudienceSchema`. */
export type CommentAudience = z.infer<typeof commentAudienceSchema>;
/** One comment a tester left on a step, and who for. */
export type RunComment = z.infer<typeof runCommentSchema>;
/** The comment being typed — stored, and counted as a comment everywhere. */
export type RunCommentDraft = z.infer<typeof runCommentDraftSchema>;

export type RunStepStatus = z.infer<typeof runStepStatusSchema>;
export type AutomatedResult = z.infer<typeof automatedResultSchema>;
/** On-disk per-step state inside `run.json` — no step-definition fields. */
export type RunStepState = z.infer<typeof runStepStateSchema>;
/** On-disk `run.json` shape. */
export type RunFile = z.infer<typeof runFileSchema>;
/** Composed step: definition (from case.md) + state (from run.json). */
export type RunStep = z.infer<typeof runStepSchema>;
export type RunStatus = z.infer<typeof runStatusSchema>;
/** How much of a case a run covers — see `runTierSchema`. */
export type RunTier = z.infer<typeof runTierSchema>;
/** Composed run: case.md + run.json merged — what store callers see. */
export type Run = z.infer<typeof runSchema>;
export type StepPatch = z.infer<typeof stepPatchSchema>;

/** One mid-run version hot-swap recorded on the run. */
export type RunSwap = z.infer<typeof runSwapSchema>;

/** On-disk `agent/questions/<id>/question.json`. */
export type AgentQuestionFile = z.infer<typeof agentQuestionFileSchema>;
/** On-disk `ack.json` — a serve pass has the question and is working. */
export type AgentQuestionAck = z.infer<typeof agentQuestionAckSchema>;
export type AgentQuestionProgress = z.infer<typeof agentQuestionProgressSchema>;
/** A channel server's kind — Claude Code loop or the enloopd daemon. */
export type AgentWatcherKind = z.infer<typeof agentWatcherKindSchema>;
/** On-disk `test-cases/<id>/context.json` — authoring provenance. */
export type CaseContext = z.infer<typeof caseContextSchema>;
/** On-disk `agent/watchers/<id>.json` — server presence for arbitration. */
export type AgentWatcher = z.infer<typeof agentWatcherSchema>;

/** What the panel learns from a fresh watcher: who serves, and which wire
 * version they speak (absent in the file = pre-versioning = 1). */
export interface AgentPresence {
  kind: AgentWatcherKind;
  protocol: number;
}
/** On-disk `answer.json` — presence marks the question answered. */
export type AgentAnswerMeta = z.infer<typeof agentAnswerMetaSchema>;
/** Which part of the case an agent command was quoted from. */
export type AgentCommandSourceField = z.infer<typeof agentCommandSourceFieldSchema>;
/** On-disk `agent/commands/<id>/request.json`. */
export type AgentCommandRequest = z.infer<typeof agentCommandRequestSchema>;
/** On-disk `status.json` for an agent command. */
export type AgentCommandStatus = z.infer<typeof agentCommandStatusSchema>;

/** Composed question: the envelope plus the ack and answer files when
 * present. `pickedUpAt` null + `answer` null = still waiting for a pass;
 * `pickedUpAt` set + `answer` null = an agent is working on it. */
export interface AgentQuestion extends AgentQuestionFile {
  pickedUpAt: string | null;
  /** Which kind of server claimed it — null while unclaimed, and for acks
   * written by skill versions that predate `by`. */
  pickedUpBy: AgentWatcherKind | null;
  /** The server's latest progress line (`progress.json`), null until it
   * writes one. Meaningful only while `answer` is null. */
  progress: { text: string; at: string } | null;
  answer: { markdown: string; meta: AgentAnswerMeta } | null;
  /** The tester took it back (`withdrawn` flag). Wins over everything else
   * in the panel: a server still working stops, an answer that landed
   * anyway is folded away. */
  withdrawn: boolean;
}

/** What the panel shows for a command. `queued` = no `status.json` yet (no
 * agent session has picked it up); `stopping` = a kill was requested and
 * the agent has not yet honored it. */
export type AgentCommandDisplay = "queued" | "running" | "stopping" | "exited" | "killed" | "refused";

/** Composed command: request + state derived across the agent-written
 * `status.json` and the wrapper-written `exit-code` (which outranks it for
 * completion — see `agentCommandStatusSchema`). */
export interface AgentCommand extends AgentCommandRequest {
  display: AgentCommandDisplay;
  exitCode: number | null;
  reason: string | null;
  /** Tail of `output.log`, capped by the store; "" before any output. */
  logTail: string;
}

/** On-disk `free-run.json` shape — metadata for an unscripted verification session. */
export type FreeRunFile = z.infer<typeof freeRunFileSchema>;
/** Composed free run: metadata + the raw textarea content from `notes.md`. */
export interface FreeRun extends FreeRunFile {
  notes: string;
}

export interface TestCaseSummary {
  id: string;
  title: string;
  /** `@project` from the current version — the app under test. Empty when
   * the document declares none. */
  project: string;
  description: string;
  tags: string[];
  currentVersion: string;
  updatedAt: string;
  archived: boolean;
  /** Present when the case came in as a dropped file — see `meta.json`. */
  imported?: { at: string; file: string };
  /** Set when this case lives inside a suite folder rather than standalone. */
  suiteId?: string;
}

/** A suite: a physical folder holding a `suite.md` (shared prep steps,
 * variables, dependencies, prerequisites) plus its case subfolders. */
export interface SuiteSummary {
  id: string;
  title: string;
  /** `@project` from `suite.md` — the app under test. */
  project: string;
  description: string;
  tags: string[];
  caseCount: number;
  archived: boolean;
}

export interface VersionSummary {
  version: string;
  changeNote: string;
  createdAt: string;
  stepCount: number;
  /** False when the text of this version can no longer be read — a storage
   * that keeps old text elsewhere (Notion's page history) has lost it.
   * Absent = available. */
  available?: boolean;
  /** Who made the version, where the storage records it. */
  author?: string;
}

export interface RunSummary {
  id: string;
  testCaseId: string;
  testCaseVersion: string;
  testCaseTitle: string;
  status: RunStatus;
  /** Quick and full runs are different evidence; a history that cannot tell
   * them apart reads a quick pass as a full one. */
  tier: RunTier;
  startedAt: string;
  finishedAt: string | null;
  stepCount: number;
  passCount: number;
  failCount: number;
  /** Steps the tester marked as a warning: passed, but with something worth
   * saying. Counted here so a summary can show the whole verdict without
   * loading the run — a run with warnings is not the same as a clean one. */
  warnCount: number;
  /** Steps that finished the run skipped — extra steps left at their default,
   * and ordinary steps the tester declined. Counted so a summary can tell
   * "5/5 passed, 2 skipped" apart from a run that was abandoned midway. */
  skipCount: number;
  /** Screenshots in the run — the way to find the run worth exporting as
   * a guide from a list. */
  screenshots: number;
}
