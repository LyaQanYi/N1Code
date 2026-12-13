import { useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@n1code/client-runtime/relay";
import {
  type ConnectMcpApprovalCall,
  ConnectMcpApprovalUnavailableError,
} from "@n1code/client-runtime/state/connectMcpApproval";
import { type AuthMcpApprovalDetails, EnvironmentId } from "@n1code/contracts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { msg, T, useGT } from "gt-react";
import { lazy, Suspense, type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { m } from "../../i18n/messages";

import { isElectron } from "../../env";
import { runConnectMcpApproval } from "../../state/connectMcpApproval";
import { resolveClerkSignInProps } from "../clerk/authRedirect";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import {
  type McpApprovalAnswer,
  type McpApprovalTransport,
  McpConsent,
  readAuthorizationRequest,
} from "./ConnectAgentSurface";

const isUnavailable = Schema.is(ConnectMcpApprovalUnavailableError);

interface ApproveAgentClerkState {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly loadFailed: boolean;
  readonly openSignIn: () => void;
  readonly signOut: () => Promise<void>;
  readonly retryLoad: () => void;
}

// Lazy behind hasCloudPublicConfig(): keeps @clerk/react out of pure-local bundles and
// prevents Clerk hooks from throwing when rendered without <ClerkProvider>.
const LazyApproveAgentClerkBridge = lazy(async () => {
  const [{ useAuth, useClerk }, { retryClerkLoad, useClerkLoadFailed }] = await Promise.all([
    import("@clerk/react"),
    import("../clerk/clerkLoadFailure"),
  ]);

  function ApproveAgentClerkBridge({
    render,
  }: {
    readonly render: (clerk: ApproveAgentClerkState) => ReactNode;
  }) {
    const clerk = useClerk();
    const { isLoaded, isSignedIn } = useAuth();
    const loadFailed = useClerkLoadFailed();
    const openSignIn = () =>
      clerk.openSignIn(resolveClerkSignInProps(window.location.href, isElectron));
    const signOut = () => clerk.signOut({ redirectUrl: window.location.href });
    return render({
      isLoaded,
      isSignedIn,
      loadFailed,
      openSignIn,
      signOut,
      retryLoad: retryClerkLoad,
    });
  }

  return { default: ApproveAgentClerkBridge };
});

function readEnvironmentId(): EnvironmentId | null {
  const value = new URL(window.location.href).searchParams.get("environment");
  return value ? EnvironmentId.make(value) : null;
}

/** Sends each call with the owner's N1 Connect session and remembers where the environment is. */
function connectTransport(
  environmentId: EnvironmentId,
  onEnvironment: (environment: { readonly url: string; readonly label: string }) => void,
): McpApprovalTransport {
  const send = async (
    call: ConnectMcpApprovalCall,
  ): Promise<McpApprovalAnswer<AuthMcpApprovalDetails>> => {
    const result = await runConnectMcpApproval(environmentId, call);
    if (Result.isFailure(result)) {
      return {
        kind: "error",
        message: isUnavailable(result.failure)
          ? result.failure.message
          : m(msg("Could not reach this environment. Try again.")),
      };
    }
    onEnvironment({
      url: result.success.environmentUrl,
      label: result.success.environmentLabel,
    });
    const { answer } = result.success;
    switch (answer.kind) {
      case "details":
        return { kind: "ok", value: answer.details };
      case "redirect":
        return { kind: "redirect", url: answer.url };
      case "refused":
        return { kind: "error", message: answer.message };
    }
  };
  return {
    load: (authorization) => send({ kind: "approval", payload: authorization }),
    decide: (authorization, decision) =>
      send({ kind: "decision", payload: { authorization, decision } }),
  };
}

/**
 * The consent screen for an agent sign-in on a N1 Connect environment: the owner signs in to
 * N1 Connect here and approves with that session, so no sign-in code is needed.
 */
export function ApproveAgentSurface() {
  if (!hasCloudPublicConfig()) return null;
  return (
    <Suspense fallback={null}>
      <LazyApproveAgentClerkBridge
        render={(clerk) => <ApproveAgentSurfaceContent clerk={clerk} />}
      />
    </Suspense>
  );
}

function ApproveAgentSurfaceContent({ clerk }: { readonly clerk: ApproveAgentClerkState }) {
  const gt = useGT();
  const [environmentId] = useState(readEnvironmentId);
  const [authorization] = useState(readAuthorizationRequest);
  // Another site could frame this page and steer a click onto Approve.
  const [framed] = useState(() => window.top !== window.self);
  const [environment, setEnvironment] = useState<{
    readonly url: string;
    readonly label: string;
  } | null>(null);
  const [transport] = useState(() =>
    environmentId === null ? null : connectTransport(environmentId, setEnvironment),
  );
  const { isLoaded, isSignedIn, loadFailed, openSignIn, signOut, retryLoad } = clerk;
  const session = useAtomValue(managedRelaySessionAtom);
  const signInOpened = useRef(false);

  const openSignInOnLoad = useEffectEvent(openSignIn);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens Clerk sign-in once Clerk has loaded and nobody is signed in
  useEffect(() => {
    if (!isLoaded || isSignedIn || signInOpened.current || framed) return;
    signInOpened.current = true;
    openSignInOnLoad();
  }, [framed, isLoaded, isSignedIn]);

  if (environmentId === null || transport === null) {
    return (
      <Message
        title={gt`This sign-in link is incomplete`}
        description={gt`Close this page and start the sign-in again from your agent.`}
      />
    );
  }

  if (framed) {
    return (
      <Message
        title={gt`Open this page in its own window`}
        description={gt`For your safety, agent sign-ins cannot be approved inside another site.`}
      />
    );
  }

  if (loadFailed) {
    return (
      <Message
        title={gt`Could not load sign-in`}
        description={gt`N1 Connect sign-in did not load. Check your connection, then try again.`}
      >
        <div className="mt-6">
          <Button type="button" onClick={retryLoad}>
            <T>Retry sign-in</T>
          </Button>
        </div>
      </Message>
    );
  }

  if (!isLoaded || (isSignedIn && session === null)) {
    return (
      <StandalonePage>
        <StandalonePageHeader
          context={gt`Agent sign-in`}
          title={gt`Connecting to N1 Connect`}
          description={gt`One moment while your account loads.`}
        />
        <Spinner className="mt-6" size="lg" tone="muted" />
      </StandalonePage>
    );
  }

  if (!isSignedIn) {
    return (
      <Message
        title={gt`Sign in to approve`}
        description={gt`Sign in to N1 Connect with the account this environment is linked to.`}
      >
        <div className="mt-6">
          <Button type="button" onClick={openSignIn}>
            <T>Sign in</T>
          </Button>
        </div>
      </Message>
    );
  }

  const search = new URLSearchParams(window.location.search);
  search.delete("environment");
  return (
    <McpConsent
      authorization={authorization}
      transport={transport}
      requireLevelChoice
      environmentLabel={environment?.label}
      footer={
        <div className="mt-6 flex flex-wrap gap-2">
          {environment ? (
            <Button
              size="sm"
              variant="link"
              render={
                <a href={`${new URL("/connect-agent", environment.url).toString()}?${search}`} />
              }
            >
              <T>Use a sign-in code instead</T>
            </Button>
          ) : null}
          <Button size="sm" variant="link" onClick={() => void signOut()} type="button">
            <T>Use another account</T>
          </Button>
        </div>
      }
    />
  );
}

function Message({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  return (
    <StandalonePage>
      <StandalonePageHeader context={gt`Agent sign-in`} title={title} description={description} />
      {children}
    </StandalonePage>
  );
}
