import type {
  OrchestrationV2PlanStep,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2UserInputQuestion,
  OrchestrationV2WebSearchResult,
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderRequestKind,
  ProviderUserInputAnswers,
  ToolActivityIcon,
  ToolActivitySource,
} from "@n1code/contracts";
import { mcpToolPresentation } from "@n1code/provider-core/server/mcpToolPresentation";
import { viewedImagePreviewPath } from "@n1code/shared/mediaPreview";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@n1code/shared/toolActivity";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { QoderCanUseToolRequest, QoderPermissionResponsePayload } from "./protocol.ts";

const MAX_PROMPT_SUMMARY_CHARS = 400;
const MAX_APPROVAL_DIFF_PREVIEW_CHARS = 1_600;
const MAX_WEB_SNIPPET_CHARS = 8_000;

const decodeRecordJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export type QoderToolItemType = Extract<
  OrchestrationV2TurnItem["type"],
  "command_execution" | "file_change" | "web_search" | "dynamic_tool"
>;

export interface QoderToolClassification {
  readonly normalizedName: string;
  readonly itemType: QoderToolItemType;
  readonly requestKind: ProviderRequestKind;
}

const KNOWN_QODER_TOOLS: Readonly<
  Record<
    string,
    {
      readonly itemType: QoderToolItemType;
      readonly requestKind: ProviderRequestKind;
    }
  >
> = {
  agent: { itemType: "dynamic_tool", requestKind: "command" },
  applypatch: { itemType: "file_change", requestKind: "file-change" },
  bash: { itemType: "command_execution", requestKind: "command" },
  bashtool: { itemType: "command_execution", requestKind: "command" },
  createfile: { itemType: "file_change", requestKind: "file-change" },
  edit: { itemType: "file_change", requestKind: "file-change" },
  editfile: { itemType: "file_change", requestKind: "file-change" },
  enterplanmode: { itemType: "dynamic_tool", requestKind: "permission" },
  execcommand: { itemType: "command_execution", requestKind: "command" },
  executecommand: { itemType: "command_execution", requestKind: "command" },
  exitplanmode: { itemType: "dynamic_tool", requestKind: "permission" },
  fetch: { itemType: "web_search", requestKind: "command" },
  find: { itemType: "dynamic_tool", requestKind: "file-read" },
  findfiles: { itemType: "dynamic_tool", requestKind: "file-read" },
  glob: { itemType: "dynamic_tool", requestKind: "file-read" },
  grep: { itemType: "dynamic_tool", requestKind: "file-read" },
  listdir: { itemType: "dynamic_tool", requestKind: "file-read" },
  ls: { itemType: "dynamic_tool", requestKind: "file-read" },
  multiedit: { itemType: "file_change", requestKind: "file-change" },
  notebookedit: { itemType: "file_change", requestKind: "file-change" },
  patch: { itemType: "file_change", requestKind: "file-change" },
  read: { itemType: "dynamic_tool", requestKind: "file-read" },
  readfile: { itemType: "dynamic_tool", requestKind: "file-read" },
  replacefilecontent: { itemType: "file_change", requestKind: "file-change" },
  runcommand: { itemType: "command_execution", requestKind: "command" },
  searchfiles: { itemType: "dynamic_tool", requestKind: "file-read" },
  shell: { itemType: "command_execution", requestKind: "command" },
  skill: { itemType: "dynamic_tool", requestKind: "permission" },
  subagent: { itemType: "dynamic_tool", requestKind: "command" },
  task: { itemType: "dynamic_tool", requestKind: "command" },
  terminal: { itemType: "command_execution", requestKind: "command" },
  todowrite: { itemType: "dynamic_tool", requestKind: "permission" },
  viewfile: { itemType: "dynamic_tool", requestKind: "file-read" },
  webfetch: { itemType: "web_search", requestKind: "command" },
  websearch: { itemType: "web_search", requestKind: "command" },
  write: { itemType: "file_change", requestKind: "file-change" },
  writefile: { itemType: "file_change", requestKind: "file-change" },
};

