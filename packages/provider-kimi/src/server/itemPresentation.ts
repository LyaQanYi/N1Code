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
} from "@t3tools/contracts";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivity";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type {
  KimiApprovalAnswerPayload,
  KimiApprovalRequest,
  KimiQuestionAnswerPayload,
  KimiQuestionAnswerValue,
  KimiQuestionRequest,
  KimiQuestionSpec,
  KimiSystemCompactionItem,
  KimiTodoItem,
} from "./protocol.ts";

const MAX_PROMPT_SUMMARY_CHARS = 400;
const MAX_APPROVAL_DIFF_PREVIEW_CHARS = 1_600;
const MAX_WEB_SNIPPET_CHARS = 8_000;

const decodeRecordJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export type KimiToolItemType = Extract<
  OrchestrationV2TurnItem["type"],
  "command_execution" | "file_change" | "web_search" | "dynamic_tool"
>;

export interface KimiToolClassification {
  readonly normalizedName: string;
  readonly itemType: KimiToolItemType;
  readonly requestKind: ProviderRequestKind;
}

const KNOWN_KIMI_TOOLS: Readonly<
  Record<
    string,
    {
      readonly itemType: KimiToolItemType;
      readonly requestKind: ProviderRequestKind;
    }
  >
> = {
  agent: { itemType: "dynamic_tool", requestKind: "command" },
  applypatch: { itemType: "file_change", requestKind: "file-change" },
  askuserquestion: { itemType: "dynamic_tool", requestKind: "permission" },
  bash: { itemType: "command_execution", requestKind: "command" },
  bashtool: { itemType: "command_execution", requestKind: "command" },
  createfile: { itemType: "file_change", requestKind: "file-change" },
  createsubagent: { itemType: "dynamic_tool", requestKind: "command" },
  deletefile: { itemType: "file_change", requestKind: "file-change" },
  edit: { itemType: "file_change", requestKind: "file-change" },
  editfile: { itemType: "file_change", requestKind: "file-change" },
  enterplanmode: { itemType: "dynamic_tool", requestKind: "permission" },
  execcommand: { itemType: "command_execution", requestKind: "command" },
  executecommand: { itemType: "command_execution", requestKind: "command" },
  exitplanmode: { itemType: "dynamic_tool", requestKind: "permission" },
  fetch: { itemType: "web_search", requestKind: "command" },
  fetchurl: { itemType: "web_search", requestKind: "command" },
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
  readmediafile: { itemType: "dynamic_tool", requestKind: "file-read" },
  replacefilecontent: { itemType: "file_change", requestKind: "file-change" },
  runcommand: { itemType: "command_execution", requestKind: "command" },
  searchfiles: { itemType: "dynamic_tool", requestKind: "file-read" },
  searchweb: { itemType: "web_search", requestKind: "command" },
  settodolist: { itemType: "dynamic_tool", requestKind: "permission" },
  shell: { itemType: "command_execution", requestKind: "command" },
  skill: { itemType: "dynamic_tool", requestKind: "permission" },
  strreplace: { itemType: "file_change", requestKind: "file-change" },
  strreplacefile: { itemType: "file_change", requestKind: "file-change" },
  subagent: { itemType: "dynamic_tool", requestKind: "command" },
  task: { itemType: "dynamic_tool", requestKind: "command" },
  taskcreate: { itemType: "dynamic_tool", requestKind: "command" },
  terminal: { itemType: "command_execution", requestKind: "command" },
  todowrite: { itemType: "dynamic_tool", requestKind: "permission" },
  viewfile: { itemType: "dynamic_tool", requestKind: "file-read" },
  webfetch: { itemType: "web_search", requestKind: "command" },
  websearch: { itemType: "web_search", requestKind: "command" },
  write: { itemType: "file_change", requestKind: "file-change" },
  writefile: { itemType: "file_change", requestKind: "file-change" },
  writetodos: { itemType: "dynamic_tool", requestKind: "permission" },
};

const READ_TOOL_NAMES = new Set(["read", "readfile", "readmediafile", "viewfile"]);
const SEARCH_TOOL_NAMES = new Set([
  "grep",
  "glob",
  "ls",
  "listdir",
  "find",
  "findfiles",
  "searchfiles",
]);

export function normalizeKimiToolName(toolName: string): string {
  return toolName.toLowerCase().replaceAll(/[\s_-]/g, "");
}

