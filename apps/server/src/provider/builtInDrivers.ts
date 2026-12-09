import { AcpRegistryDriver, type AcpRegistryDriverEnv } from "@n1code/provider-acp-registry/server";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { CodebuddyDriver, type CodebuddyDriverEnv } from "@n1code/provider-codebuddy/server";
import { CursorDriver, type CursorDriverEnv } from "@n1code/provider-cursor/server";
import { FxDriver, type FxDriverEnv } from "@n1code/provider-fx/server";
import { KimiDriver, type KimiDriverEnv } from "@n1code/provider-kimi/server";
import { MinimaxDriver, type MinimaxDriverEnv } from "@n1code/provider-minimax/server";
import { OpenCodeDriver, type OpenCodeDriverEnv } from "@n1code/provider-opencode/server";
import { MuseDriver, type MuseDriverEnv } from "@n1code/provider-muse/server";
import { PiDriver, type PiDriverEnv } from "@n1code/provider-pi/server";
import { QoderDriver, type QoderDriverEnv } from "@n1code/provider-qoder/server";
import { StepDriver, type StepDriverEnv } from "@n1code/provider-step/server";
import { ZcodeDriver, type ZcodeDriverEnv } from "@n1code/provider-zcode/server";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@n1code/provider-core/server/driver";
import { KiroDriver, type KiroDriverEnv } from "@n1code/provider-kiro/server";

export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | CodebuddyDriverEnv
  | CursorDriverEnv
  | FxDriverEnv
  | KimiDriverEnv
  | KiroDriverEnv
  | MinimaxDriverEnv
  | OpenCodeDriverEnv
  | PiDriverEnv
  | MuseDriverEnv
  | QoderDriverEnv
  | StepDriverEnv
  | ZcodeDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  CodexDriver,
  ClaudeDriver,
  CodebuddyDriver,
  CursorDriver,
  FxDriver,
  OpenCodeDriver,
  AntigravityDriver,
  KiroDriver,
  KimiDriver,
  MinimaxDriver,
  PiDriver,
  MuseDriver,
  QoderDriver,
  StepDriver,
  ZcodeDriver,
  AcpRegistryDriver,
];

export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof ClaudeDriver>
  | ProviderUsageReaderEnv<typeof CodexDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeDriver>
  | ProviderUsageReaderEnv<typeof AntigravityDriver>
  | ProviderUsageReaderEnv<typeof CursorDriver>
  | ProviderUsageReaderEnv<typeof PiDriver>
  | ProviderUsageReaderEnv<typeof MuseDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  ClaudeDriver,
  CodexDriver,
  PiDriver,
  OpenCodeDriver,
  MuseDriver,
  AntigravityDriver,
  CursorDriver,
];