const READ_TOOL_NAMES = new Set(["read", "readfile", "viewfile"]);
const SEARCH_TOOL_NAMES = new Set([
  "grep",
  "glob",
  "ls",
  "listdir",
  "find",
  "findfiles",
  "searchfiles",
]);

export function normalizeQoderToolName(toolName: string): string {
  return toolName.toLowerCase().replaceAll(/[\s_-]/g, "");
}

export function isQoderAskUserQuestionTool(toolName: string): boolean {
  const normalized = normalizeQoderToolName(toolName);
  return normalized === "askuserquestion" || normalized === "requestuserinput";
}

export function isQoderExitPlanModeTool(toolName: string): boolean {
  return normalizeQoderToolName(toolName) === "exitplanmode";
}

export function isQoderTodoWriteTool(toolName: string): boolean {
  const normalized = normalizeQoderToolName(toolName);
  return normalized === "todowrite" || normalized === "writetodos";
}

export function isQoderSubagentTool(toolName: string): boolean {
  const normalized = normalizeQoderToolName(toolName);
  return normalized === "agent" || normalized === "task" || normalized === "subagent";
}

export function classifyQoderTool(toolName: string): QoderToolClassification {
  const normalizedName = normalizeQoderToolName(toolName);
  const known = KNOWN_QODER_TOOLS[normalizedName];
  if (known !== undefined) {
    return { normalizedName, ...known };
  }
  if (/^mcp_/i.test(toolName)) {
    return {
      normalizedName,
      itemType: "dynamic_tool",
      requestKind: "permission",
    };
  }
  return {
    normalizedName,
    itemType: "dynamic_tool",
    requestKind: "permission",
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(value) && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseInputRecord(input: unknown): Record<string, unknown> | undefined {
  const direct = asRecord(input);
  if (direct !== undefined) return direct;
  if (typeof input === "string" && input.trim().startsWith("{")) {
    return Option.getOrUndefined(decodeRecordJson(input));
  }
  return undefined;
}

function firstNonEmptyString(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function firstString(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

function firstInt(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isSafeInteger(value)) {
      return value;
    }
  }
  return undefined;
}

function withoutTrailingHighSurrogate(text: string): string {
  if (text.length === 0) return text;
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${withoutTrailingHighSurrogate(text.slice(0, Math.max(0, maxChars - 1)))}…`;
}

function stringifyUnknown(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: Array<string> = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
        continue;
      }
      const record = asRecord(block);
      if (!record) continue;
      if (record.type === "text" && typeof record.text === "string") {
        parts.push(record.text);
      } else if (typeof record.content === "string") {
        parts.push(record.content);
      }
    }
    return parts.join("\n");
  }
  const record = asRecord(content);
  if (record) {
    if (typeof record.text === "string") return record.text;
    const stdout = typeof record.stdout === "string" ? record.stdout : undefined;
    const stderr = typeof record.stderr === "string" ? record.stderr : undefined;
    if (stdout !== undefined || stderr !== undefined) {
      return [stdout, stderr]
        .filter((part): part is string => Boolean(part && part.length > 0))
        .join("\n");
    }
    if (typeof record.output === "string") return record.output;
    if (typeof record.content === "string") return record.content;
    if (Array.isArray(record.content)) return extractTextFromContent(record.content);
  }
  return "";
}

export interface QoderExtractedToolResult {
  readonly outputText: string;
  readonly outputValue: unknown;
  readonly exitCode: number | undefined;
  readonly diffStr: string | undefined;
  readonly isError: boolean;
}

function formatStructuredPatch(patch: unknown): string | undefined {
  if (!Array.isArray(patch) || patch.length === 0) return undefined;
  const lines: Array<string> = [];
  for (const hunk of patch) {
    const record = asRecord(hunk);
    if (!record) continue;
    const oldStart = typeof record.oldStart === "number" ? record.oldStart : undefined;
    const oldLines = typeof record.oldLines === "number" ? record.oldLines : undefined;
    const newStart = typeof record.newStart === "number" ? record.newStart : undefined;
    const newLines = typeof record.newLines === "number" ? record.newLines : undefined;
    if (
      oldStart !== undefined &&
      oldLines !== undefined &&
      newStart !== undefined &&
      newLines !== undefined
    ) {
      lines.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
    }
    if (Array.isArray(record.lines)) {
      for (const line of record.lines) {
        if (typeof line === "string") lines.push(line);
      }
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

export function extractQoderToolResultInfo(
  content: unknown,
  toolUseResult?: unknown,
  explicitIsError?: boolean,
): QoderExtractedToolResult {
  const resultRecord = asRecord(toolUseResult);
  const contentRecord = asRecord(content);
  const exitCode =
    firstInt(resultRecord, ["exitCode", "exit_code", "returnCode", "code"]) ??
    firstInt(contentRecord, ["exitCode", "exit_code", "returnCode"]);

  const diffStr =
    firstNonEmptyString(resultRecord, ["fileDiff", "diff", "diffStr", "patch"]) ??
    formatStructuredPatch(resultRecord?.structuredPatch) ??
    firstNonEmptyString(contentRecord, ["fileDiff", "diff", "diffStr", "patch"]);

  const resultText = toolUseResult !== undefined ? extractTextFromContent(toolUseResult) : "";
  const contentText = extractTextFromContent(content);
  const outputText = resultText.length > 0 ? resultText : contentText;

  const isError =
    explicitIsError === true ||
    resultRecord?.is_error === true ||
    resultRecord?.isError === true ||
    (exitCode !== undefined && exitCode !== 0);

  let outputValue: unknown = outputText.length > 0 ? outputText : undefined;
  if (outputValue === undefined && toolUseResult !== undefined) {
    outputValue = toolUseResult;
  } else if (outputValue === undefined && content !== undefined) {
    outputValue = content;
  } else if (
    typeof content !== "string" &&
    Array.isArray(content) &&
    content.some((block) => asRecord(block)?.type === "image")
  ) {
    outputValue = { content };
  }

  return {
    outputText,
    outputValue,
    exitCode,
    diffStr,
    isError,
  };
}

function countDiffChanges(diffStr: string): {
  readonly additions: number;
  readonly deletions: number;
} | null {
  let additions = 0;
  let deletions = 0;
  let sawDiffMarker = false;
  for (const line of diffStr.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      sawDiffMarker = true;
      continue;
    }
    if (line.startsWith("@@")) {
      sawDiffMarker = true;
      continue;
    }
    if (line.startsWith("+")) {
      additions += 1;
      sawDiffMarker = true;
    } else if (line.startsWith("-")) {
      deletions += 1;
      sawDiffMarker = true;
    }
  }
  return sawDiffMarker ? { additions, deletions } : null;
}

function parseWebSearchResults(
  output: unknown,
  urlFallback?: string,
): ReadonlyArray<OrchestrationV2WebSearchResult> {
  let candidate: unknown = output;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const parsed = Option.getOrUndefined(decodeUnknownJson(trimmed));
      if (parsed !== undefined) {
        candidate = parsed;
      }
    }
  }

  const record = asRecord(candidate);
  const rawList = Array.isArray(candidate)
    ? candidate
    : Array.isArray(record?.results)
      ? record.results
      : Array.isArray(record?.items)
        ? record.items
        : undefined;

  if (rawList !== undefined) {
    const results: Array<OrchestrationV2WebSearchResult> = [];
    for (const entry of rawList) {
      const entryRecord = asRecord(entry);
      if (!entryRecord) continue;
      if (Array.isArray(entryRecord.content)) {
        for (const nested of entryRecord.content) {
          const nestedRecord = asRecord(nested);
          if (!nestedRecord) continue;
          const url = firstNonEmptyString(nestedRecord, ["url", "link", "href"]);
          const title = firstNonEmptyString(nestedRecord, ["title", "name"]);
          const snippet = firstNonEmptyString(nestedRecord, ["snippet", "description", "text"]);
          if (url || title || snippet) {
            results.push({
              ...(url ? { url } : {}),
              ...(title ? { title } : {}),
              ...(snippet ? { snippet: truncateText(snippet, MAX_WEB_SNIPPET_CHARS) } : {}),
            });
          }
        }
        continue;
      }
      const url = firstNonEmptyString(entryRecord, ["url", "link", "href"]);
      const title = firstNonEmptyString(entryRecord, ["title", "name"]);
      const snippet = firstNonEmptyString(entryRecord, [
        "snippet",
        "description",
        "summary",
        "text",
        "content",
      ]);
      if (url || title || snippet) {
        results.push({
          ...(url ? { url } : {}),
          ...(title ? { title } : {}),
          ...(snippet ? { snippet: truncateText(snippet, MAX_WEB_SNIPPET_CHARS) } : {}),
        });
      }
    }
    if (results.length > 0) return results;
  }

  const text = extractTextFromContent(output).trim();
  if (text.length > 0) {
    return [
      {
        ...(urlFallback ? { url: urlFallback } : {}),
        snippet: truncateText(text, MAX_WEB_SNIPPET_CHARS),
      },
    ];
  }
  return [];
}

function normalizeQoderMcpToolName(toolName: string): string {
  if (/^mcp__[^_]+__.+/i.test(toolName)) {
    return toolName;
  }
  const singleUnderscore = /^mcp_([^_]+)_(.+)$/i.exec(toolName);
  if (singleUnderscore) {
    return `mcp__${singleUnderscore[1]}__${singleUnderscore[2]}`;
  }
  return toolName;
}

type TurnItemFields<
  T extends OrchestrationV2TurnItem["type"],
  K extends keyof Extract<OrchestrationV2TurnItem, { type: T }>,
> = Pick<Extract<OrchestrationV2TurnItem, { type: T }>, K>;

export type QoderToolPresentation = {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly title: string | null;
  readonly toolIcon?: ToolActivityIcon | undefined;
  readonly toolSource?: ToolActivitySource | undefined;
} & (
  | TurnItemFields<
      "command_execution",
      "type" | "input" | "output" | "exitCode" | "outputIndicatesFailure"
    >
  | TurnItemFields<
      "file_change",
      "type" | "fileName" | "oldStr" | "newStr" | "diffStr" | "additions" | "deletions"
    >
  | TurnItemFields<"web_search", "type" | "patterns" | "results">
  | TurnItemFields<"dynamic_tool", "type" | "toolName" | "viewedImagePath" | "input" | "output">
);

export interface QoderToolPresentationInput {
  readonly toolName: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly outputText?: string | undefined;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly exitCode?: number | undefined;
  readonly displayName?: string | undefined;
  readonly diffStr?: string | undefined;
  readonly isError?: boolean | undefined;
}

export function qoderToolPresentation(input: QoderToolPresentationInput): QoderToolPresentation {
  const classification = classifyQoderTool(input.toolName);
  const inputRecord = parseInputRecord(input.input);
  const outputText =
    input.outputText !== undefined
      ? input.outputText
      : input.output !== undefined
        ? extractTextFromContent(input.output)
        : "";
  const titleOverride = input.displayName?.trim() || undefined;

  if (classification.itemType === "command_execution") {
    const command =
      firstNonEmptyString(inputRecord, ["command", "cmd", "script"]) ??
      (typeof input.input === "string" && input.input.trim().length > 0
        ? input.input.trim()
        : inputRecord && Object.keys(inputRecord).length > 0
          ? `${input.toolName}: ${stringifyUnknown(inputRecord)}`
          : input.toolName);
    const outputIndicatesFailure =
      input.isError === true ||
      input.status === "failed" ||
      (input.exitCode !== undefined && input.exitCode !== 0);
    return {
      status: input.status,
      title: titleOverride ?? null,
      type: "command_execution",
      input: command,
      ...(outputText.length > 0 ? { output: outputText } : {}),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(outputIndicatesFailure ? { outputIndicatesFailure: true } : {}),
    };
  }

  if (classification.itemType === "file_change") {
    const fileName =
      firstNonEmptyString(inputRecord, [
        "file_path",
        "filePath",
        "path",
        "notebook_path",
        "target_file",
        "fileName",
        "filename",
      ]) ?? input.toolName;
    const oldStr = firstString(inputRecord, ["old_string", "old_str", "oldStr", "oldText"]);
    const newStr = firstString(inputRecord, [
      "new_string",
      "new_str",
      "newStr",
      "newText",
      "content",
      "new_source",
    ]);
    const diffStr =
      input.diffStr?.trim() ||
      firstNonEmptyString(inputRecord, ["diff", "diffStr", "patch", "fileDiff"]) ||
      (outputText.trim().length > 0 && (input.status === "failed" || outputText.includes("@@"))
        ? outputText
        : undefined);
    const counts = diffStr ? countDiffChanges(diffStr) : null;
    return {
      status: input.status,
      title: titleOverride ?? null,
      type: "file_change",
      fileName,
      ...(oldStr !== undefined ? { oldStr } : {}),
      ...(newStr !== undefined ? { newStr } : {}),
      ...(diffStr !== undefined ? { diffStr } : {}),
      ...(counts !== null ? { additions: counts.additions, deletions: counts.deletions } : {}),
    };
  }

  if (classification.itemType === "web_search") {
    const query =
      firstNonEmptyString(inputRecord, ["query", "url", "pattern", "search_query"]) ??
      firstNonEmptyString(asRecord(input.output), ["query"]);
    const url = firstNonEmptyString(inputRecord, ["url"]);
    const results =
      input.output !== undefined || outputText.length > 0
        ? parseWebSearchResults(input.output ?? outputText, url)
        : [];
    return {
      status: input.status,
      title: titleOverride ?? null,
      type: "web_search",
      ...(query ? { patterns: [query] } : {}),
      ...(results.length > 0 ? { results: [...results] } : {}),
    };
  }

  const readPath = READ_TOOL_NAMES.has(classification.normalizedName)
    ? firstNonEmptyString(inputRecord, ["file_path", "filePath", "path", "target_file"])
    : undefined;
  const viewedImagePath = viewedImagePreviewPath(readPath);
  const searchLabel = SEARCH_TOOL_NAMES.has(classification.normalizedName)
    ? formatSearchToolLabel({ input: inputRecord })
    : undefined;
  const mcp = /^mcp_/i.test(input.toolName)
    ? mcpToolPresentation({
        toolName: normalizeQoderMcpToolName(input.toolName),
        ...(titleOverride ? { title: titleOverride } : {}),
      })
    : undefined;
  const title =
    readPath !== undefined
      ? formatReadToolLabel(readPath)
      : (searchLabel ??
        dynamicToolTitle(input.toolName, inputRecord ?? input.input) ??
        mcp?.title ??
        titleOverride ??
        null);

  return {
    status: input.status,
    title,
    ...(mcp?.toolIcon ? { toolIcon: mcp.toolIcon } : {}),
    ...(mcp?.toolSource ? { toolSource: mcp.toolSource } : {}),
    type: "dynamic_tool",
    toolName: input.toolName.trim() || "tool",
    ...(viewedImagePath !== undefined ? { viewedImagePath } : {}),
    input: inputRecord ?? input.input ?? {},
    ...(input.output !== undefined
      ? { output: input.output }
      : outputText.length > 0
        ? { output: outputText }
        : {}),
  };
}

export function extractQoderTodoSteps(input: unknown): ReadonlyArray<OrchestrationV2PlanStep> {
  const record = parseInputRecord(input);
  const todos = record?.todos ?? record?.items;
  if (!Array.isArray(todos)) return [];
  return todos.flatMap((entry, index): ReadonlyArray<OrchestrationV2PlanStep> => {
    const todo = asRecord(entry);
    if (!todo) return [];
    const text = firstNonEmptyString(todo, ["content", "text", "title", "subject"]);
    if (!text) return [];
    const rawStatus = typeof todo.status === "string" ? todo.status.toLowerCase() : "pending";
    const status: OrchestrationV2PlanStep["status"] =
      rawStatus === "completed" || rawStatus === "done"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "inprogress" || rawStatus === "running"
          ? "running"
          : "pending";
    const id = firstNonEmptyString(todo, ["id"]) ?? `todo-${index}`;
    return [{ id, text, status }];
  });
}

export function extractQoderUserInputQuestions(
  input: unknown,
): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  const record = parseInputRecord(input);
  const rawQuestions = record?.questions;
  if (Array.isArray(rawQuestions)) {
    return rawQuestions.flatMap((entry, index): ReadonlyArray<OrchestrationV2UserInputQuestion> => {
      const item = asRecord(entry);
      if (!item) return [];
      const question = firstNonEmptyString(item, ["question", "prompt", "text", "label"]);
      if (!question) return [];
      const id = firstNonEmptyString(item, ["id"]) ?? question;
      const header = firstNonEmptyString(item, ["header", "title"]) ?? `Question ${index + 1}`;
      const rawOptions = Array.isArray(item.options) ? item.options : [];
      const options = rawOptions.flatMap((optionEntry) => {
        if (typeof optionEntry === "string") {
          const label = optionEntry.trim();
          return label.length > 0 ? [{ label, description: label }] : [];
        }
        const option = asRecord(optionEntry);
        if (!option) return [];
        const label = firstNonEmptyString(option, ["label", "title", "value"]);
        if (!label) return [];
        const description = firstNonEmptyString(option, ["description"]) ?? label;
        const value = firstNonEmptyString(option, ["value"]);
        const preview = firstNonEmptyString(option, ["preview"]);
        return [
          {
            label,
            description,
            ...(value !== undefined && value !== label ? { value } : {}),
            ...(preview !== undefined ? { preview } : {}),
          },
        ];
      });
      const multiSelect = item.multiSelect === true || item.multi_select === true;
      return [
        {
          id,
          header,
          question,
          options,
          multiSelect,
          allowCustomAnswer: true,
          required: true,
        },
      ];
    });
  }
  const singleQuestion = firstNonEmptyString(record, ["question", "prompt", "message"]);
  if (!singleQuestion) return [];
  return [
    {
      id: firstNonEmptyString(record, ["id"]) ?? singleQuestion,
      header: firstNonEmptyString(record, ["header", "title"]) ?? "Question",
      question: singleQuestion,
      options: [],
      allowCustomAnswer: true,
      required: true,
    },
  ];
}

export function formatQoderUserInputAnswers(
  answers: ProviderUserInputAnswers,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(answers).map(([question, answer]) => [
      question,
      Array.isArray(answer)
        ? answer.filter((value): value is string => typeof value === "string").join(", ")
        : typeof answer === "string"
          ? answer
          : String(answer ?? ""),
    ]),
  );
}

export function extractQoderProposedPlan(input: unknown): string | null {
  const record = parseInputRecord(input);
  const plan = firstNonEmptyString(record, [
    "plan",
    "planContent",
    "plan_content",
    "markdown",
    "content",
  ]);
  return plan ?? null;
}

export type QoderCanUseToolPresentationInput = Pick<
  QoderCanUseToolRequest,
  | "toolName"
  | "input"
  | "toolUseId"
  | "displayName"
  | "description"
  | "decisionReason"
  | "blockedPath"
  | "details"
  | "options"
  | "suggestions"
>;

export interface QoderApprovalPresentation {
  readonly requestKind: ProviderRequestKind;
  readonly prompt: string;
  readonly reason?: string | undefined;
  readonly options: ReadonlyArray<ProviderApprovalOption>;
  readonly fileDiff?: string | undefined;
}

function summarizeToolRequest(toolName: string, input: Record<string, unknown>): string {
  const command = firstNonEmptyString(input, ["command", "cmd", "script"]);
  if (command !== undefined) {
    return truncateText(command, MAX_PROMPT_SUMMARY_CHARS);
  }
  const path = firstNonEmptyString(input, [
    "file_path",
    "filePath",
    "path",
    "notebook_path",
    "target_file",
    "fileName",
    "filename",
  ]);
  if (path !== undefined) {
    return `${toolName}: ${truncateText(path, MAX_PROMPT_SUMMARY_CHARS)}`;
  }
  const serialized = stringifyUnknown(input);
  if (serialized === "{}") return toolName;
  return `${toolName}: ${truncateText(serialized, MAX_PROMPT_SUMMARY_CHARS)}`;
}

function mapQoderPermissionOptions(
  rawOptions: ReadonlyArray<unknown> | undefined,
  isExitPlanMode: boolean,
): ReadonlyArray<ProviderApprovalOption> {
  if (isExitPlanMode) {
    return [
      { decision: "accept", label: "Approve plan" },
      { decision: "decline", label: "Keep planning" },
    ];
  }
  if (Array.isArray(rawOptions) && rawOptions.length > 0) {
    const mapped: Array<ProviderApprovalOption> = [];
    const seen = new Set<ProviderApprovalDecision>();
    for (const raw of rawOptions) {
      const record = asRecord(raw);
      if (!record) continue;
      const key = (
        firstNonEmptyString(record, [
          "permissionScope",
          "scope",
          "behavior",
          "id",
          "value",
          "kind",
        ]) ?? ""
      ).toLowerCase();
      const label = firstNonEmptyString(record, ["label", "title", "name"]);
      let decision: ProviderApprovalDecision | undefined;
      if (key.includes("deny") || key.includes("reject") || key.includes("decline")) {
        decision = "decline";
      } else if (key.includes("cancel") || key.includes("abort")) {
        decision = "cancel";
      } else if (key.includes("persist") || key.includes("always") || key.includes("permanent")) {
        decision = "acceptAlways";
      } else if (key.includes("session")) {
        decision = "acceptForSession";
      } else if (key.includes("once") || key.includes("allow") || key.includes("accept")) {
        decision = "accept";
      }
      if (decision !== undefined && !seen.has(decision)) {
        seen.add(decision);
        mapped.push({
          decision,
          label:
            label ??
            (decision === "accept"
              ? "Allow once"
              : decision === "acceptForSession"
                ? "Allow for session"
                : decision === "acceptAlways"
                  ? "Always allow"
                  : decision === "cancel"
                    ? "Cancel"
                    : "Deny"),
        });
      }
    }
    if (mapped.length > 0) {
      if (!seen.has("decline") && !seen.has("cancel")) {
        mapped.push({ decision: "decline", label: "Deny" });
      }
      return mapped;
    }
  }
  return [
    { decision: "accept", label: "Allow once" },
    { decision: "acceptForSession", label: "Allow for session" },
    { decision: "acceptAlways", label: "Always allow" },
    { decision: "decline", label: "Deny" },
  ];
}

export function qoderApprovalPresentation(
  request: QoderCanUseToolPresentationInput,
): QoderApprovalPresentation {
  const exitPlanMode = isQoderExitPlanModeTool(request.toolName);
  const fileDiff =
    firstNonEmptyString(request.details, ["fileDiff", "diff", "patch"]) ??
    firstNonEmptyString(request.input, ["diff", "fileDiff"]);
  const classification = classifyQoderTool(request.toolName);
  const requestKind: ProviderRequestKind = exitPlanMode
    ? "permission"
    : fileDiff !== undefined
      ? "file-change"
      : classification.requestKind;

  const command = firstNonEmptyString(request.input, ["command", "cmd", "script"]);
  const targetPath =
    firstNonEmptyString(request.input, [
      "file_path",
      "filePath",
      "path",
      "notebook_path",
      "target_file",
    ]) ?? request.blockedPath?.trim();

  const prompt = exitPlanMode
    ? request.description?.trim() || "Approve proposed plan and begin implementation?"
    : requestKind === "command" && command !== undefined
      ? truncateText(command, MAX_PROMPT_SUMMARY_CHARS)
      : requestKind === "file-change" && targetPath !== undefined
        ? `${request.displayName?.trim() || request.toolName}: ${targetPath}`
        : requestKind === "file-read" && targetPath !== undefined
          ? `${request.displayName?.trim() || request.toolName}: ${targetPath}`
          : request.displayName?.trim() ||
            request.description?.trim() ||
            summarizeToolRequest(request.toolName, request.input);

  const reasonParts: Array<string> = [];
  if (request.decisionReason?.trim() && request.decisionReason.trim() !== prompt) {
    reasonParts.push(request.decisionReason.trim());
  }
  if (
    request.description?.trim() &&
    request.description.trim() !== prompt &&
    !reasonParts.includes(request.description.trim())
  ) {
    reasonParts.push(request.description.trim());
  }
  if (fileDiff !== undefined) {
    reasonParts.push(truncateText(fileDiff, MAX_APPROVAL_DIFF_PREVIEW_CHARS));
  }
  const reason = reasonParts.length > 0 ? reasonParts.join("\n") : undefined;

  return {
    requestKind,
    prompt,
    ...(reason !== undefined ? { reason } : {}),
    options: mapQoderPermissionOptions(request.options, exitPlanMode),
    ...(fileDiff !== undefined ? { fileDiff } : {}),
  };
}

export function buildQoderPermissionControlResponse(input: {
  readonly decision?: ProviderApprovalDecision | undefined;
  readonly feedback?: string | undefined;
  readonly originalInput: Record<string, unknown>;
  readonly suggestions?: ReadonlyArray<unknown> | undefined;
  readonly toolUseId?: string | undefined;
}): QoderPermissionResponsePayload {
  const decision = input.decision ?? "decline";
  const toolUseIdField = input.toolUseId ? { toolUseID: input.toolUseId } : {};

  switch (decision) {
    case "accept":
      return {
        behavior: "allow",
        permissionScope: "once",
        updatedInput: input.originalInput,
        ...toolUseIdField,
      };
    case "acceptForSession":
      return {
        behavior: "allow",
        permissionScope: "session",
        updatedInput: input.originalInput,
        ...(input.suggestions && input.suggestions.length > 0
          ? { updatedPermissions: [...input.suggestions] }
          : {}),
        ...toolUseIdField,
      };
    case "acceptAlways":
      return {
        behavior: "allow",
        permissionScope: "persist",
        updatedInput: input.originalInput,
        ...(input.suggestions && input.suggestions.length > 0
          ? { updatedPermissions: [...input.suggestions] }
          : {}),
        ...toolUseIdField,
      };
    case "cancel":
      return {
        behavior: "deny",
        message: input.feedback?.trim() || "User cancelled tool execution.",
        interrupt: true,
        ...toolUseIdField,
      };
    case "decline":
      return {
        behavior: "deny",
        message: input.feedback?.trim() || "User denied tool execution.",
        ...toolUseIdField,
      };
  }
}

export function buildQoderAskUserQuestionControlResponse(input: {
  readonly answers?: ProviderUserInputAnswers | undefined;
  readonly feedback?: string | undefined;
  readonly originalInput: Record<string, unknown>;
  readonly toolUseId?: string | undefined;
}): QoderPermissionResponsePayload {
  const toolUseIdField = input.toolUseId ? { toolUseID: input.toolUseId } : {};
  if (!input.answers) {
    return {
      behavior: "deny",
      message: input.feedback?.trim() || "User cancelled question prompt.",
      ...toolUseIdField,
    };
  }
  return {
    behavior: "allow",
    permissionScope: "once",
    updatedInput: {
      ...input.originalInput,
      answers: formatQoderUserInputAnswers(input.answers),
    },
    ...toolUseIdField,
  };
}
