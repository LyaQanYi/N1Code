import type {
  EnvironmentId,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerProvider,
} from "@n1code/contracts";
import { T, useGT, Var } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import {
  deriveKimiInstanceAuthSummary,
  deriveQoderInstanceAuthSummary,
  nextKimiConfigWithInheritHostAuthEnv,
  nextQoderConfigWithEdition,
} from "./ProviderAuthIsolationSection.logic";
import { SettingsRow } from "./settingsLayout";

export function QoderAuthIsolationSection({
  environmentId,
  environmentLabel,
  instanceId,
  instance,
  liveProvider,
  readOnly,
  onUpdateConfig,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly liveProvider: ServerProvider | undefined;
  readonly readOnly: boolean;
  readonly onUpdateConfig: (nextConfig: Record<string, unknown>) => void;
}) {
  const gt = useGT();
  const summary = deriveQoderInstanceAuthSummary({
    config: instance.config,
    environment: instance.environment,
    liveProvider,
  });
  const mismatch = summary.mismatch;
  const editionDisplay = summary.edition === "cn" ? "CN (qoderclicn)" : "Global (qodercli)";
  const inferredEditionDisplay =
    mismatch?.inferredEdition === "cn" ? "CN (qoderclicn)" : "Global (qodercli)";
  const authSourceText =
    summary.authSourceKind === "mismatch"
      ? gt`Blocked until Edition and Binary path match`
      : summary.authSourceKind === "instance-pat"
        ? gt`Instance environment (${{ variable: summary.accessTokenEnvName }})`
        : summary.authSourceKind === "host-pat"
          ? gt`Host environment (${{ variable: summary.accessTokenEnvName }})`
          : summary.authSourceKind === "cli-oauth"
            ? gt`CLI browser sign-in (${{ edition: editionDisplay }})`
            : summary.authSourceKind === "unauthenticated"
              ? gt`Not signed in`
              : gt`Not verified yet`;

  return (
    <>
      {mismatch ? (
        <div className="px-3 py-3 sm:px-4">
          <Alert variant="warning" size="compact">
            <AlertTriangleIcon aria-hidden />
            <AlertTitle>
              <T>Edition and binary path do not match</T>
            </AlertTitle>
            <AlertDescription>
              <p>
                <T>
                  Binary path{" "}
                  <code>
                    <Var>{mismatch.binaryPath}</Var>
                  </code>{" "}
                  targets <Var>{inferredEditionDisplay}</Var>, while Edition is set to{" "}
                  <Var>{editionDisplay}</Var>. Credentials resolve from Edition (
                  <code>
                    <Var>{summary.credentialsDirectory}</Var>
                  </code>
                  ), so sign-in and sign-out are blocked to protect the other region's account.
                </T>
              </p>
            </AlertDescription>
            {!readOnly ? (
              <AlertAction>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    onUpdateConfig(
                      nextQoderConfigWithEdition(instance.config, mismatch.inferredEdition),
                    )
                  }
                >
                  {mismatch.inferredEdition === "cn" ? gt`Switch to CN` : gt`Switch to Global`}
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        </div>
      ) : null}

      {!readOnly && liveProvider && !mismatch && liveProvider.setup?.canAuthenticate ? (
        <ProviderAuthenticationSection
          key={`${environmentId}:${instanceId}`}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          instanceId={instanceId}
          provider={liveProvider}
          readOnly={readOnly}
        />
      ) : !readOnly &&
        !mismatch &&
        (summary.authSourceKind === "instance-pat" || summary.authSourceKind === "host-pat") ? (
        <SettingsRow
          title={gt`Account`}
          description={
            summary.authSourceKind === "host-pat"
              ? gt`Using ${{ variable: summary.accessTokenEnvName }} from the host environment. Unset it to use browser sign-in.`
              : gt`Using ${{ variable: summary.accessTokenEnvName }} from this instance's environment. Clear it to use browser sign-in.`
          }
        />
      ) : null}

      <SettingsRow
        title={gt`Active edition`}
        description={gt`Controls the default CLI binary, credentials directory, and personal access token variable.`}
        control={
          <span className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">
            {editionDisplay}
          </span>
        }
      />
      <SettingsRow
        title={gt`Credentials directory`}
        description={gt`Location used for Qoder CLI sign-in and sign-out.`}
        control={
          <code className="max-w-full select-all font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {summary.credentialsDirectory}
          </code>
        }
      />
      <SettingsRow
        title={gt`Authentication source`}
        description={gt`Active credential source for this Qoder instance. Secret values are never displayed.`}
        control={
          <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {authSourceText}
          </span>
        }
      />
    </>
  );
}

export function KimiAuthIsolationSection({
  environmentId,
  environmentLabel,
  instanceId,
  instance,
  liveProvider,
  readOnly,
  onUpdateConfig,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly liveProvider: ServerProvider | undefined;
  readonly readOnly: boolean;
  readonly onUpdateConfig: (nextConfig: Record<string, unknown>) => void;
}) {
  const gt = useGT();
  const summary = deriveKimiInstanceAuthSummary({
    instanceId,
    config: instance.config,
    environment: instance.environment,
    liveProvider,
  });
  const authSourceText =
    summary.authSourceKind === "instance-api-key"
      ? gt`Instance environment (KIMI_API_KEY)`
      : summary.authSourceKind === "host-api-key"
        ? gt`Host environment (KIMI_API_KEY)`
        : summary.authSourceKind === "external-server"
          ? gt`External Kimi Code server`
          : summary.authSourceKind === "isolated-oauth"
            ? gt`Isolated instance OAuth login`
            : summary.authSourceKind === "default-oauth"
              ? gt`Instance OAuth login`
              : summary.authSourceKind === "unauthenticated"
                ? summary.effectiveInheritHostAuthEnv
                  ? gt`Not signed in`
                  : gt`Not signed in (host KIMI_API_KEY isolated)`
                : gt`Not verified yet`;

  return (
    <>
      {!readOnly && liveProvider && liveProvider.setup?.canAuthenticate ? (
        <ProviderAuthenticationSection
          key={`${environmentId}:${instanceId}`}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          instanceId={instanceId}
          provider={liveProvider}
          readOnly={readOnly}
        />
      ) : !readOnly &&
        (summary.authSourceKind === "instance-api-key" ||
          summary.authSourceKind === "host-api-key") ? (
        <SettingsRow
          title={gt`Account`}
          description={
            summary.authSourceKind === "host-api-key"
              ? gt`Using KIMI_API_KEY inherited from the host environment. Turn off host API key inheritance below to sign in independently with OAuth.`
              : gt`Using KIMI_API_KEY from this instance's environment. Clear it to use OAuth sign-in.`
          }
        />
      ) : null}

      <SettingsRow
        title={gt`Inherit host KIMI_API_KEY`}
        description={
          summary.isIsolatedByDefault
            ? gt`Off by default for additional or custom KIMI_CODE_HOME instances so each account can sign in independently. Turn on to share the host's KIMI_API_KEY.`
            : gt`On by default for the default Kimi Code instance. Turn off to ignore host KIMI_API_KEY and sign in independently with OAuth.`
        }
        control={
          <Switch
            checked={summary.effectiveInheritHostAuthEnv}
            disabled={readOnly}
            onCheckedChange={(checked) =>
              onUpdateConfig(
                nextKimiConfigWithInheritHostAuthEnv(instance.config, Boolean(checked)),
              )
            }
            aria-label={gt`Inherit host KIMI_API_KEY`}
          />
        }
      />

      <SettingsRow
        title={gt`Credentials directory`}
        description={gt`Effective KIMI_CODE_HOME directory storing OAuth credentials and sessions.`}
        control={
          <code className="max-w-full select-all font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {summary.homeDirectory}
          </code>
        }
      />
      <SettingsRow
        title={gt`Authentication source`}
        description={gt`Active credential source for this Kimi Code instance. Secret values are never displayed.`}
        control={
          <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {authSourceText}
          </span>
        }
      />
    </>
  );
}
