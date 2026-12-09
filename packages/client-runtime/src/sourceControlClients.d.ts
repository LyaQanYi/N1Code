import {
  HostCredentialSettings,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
} from "@n1code/source-control-core/shared/definition";
import type {
  ServerSettings,
  SourceControlAppAccessInput,
  SourceControlProviderDiscoveryItem,
} from "@n1code/contracts";
import { type M } from "gt-i18n";
export {
  isMonochromeSourceControlIcon,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
  type ChangeRequestLink,
  type ChangeRequestTerminology,
  type HostAccountChoice,
  type HostCredentialSettings,
  type ParsedChangeRequestUrl,
  type ReferenceAutolink,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
  type SourceControlIcon,
} from "@n1code/source-control-core/shared/definition";
export declare const sourceControlClients: import("@n1code/source-control-core/shared/definition").SourceControlDefinitionRegistry;
/** The saved per-hostname accounts and tokens of a host whose definition has `credentials`. */
export declare function readHostCredentialSettings(
  settings: Pick<ServerSettings, "sourceControlHosts">,
  kind: string,
): HostCredentialSettings;
/** A host's change request term where it opens a sentence: "Merge request merged". */
export declare function capitalizeTerm(term: string): string;
/** The repository a remote names, when its host has an app sign-in that could reach it. */
export declare function appSignInTargetForRemote(remoteUrl: string): {
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  readonly input: SourceControlAppAccessInput;
} | null;
export declare const sourceControlProviderReady: (
  item: SourceControlProviderDiscoveryItem,
) => boolean;
/** The line under a provider's name: whether it works on this server, and what to do if not. */
export declare function sourceControlProviderSummary(
  item: SourceControlProviderDiscoveryItem,
  resolve?: M,
): string;
export type SourceControlHostSettings = NonNullable<SourceControlDefinition["settings"]>;
/** The fields a host declares, in its own order, with what its schema says about each. */
export declare function sourceControlHostSettingsFields(settings: SourceControlHostSettings): {
  key: string;
  label: string;
  description: string | undefined;
  placeholder: string | undefined;
  secret: boolean;
}[];
