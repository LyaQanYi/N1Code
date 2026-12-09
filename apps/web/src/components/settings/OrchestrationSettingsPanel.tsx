import {
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
  isProviderAvailable,
  type EnvironmentId,
  type GitCollectAndMergeStrategy,
  type OrchestrationMode,
  type ServerProvider,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CheckCircle2Icon, ShieldCheckIcon } from "lucide-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  DEFAULT_ORCHESTRATION_PREFERENCES,
  useOrchestrationPreferences,
} from "../../orchestrationPreferences";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

function isDelegatableProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    isProviderAvailable(provider) &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status !== "unauthenticated"
  );
}

function ConfiguredCliPoolList(props: {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const providerInstances = useEnvironmentSettings(
    props.environmentId,
    (settings) => settings.providerInstances,
  );
  const configuredIds = new Set(Object.keys(providerInstances ?? {}));
  const configuredProviders = props.providers.filter(
    (provider) =>
      provider.enabled &&
      (isDelegatableProvider(provider) || configuredIds.has(provider.instanceId)),
  );
  const readyCount = configuredProviders.filter(isDelegatableProvider).length;

  if (configuredProviders.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>
          No configured CLI providers yet. Add or enable local or ACP CLIs in Providers to use them
          for orchestration.
        </T>
      </p>
    );
  }

  return (
    <div className="grid gap-1.5 pt-1">
      {configuredProviders.map((provider) => {
        const isReady = isDelegatableProvider(provider);
        const label = provider.displayName ?? provider.driver;
        const isAcp = provider.driver === "acpRegistry";
        return (
          <div
            key={provider.instanceId}
            className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs"
          >
            <div className="flex min-w-0 items-center gap-2">
              <CheckCircle2Icon
                className={
                  isReady
                    ? "size-3.5 shrink-0 text-primary"
                    : "size-3.5 shrink-0 text-muted-foreground/50"
                }
              />
              <span className="truncate font-medium text-foreground">{label}</span>
              {isAcp ? (
                <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 font-mono text-2xs font-medium text-primary">
                  ACP
                </span>
              ) : null}
              <code className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                {provider.instanceId}
              </code>
              {provider.version ? (
                <span className="truncate text-2xs text-muted-foreground">v{provider.version}</span>
              ) : null}
            </div>
            <span
              className={
                isReady
                  ? "shrink-0 rounded-full bg-primary/10 px-2 py-0.5 font-medium text-2xs text-primary"
                  : "shrink-0 rounded-full bg-muted px-2 py-0.5 text-2xs text-muted-foreground"
              }
            >
              {isReady ? (
                <T>Ready for delegation</T>
              ) : !provider.installed ? (
                <T>Not installed</T>
              ) : (
                <T>Needs setup</T>
              )}
            </span>
          </div>
        );
      })}
      <p className="pt-1 text-xs text-muted-foreground">
        {gt`${{ count: readyCount }} ready provider(s) available for autonomous cross-CLI orchestration.`}
      </p>
    </div>
  );
}