export function isKimiTodoTool(toolName: string): boolean {
  const normalized = normalizeKimiToolName(toolName);
  return normalized === "settodolist" || normalized === "todowrite" || normalized === "writetodos";
}

export function isKimiSubagentTool(toolName: string): boolean {
  const normalized = normalizeKimiToolName(toolName);
  return (
    normalized === "agent" ||
    normalized === "task" ||
    normalized === "subagent" ||
    normalized === "createsubagent" ||
    normalized === "taskcreate"
  );
}

export function isKimiAskQuestionTool(toolName: string): boolean {
  const normalized = normalizeKimiToolName(toolName);
  return normalized === "askuserquestion" || normalized === "requestuserinput";
}

export function isKimiExitPlanModeTool(toolName: string): boolean {
  return normalizeKimiToolName(toolName) === "exitplanmode";
}

export function classifyKimiTool(toolName: string): KimiToolClassification {
  const normalizedName = normalizeKimiToolName(toolName);
  const known = KNOWN_KIMI_TOOLS[normalizedName];
  if (known !== undefined) {
    return { normalizedName, ...known };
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

function parseInputRecord(
  input: unknown,
  inputText?: string | undefined,
): Record<string, unknown> | undefined {
  const direct = asRecord(input);
  if (direct !== undefined) return direct;
  if (typeof input === "string" && input.trim().startsWith("{")) {
    const parsed = Option.getOrUndefined(decodeRecordJson(input));
    if (parsed !== undefined) return parsed;
  }
  if (typeof inputText === "string" && inputText.trim().startsWith("{")) {
    return Option.getOrUndefined(decodeRecordJson(inputText));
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

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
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

export function extractKimiDisplaySummary(display: unknown): {
  readonly brief?: string | undefined;
  readonly command?: string | undefined;
  readonly path?: string | undefined;
  readonly oldText?: string | undefined;
  readonly newText?: string | undefined;
  readonly diffStr?: string | undefined;
} {
  if (typeof display === "string") {
    const trimmed = display.trim();
    return trimmed.length > 0 ? { brief: trimmed } : {};
  }

  let brief: string | undefined;
  let command: string | undefined;
  let path: string | undefined;
  let oldText: string | undefined;
  let newText: string | undefined;
  let diffStr: string | undefined;

  const inspectRecord = (record: Record<string, unknown>) => {
    const blockType = typeof record.type === "string" ? record.type.toLowerCase() : "";
    if (blockType === "brief") {
      brief ??= firstNonEmptyString(record, ["text", "title", "summary"]);
    } else if (blockType === "diff") {
      path ??= firstNonEmptyString(record, ["path", "file_path", "filePath", "fileName"]);
      oldText ??= firstString(record, ["old_text", "oldText", "old", "old_string"]);
      newText ??= firstString(record, ["new_text", "newText", "new", "new_string"]);
      diffStr ??= firstNonEmptyString(record, ["diff", "patch", "diffStr", "fileDiff"]);
    } else if (blockType === "shell" || blockType === "command") {
      command ??= firstNonEmptyString(record, ["command", "cmd", "text"]);
    } else {
      brief ??= firstNonEmptyString(record, ["brief", "title", "summary", "text", "label"]);
      command ??= firstNonEmptyString(record, ["command", "cmd", "script"]);
      path ??= firstNonEmptyString(record, [
        "path",
        "file_path",
        "filePath",
        "target_file",
        "fileName",
      ]);
      oldText ??= firstString(record, ["old_text", "oldText", "old_string", "old_str", "old"]);
      newText ??= firstString(record, ["new_text", "newText", "new_string", "new_str", "new"]);
      diffStr ??= firstNonEmptyString(record, ["diff", "fileDiff", "diffStr", "patch"]);
    }
  };

  if (Array.isArray(display)) {
    for (const entry of display) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        brief ??= entry.trim();
        continue;
      }
      const record = asRecord(entry);
      if (record !== undefined) {
        inspectRecord(record);
      }
    }
  } else {
    const record = asRecord(display);
    if (record !== undefined) {
      inspectRecord(record);
    }
  }

  return {
    ...(brief !== undefined ? { brief } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(oldText !== undefined ? { oldText } : {}),
    ...(newText !== undefined ? { newText } : {}),
    ...(diffStr !== undefined ? { diffStr } : {}),
  };
}

function extractEditStrings(inputRecord: Record<string, unknown> | undefined): {
  readonly oldStr?: string | undefined;
  readonly newStr?: string | undefined;
} {
  if (!inputRecord) return {};
  const directOld = firstString(inputRecord, ["old_string", "old_str", "oldStr", "oldText", "old"]);
  const directNew = firstString(inputRecord, [
    "new_string",
    "new_str",
    "newStr",
    "newText",
    "new",
    "content",
    "new_source",
  ]);
  if (directOld !== undefined || directNew !== undefined) {
    return {
      ...(directOld !== undefined ? { oldStr: directOld } : {}),
      ...(directNew !== undefined ? { newStr: directNew } : {}),
    };
  }

  // Kimi's StrReplaceFile accepts `edit: { old, new } | [{ old, new }]` and MultiEdit uses `edits: [...]`.
  const rawEdits = inputRecord.edit ?? inputRecord.edits;
  const editList = Array.isArray(rawEdits)
    ? rawEdits
    : asRecord(rawEdits) !== undefined
      ? [rawEdits]
      : [];
  if (editList.length === 0) return {};

  const oldParts: Array<string> = [];
  const newParts: Array<string> = [];
  for (const entry of editList) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const oldVal = firstString(rec, ["old", "old_string", "old_str", "oldStr", "oldText"]);
    const newVal = firstString(rec, ["new", "new_string", "new_str", "newStr", "newText"]);
    if (oldVal !== undefined) oldParts.push(oldVal);
    if (newVal !== undefined) newParts.push(newVal);
  }
  return {
    ...(oldParts.length > 0 ? { oldStr: oldParts.join("\n---\n") } : {}),
    ...(newParts.length > 0 ? { newStr: newParts.join("\n---\n") } : {}),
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
        : Array.isArray(record?.search_results)
          ? record.search_results
          : undefined;

  if (rawList !== undefined) {
    const results: Array<OrchestrationV2WebSearchResult> = [];
    for (const entry of rawList) {
      const entryRecord = asRecord(entry);
      if (!entryRecord) continue;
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

  const text = typeof output === "string" ? output.trim() : "";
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

function normalizeKimiMcpToolName(toolName: string): string | undefined {
  if (/^mcp__[^_]+__.+/i.test(toolName)) {
    return toolName;
  }
  const singleUnderscore = /^mcp_([^_]+)_(.+)$/i.exec(toolName);
  if (singleUnderscore) {
    return `mcp__${singleUnderscore[1]}__${singleUnderscore[2]}`;
  }
  const slashQualified = /^([a-z0-9._-]+)\/([a-z0-9._-]+)$/i.exec(toolName);
  if (slashQualified) {
    return `mcp__${slashQualified[1]}__${slashQualified[2]}`;
  }
  return undefined;
}

export function kimiToolCallStatus(input: {
  readonly status: "running" | "ended";
  readonly outcome?: "completed" | "interrupted" | "failed" | undefined;
  readonly error?: string | undefined;
}): OrchestrationV2TurnItemStatus {
  if (input.status === "running") {
    return "running";
  }
  if (input.outcome === "interrupted") return "interrupted";
  if (input.outcome === "failed") return "failed";
  if (input.outcome === "completed") return "completed";
  return input.error && input.error.trim().length > 0 ? "failed" : "completed";
}

type TurnItemFields<
  T extends OrchestrationV2TurnItem["type"],
  K extends keyof Extract<OrchestrationV2TurnItem, { type: T }>,
> = Pick<Extract<OrchestrationV2TurnItem, { type: T }>, K>;

export type KimiToolPresentation = {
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

export interface KimiToolPresentationInput {
  readonly toolName: string;
  readonly input?: unknown;
  readonly inputText?: string | undefined;
  readonly output?: string | undefined;
  readonly error?: string | undefined;
  readonly note?: string | undefined;
  readonly display?: unknown;
  readonly fields?: Readonly<Record<string, unknown>> | undefined;
  readonly status: OrchestrationV2TurnItemStatus;
}

export function kimiToolPresentation(input: KimiToolPresentationInput): KimiToolPresentation {
  const classification = classifyKimiTool(input.toolName);
  const inputRecord = parseInputRecord(input.input, input.inputText);
  const displayInfo = extractKimiDisplaySummary(input.display);
  const fieldsRecord = asRecord(input.fields);

  const combinedOutput = [input.output, input.error, input.note]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n");

  const exitCode =
    firstInt(fieldsRecord, ["exit_code", "exitCode", "returnCode", "return_code", "code"]) ??
    undefined;

  if (classification.itemType === "command_execution") {
    const command =
      firstNonEmptyString(inputRecord, ["command", "cmd", "script"]) ??
      displayInfo.command ??
      (typeof input.input === "string" && input.input.trim().length > 0
        ? input.input.trim()
        : typeof input.inputText === "string" && input.inputText.trim().length > 0
          ? input.inputText.trim()
          : inputRecord && Object.keys(inputRecord).length > 0
            ? `${input.toolName}: ${stringifyUnknown(inputRecord)}`
            : input.toolName);
    const outputIndicatesFailure =
      input.status === "failed" ||
      (typeof input.error === "string" && input.error.trim().length > 0) ||
      (exitCode !== undefined && exitCode !== 0);
    return {
      status: input.status,
      title: displayInfo.brief ?? null,
      type: "command_execution",
      input: command,
      ...(combinedOutput.length > 0 ? { output: combinedOutput } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(outputIndicatesFailure ? { outputIndicatesFailure: true } : {}),
    };
  }

  if (classification.itemType === "file_change") {
    const fileName =
      firstNonEmptyString(inputRecord, [
        "path",
        "file_path",
        "filePath",
        "notebook_path",
        "target_file",
        "fileName",
        "filename",
      ]) ??
      displayInfo.path ??
      firstNonEmptyString(fieldsRecord, ["path", "file_path", "filePath"]) ??
      input.toolName;

    const edits = extractEditStrings(inputRecord);
    const oldStr = edits.oldStr ?? displayInfo.oldText;
    const newStr = edits.newStr ?? displayInfo.newText;
    const diffStr =
      displayInfo.diffStr ??
      firstNonEmptyString(fieldsRecord, ["diff", "fileDiff", "diffStr", "patch"]) ??
      firstNonEmptyString(inputRecord, ["diff", "diffStr", "patch", "fileDiff"]) ??
      (combinedOutput.trim().length > 0 &&
      (input.status === "failed" || combinedOutput.includes("@@"))
        ? combinedOutput
        : undefined);
    const counts = diffStr ? countDiffChanges(diffStr) : null;
    return {
      status: input.status,
      title: displayInfo.brief ?? null,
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
      displayInfo.brief;
    const url = firstNonEmptyString(inputRecord, ["url"]);
    const results =
      combinedOutput.length > 0 ? parseWebSearchResults(combinedOutput, url) : [];
    return {
      status: input.status,
      title: displayInfo.brief ?? null,
      type: "web_search",
      ...(query ? { patterns: [query] } : {}),
      ...(results.length > 0 ? { results: [...results] } : {}),
    };
  }

  const readPath = READ_TOOL_NAMES.has(classification.normalizedName)
    ? (firstNonEmptyString(inputRecord, ["path", "file_path", "filePath", "target_file"]) ??
      displayInfo.path)
    : undefined;
  const viewedImagePath = viewedImagePreviewPath(readPath);
  const searchLabel = SEARCH_TOOL_NAMES.has(classification.normalizedName)
    ? formatSearchToolLabel({ input: inputRecord })
    : undefined;
  const subagentLabel = isKimiSubagentTool(input.toolName)
    ? (firstNonEmptyString(inputRecord, ["description", "title", "subagent_name", "name"]) ??
      displayInfo.brief)
    : undefined;

  const normalizedMcpName = normalizeKimiMcpToolName(input.toolName);
  const mcp =
    normalizedMcpName !== undefined
      ? mcpToolPresentation({
          toolName: normalizedMcpName,
          ...(displayInfo.brief ? { title: displayInfo.brief } : {}),
        })
      : undefined;

  const title =
    readPath !== undefined
      ? formatReadToolLabel(readPath)
      : (searchLabel ??
        subagentLabel ??
        dynamicToolTitle(input.toolName, inputRecord ?? input.input) ??
        mcp?.title ??
        displayInfo.brief ??
        null);

  return {
    status: input.status,
    title,
    ...(mcp?.toolIcon ? { toolIcon: mcp.toolIcon } : {}),
    ...(mcp?.toolSource ? { toolSource: mcp.toolSource } : {}),
    type: "dynamic_tool",
    toolName: input.toolName.trim() || "tool",
    ...(viewedImagePath !== undefined ? { viewedImagePath } : {}),
    input:
      inputRecord ??
      (input.input !== undefined
        ? input.input
        : input.inputText !== undefined
          ? input.inputText
          : {}),
    ...(combinedOutput.length > 0 ? { output: combinedOutput } : {}),
  };
}

export type KimiCompactionItemInput = Pick<
  KimiSystemCompactionItem,
  "status" | "outcome" | "trigger" | "tokens_before" | "tokens_after" | "summary" | "error"
>;

export interface KimiCompactionPresentation {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly title: string;
  readonly summary?: string | undefined;
  readonly beforeTokenCount?: number | undefined;
  readonly afterTokenCount?: number | undefined;
}

export function kimiCompactionPresentation(
  item: KimiCompactionItemInput,
): KimiCompactionPresentation {
  const status: OrchestrationV2TurnItemStatus =
    item.status === "running"
      ? "running"
      : item.outcome === "failed"
        ? "failed"
        : item.outcome === "interrupted"
          ? "interrupted"
          : "completed";
  const title =
    status === "failed"
      ? "Context compaction failed"
      : item.trigger === "auto"
        ? "Auto-compacted context"
        : "Compacted context";
  const summary = item.summary?.trim() || item.error?.message?.trim() || undefined;
  const beforeTokenCount = nonNegativeInt(item.tokens_before);
  const afterTokenCount = nonNegativeInt(item.tokens_after);
  return {
    status,
    title,
    ...(summary !== undefined ? { summary } : {}),
    ...(beforeTokenCount !== undefined ? { beforeTokenCount } : {}),
    ...(afterTokenCount !== undefined ? { afterTokenCount } : {}),
  };
}

export function extractKimiTodoSteps(
  input: ReadonlyArray<KimiTodoItem> | unknown,
): ReadonlyArray<OrchestrationV2PlanStep> {
  const rawItems = Array.isArray(input)
    ? input
    : (() => {
        const record = parseInputRecord(input);
        const nested = record?.items ?? record?.todos;
        return Array.isArray(nested) ? nested : [];
      })();

  return rawItems.flatMap((entry, index): ReadonlyArray<OrchestrationV2PlanStep> => {
    const todo = asRecord(entry);
    if (!todo) return [];
    const text = firstNonEmptyString(todo, ["title", "content", "text", "subject"]);
    if (!text) return [];
    const rawStatus = typeof todo.status === "string" ? todo.status.toLowerCase() : "pending";
    const status: OrchestrationV2PlanStep["status"] =
      rawStatus === "done" || rawStatus === "completed"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "inprogress" || rawStatus === "running"
          ? "running"
          : "pending";
    const id = firstNonEmptyString(todo, ["id"]) ?? `todo-${index}`;
    return [{ id, text, status }];
  });
}

export type KimiApprovalRequestInput = KimiApprovalRequest;

export interface KimiApprovalPresentation {
  readonly requestKind: ProviderRequestKind;
  readonly prompt: string;
  readonly reason?: string | undefined;
  readonly options: ReadonlyArray<ProviderApprovalOption>;
  readonly fileDiff?: string | undefined;
}

function inferRequestKindFromAction(action: string): ProviderRequestKind | undefined {
  const lower = action.toLowerCase();
  if (lower.includes("shell") || lower.includes("command") || lower.includes("exec")) {
    return "command";
  }
  if (
    lower.includes("edit") ||
    lower.includes("write") ||
    lower.includes("patch") ||
    lower.includes("replace") ||
    lower.includes("delete")
  ) {
    return "file-change";
  }
  if (lower.includes("read") || lower.includes("view")) {
    return "file-read";
  }
  return undefined;
}

export function kimiApprovalPresentation(
  request: KimiApprovalRequestInput,
  toolContext?: {
    readonly input?: unknown;
    readonly display?: unknown;
  },
): KimiApprovalPresentation {
  const classification = classifyKimiTool(request.tool_name);
  const inputRecord = parseInputRecord(toolContext?.input);
  const displayInfo = extractKimiDisplaySummary(request.tool_input_display);
  const toolDisplayInfo = extractKimiDisplaySummary(toolContext?.display);

  const fileDiff =
    displayInfo.diffStr ??
    toolDisplayInfo.diffStr ??
    firstNonEmptyString(inputRecord, ["diff", "fileDiff", "patch"]);

  const requestKind: ProviderRequestKind =
    fileDiff !== undefined
      ? "file-change"
      : classification.requestKind !== "permission"
        ? classification.requestKind
        : (inferRequestKindFromAction(request.action) ?? "permission");

  const command =
    displayInfo.command ??
    toolDisplayInfo.command ??
    firstNonEmptyString(inputRecord, ["command", "cmd", "script"]);
  const targetPath =
    displayInfo.path ??
    toolDisplayInfo.path ??
    firstNonEmptyString(inputRecord, [
      "path",
      "file_path",
      "filePath",
      "notebook_path",
      "target_file",
      "fileName",
    ]);

  const trimmedAction = request.action.trim();
  const prompt =
    requestKind === "command" && command !== undefined
      ? truncateText(command, MAX_PROMPT_SUMMARY_CHARS)
      : (requestKind === "file-change" || requestKind === "file-read") && targetPath !== undefined
        ? `${request.tool_name}: ${truncateText(targetPath, MAX_PROMPT_SUMMARY_CHARS)}`
        : displayInfo.brief !== undefined
          ? truncateText(displayInfo.brief, MAX_PROMPT_SUMMARY_CHARS)
          : trimmedAction.length > 0
            ? truncateText(`${request.tool_name}: ${trimmedAction}`, MAX_PROMPT_SUMMARY_CHARS)
            : request.tool_name;

  const reasonParts: Array<string> = [];
  if (trimmedAction.length > 0 && trimmedAction !== prompt && !prompt.endsWith(trimmedAction)) {
    reasonParts.push(trimmedAction);
  }
  if (
    displayInfo.brief !== undefined &&
    displayInfo.brief !== prompt &&
    !reasonParts.includes(displayInfo.brief)
  ) {
    reasonParts.push(truncateText(displayInfo.brief, MAX_PROMPT_SUMMARY_CHARS));
  }
  if (fileDiff !== undefined) {
    reasonParts.push(truncateText(fileDiff, MAX_APPROVAL_DIFF_PREVIEW_CHARS));
  } else if (
    typeof request.tool_input_display === "string" &&
    request.tool_input_display.trim().length > 0 &&
    request.tool_input_display.trim() !== prompt &&
    !reasonParts.includes(request.tool_input_display.trim())
  ) {
    reasonParts.push(truncateText(request.tool_input_display.trim(), MAX_APPROVAL_DIFF_PREVIEW_CHARS));
  }

  const reason = reasonParts.length > 0 ? reasonParts.join("\n") : undefined;

  return {
    requestKind,
    prompt,
    ...(reason !== undefined ? { reason } : {}),
    options: [
      { decision: "accept", label: "Allow once" },
      { decision: "acceptForSession", label: "Allow for session" },
      { decision: "decline", label: "Deny" },
    ],
    ...(fileDiff !== undefined ? { fileDiff } : {}),
  };
}

export function buildKimiApprovalResponsePayload(input: {
  readonly decision?: ProviderApprovalDecision | undefined;
  readonly feedback?: string | undefined;
}): KimiApprovalAnswerPayload {
  const feedback = input.feedback?.trim();
  const feedbackField = feedback && feedback.length > 0 ? { feedback } : {};
  switch (input.decision ?? "decline") {
    case "accept":
      return {
        kind: "approval",
        decision: "approved",
        selected_label: "Allow once",
        ...feedbackField,
      };
    case "acceptForSession":
    case "acceptAlways":
      return {
        kind: "approval",
        decision: "approved",
        scope: "session",
        selected_label: "Allow for session",
        ...feedbackField,
      };
    case "cancel":
      return {
        kind: "approval",
        decision: "cancelled",
        selected_label: "Cancel",
        ...feedbackField,
      };
    case "decline":
      return {
        kind: "approval",
        decision: "rejected",
        selected_label: "Deny",
        ...feedbackField,
      };
  }
}

export function extractKimiUserInputQuestions(
  request: KimiQuestionRequest,
): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  return request.questions.flatMap(
    (item, index): ReadonlyArray<OrchestrationV2UserInputQuestion> => {
      const baseQuestion = item.question.trim();
      if (baseQuestion.length === 0) return [];
      const body = item.body?.trim();
      const question =
        body && body.length > 0 && body !== baseQuestion
          ? `${baseQuestion}\n\n${body}`
          : baseQuestion;
      const header = item.header?.trim() || `Question ${index + 1}`;
      const options = item.options.flatMap((option) => {
        const label = option.label.trim();
        if (label.length === 0) return [];
        const description = option.description?.trim() || label;
        const id = option.id.trim();
        return [
          {
            label,
            description,
            ...(id.length > 0 && id !== label ? { value: id } : {}),
          },
        ];
      });
      return [
        {
          id: item.id,
          header,
          question,
          options,
          multiSelect: item.multi_select === true,
          allowCustomAnswer: item.allow_other !== false,
          required: true,
        },
      ];
    },
  );
}

function extractAnswerStrings(value: unknown): ReadonlyArray<string> {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractAnswerStrings(entry));
  }
  const record = asRecord(value);
  if (record !== undefined && "answers" in record) {
    return extractAnswerStrings(record.answers);
  }
  return [];
}

function matchKimiOptionId(
  question: KimiQuestionSpec,
  candidate: string,
): string | undefined {
  const byId = question.options.find((opt) => opt.id === candidate);
  if (byId !== undefined) return byId.id;
  const byExactLabel = question.options.find((opt) => opt.label.trim() === candidate);
  if (byExactLabel !== undefined) return byExactLabel.id;
  const lower = candidate.toLowerCase();
  const byCaseInsensitiveLabel = question.options.find(
    (opt) => opt.label.trim().toLowerCase() === lower,
  );
  return byCaseInsensitiveLabel?.id;
}

export function buildKimiQuestionResponsePayload(input: {
  readonly request: KimiQuestionRequest;
  readonly answers?: ProviderUserInputAnswers | undefined;
  readonly decision?: ProviderApprovalDecision | undefined;
}): KimiQuestionAnswerPayload {
  if (
    input.decision === "cancel" ||
    input.decision === "decline" ||
    input.answers === undefined ||
    Object.keys(input.answers).length === 0
  ) {
    return { kind: "question", dismissed: true };
  }

  const formattedAnswers: Record<string, KimiQuestionAnswerValue> = {};
  let answeredAny = false;

  for (const question of input.request.questions) {
    const rawValue =
      input.answers[question.id] ??
      input.answers[question.question] ??
      (question.header !== undefined ? input.answers[question.header] : undefined);
    const values = extractAnswerStrings(rawValue);
    if (values.length === 0) {
      formattedAnswers[question.id] = { kind: "skipped" };
      continue;
    }
    answeredAny = true;

    const matchedOptionIds: Array<string> = [];
    const seenIds = new Set<string>();
    const otherTexts: Array<string> = [];

    for (const entry of values) {
      const optionId = matchKimiOptionId(question, entry);
      if (optionId !== undefined) {
        if (!seenIds.has(optionId)) {
          seenIds.add(optionId);
          matchedOptionIds.push(optionId);
        }
      } else {
        otherTexts.push(entry);
      }
    }

    if (
      question.multi_select === true ||
      matchedOptionIds.length > 1 ||
      (matchedOptionIds.length > 0 && otherTexts.length > 0)
    ) {
      if (matchedOptionIds.length > 0 && otherTexts.length > 0) {
        formattedAnswers[question.id] = {
          kind: "multi_with_other",
          option_ids: matchedOptionIds,
          other_text: otherTexts.join(", "),
        };
      } else if (matchedOptionIds.length > 0) {
        formattedAnswers[question.id] = {
          kind: "multi",
          option_ids: matchedOptionIds,
        };
      } else {
        formattedAnswers[question.id] = {
          kind: "other",
          text: otherTexts.join(", "),
        };
      }
    } else if (matchedOptionIds.length === 1) {
      formattedAnswers[question.id] = {
        kind: "single",
        option_id: matchedOptionIds[0]!,
      };
    } else if (otherTexts.length > 0) {
      formattedAnswers[question.id] = {
        kind: "other",
        text: otherTexts.join(", "),
      };
    } else {
      formattedAnswers[question.id] = { kind: "skipped" };
    }
  }

  if (!answeredAny) {
    return { kind: "question", dismissed: true };
  }

  return {
    kind: "question",
    answers: formattedAnswers,
    method: "click",
  };
}