export function OrchestrationSettingsPanel() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [preferences, updatePreferences] = useOrchestrationPreferences();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedSkippedRuns = useScopedSettingsMixed(["workflowSkippedRunsKept"]);
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();

  const primaryEnvironment =
    environments.find((env) => env.connection.phase === "connected") ?? environments[0] ?? null;
  const providers = primaryEnvironment
    ? (providersByEnvironment.get(primaryEnvironment.environmentId) ?? [])
    : [];

  const modeOptions: ReadonlyArray<{
    readonly value: OrchestrationMode;
    readonly label: string;
    readonly hint: string;
  }> = [
    {
      value: "orchestrate",
      label: gt`Orchestrate`,
      hint: gt`Lead CLI can delegate parallel subtasks to ready local CLIs`,
    },
    {
      value: "solo",
      label: gt`Solo`,
      hint: gt`Single-CLI chat with delegation tools hidden and blocked`,
    },
  ];

  const mergeStrategyOptions: ReadonlyArray<{
    readonly value: GitCollectAndMergeStrategy;
    readonly label: string;
    readonly hint: string;
  }> = [
    {
      value: "squash",
      label: gt`Squash merge`,
      hint: gt`Combine child worktree edits into one commit on parent`,
    },
    {
      value: "merge",
      label: gt`Merge commit (--no-ff)`,
      hint: gt`Keep full child branch commit history on parent`,
    },
    {
      value: "diff_only",
      label: gt`Inspect diff only`,
      hint: gt`Collect diff summary without modifying the parent branch`,
    },
  ];

  const activeModeLabel =
    modeOptions.find((option) => option.value === preferences.defaultMode)?.label ??
    gt`Orchestrate`;
  const activeStrategyLabel =
    mergeStrategyOptions.find((option) => option.value === preferences.defaultMergeStrategy)
      ?.label ?? gt`Squash merge`;

  return (
    <SettingsPageContainer>
      <SettingsSection id="orchestration-mode" title={gt`Multi-CLI Orchestration`}>
        <SettingsRow
          {...setting("orchestration-default-mode")}
          description={gt`Default mode for new Lead threads. You can also switch any open Lead thread directly in the composer toolbar.`}
          resetAction={
            preferences.defaultMode !== DEFAULT_ORCHESTRATION_PREFERENCES.defaultMode ? (
              <SettingResetButton
                ariaLabel={gt`Reset default orchestration mode`}
                onClick={() =>
                  updatePreferences({
                    defaultMode: DEFAULT_ORCHESTRATION_PREFERENCES.defaultMode,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={preferences.defaultMode}
              onValueChange={(value) => {
                if (value === "solo" || value === "orchestrate") {
                  updatePreferences({ defaultMode: value });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto min-w-0 max-w-full"
                aria-label={gt`Default orchestration mode`}
              >
                <SelectValue>{activeModeLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {modeOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <div className="flex flex-col gap-0.5 py-0.5">
                      <span className="font-medium">{option.label}</span>
                      <span className="text-xs text-muted-foreground">{option.hint}</span>
                    </div>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection id="orchestration-worktree-merge" title={gt`Worktree Collection & Merge`}>
        <SettingsRow
          {...setting("orchestration-merge-strategy")}
          description={gt`Default strategy used by the one-click Merge to Parent button in delegated subagent threads. Parent working tree must be clean; conflicts automatically roll back.`}
          resetAction={
            preferences.defaultMergeStrategy !==
            DEFAULT_ORCHESTRATION_PREFERENCES.defaultMergeStrategy ? (
              <SettingResetButton
                ariaLabel={gt`Reset default worktree merge strategy`}
                onClick={() =>
                  updatePreferences({
                    defaultMergeStrategy: DEFAULT_ORCHESTRATION_PREFERENCES.defaultMergeStrategy,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={preferences.defaultMergeStrategy}
              onValueChange={(value) => {
                if (value === "squash" || value === "merge" || value === "diff_only") {
                  updatePreferences({ defaultMergeStrategy: value });
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto min-w-0 max-w-full"
                aria-label={gt`Default worktree merge strategy`}
              >
                <SelectValue>{activeStrategyLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {mergeStrategyOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <div className="flex flex-col gap-0.5 py-0.5">
                      <span className="font-medium">{option.label}</span>
                      <span className="text-xs text-muted-foreground">{option.hint}</span>
                    </div>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          {...setting("orchestration-cleanup-worktree")}
          description={gt`Automatically remove the temporary child worktree directory and branch after a clean squash or merge commit.`}
          resetAction={
            preferences.cleanupWorktreeAfterMerge !==
            DEFAULT_ORCHESTRATION_PREFERENCES.cleanupWorktreeAfterMerge ? (
              <SettingResetButton
                ariaLabel={gt`Reset clean up worktree after merge`}
                onClick={() =>
                  updatePreferences({
                    cleanupWorktreeAfterMerge:
                      DEFAULT_ORCHESTRATION_PREFERENCES.cleanupWorktreeAfterMerge,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={
                preferences.defaultMergeStrategy === "diff_only"
                  ? false
                  : preferences.cleanupWorktreeAfterMerge
              }
              disabled={preferences.defaultMergeStrategy === "diff_only"}
              onCheckedChange={(checked) =>
                updatePreferences({ cleanupWorktreeAfterMerge: Boolean(checked) })
              }
              aria-label={gt`Clean up worktree after merge`}
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="orchestration-cli-pool" title={gt`Available Local CLIs`}>
        <SettingsRow
          {...setting("orchestration-cli-pool")}
          description={gt`Ready native and ACP CLI providers are automatically injected into Lead sessions in Orchestrate mode. Both native CLIs (Codex, Claude Code) and ACP Registry / custom ACP CLIs can act as Lead or parallel Workers.`}
          control={
            <Button size="sm" variant="outline" render={<Link to="/settings/providers" />}>
              <T>Manage providers</T>
            </Button>
          }
        >
          {primaryEnvironment === null ? (
            <p className="text-xs text-muted-foreground">
              <T>Connect to a local environment to inspect installed CLI providers.</T>
            </p>
          ) : (
            <ConfiguredCliPoolList
              environmentId={primaryEnvironment.environmentId}
              providers={providers}
            />
          )}
        </SettingsRow>
      </SettingsSection>

      <SettingsSection id="orchestration-workflows-mcp" title={gt`Workflows & MCP`}>
        <SettingsRow
          serverScoped
          {...setting("mcp-gateway-beta")}
          settingKeys={["mcpGatewayEnabled"]}
          description={gt`Agents reach HTTP MCP servers through N1 Code, which signs them in and keeps the sign-in out of the agent's config. Servers signed in elsewhere sign in again here. Open threads switch over when their agent restarts.`}
          control={
            <ScopedSwitch
              settingKeys={["mcpGatewayEnabled"]}
              checked={settings.mcpGatewayEnabled}
              onCheckedChange={(checked) => updateSettings({ mcpGatewayEnabled: Boolean(checked) })}
              aria-label={gt`MCP gateway`}
            />
          }
        />
        <SettingsRow
          serverScoped
          {...setting("workflows-beta")}
          settingKeys={["workflowsEnabled"]}
          description={gt`Run multi-step workflows from files in the workflows folder of this server's N1 Code home. Open them from the command palette. While off, nothing in that folder runs; runs wait until it is on again.`}
          control={
            <ScopedSwitch
              settingKeys={["workflowsEnabled"]}
              checked={settings.workflowsEnabled}
              onCheckedChange={(checked) => updateSettings({ workflowsEnabled: Boolean(checked) })}
              aria-label={gt`Workflows`}
            />
          }
        />
        {settings.workflowsEnabled ? (
          <SettingsRow
            serverScoped
            {...setting("workflow-skipped-runs")}
            settingKeys={["workflowSkippedRunsKept"]}
            description={gt`How many skipped runs each workflow keeps. Runs that do work stay until you delete them. Set to 0 to keep none.`}
            resetAction={
              mixedSkippedRuns ||
              settings.workflowSkippedRunsKept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT ? (
                <SettingResetButton
                  ariaLabel={gt`Reset skipped runs kept`}
                  onClick={() =>
                    updateSettings({
                      workflowSkippedRunsKept: DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
                    })
                  }
                />
              ) : null
            }
            control={
              <div className="w-full sm:w-24">
                <NumberField
                  value={mixedSkippedRuns ? null : settings.workflowSkippedRunsKept}
                  min={0}
                  max={MAX_WORKFLOW_SKIPPED_RUNS_KEPT}
                  step={1}
                  format={NO_GROUPING}
                  size="sm"
                  onValueCommitted={(value) => {
                    if (value === null) return;
                    const clamped = Math.min(
                      MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
                      Math.max(0, Math.round(value)),
                    );
                    if (mixedSkippedRuns || clamped !== settings.workflowSkippedRunsKept) {
                      updateSettings({ workflowSkippedRunsKept: clamped });
                    }
                  }}
                >
                  <NumberFieldGroup>
                    <NumberFieldInput
                      aria-label={gt`Skipped runs kept`}
                      placeholder={mixedSkippedRuns ? gt`Mixed` : undefined}
                      onKeyDown={commitNumberFieldOnEnter}
                    />
                  </NumberFieldGroup>
                </NumberField>
              </div>
            }
          />
        ) : null}
      </SettingsSection>

      <SettingsSection id="orchestration-privacy" title={gt`Pure Local Mode`}>
        <SettingsRow
          title={gt`Zero telemetry & local-only runtime`}
          description={gt`N1 Code disables all product analytics (PostHog), OTLP external trace/metric/log exports, cloud relay authentication, and remote auto-updates. Orchestration MCP and worktree operations stay strictly on this machine.`}
          control={
            <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
              <ShieldCheckIcon className="size-3.5" />
              <T>Enforced</T>
            </span>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
