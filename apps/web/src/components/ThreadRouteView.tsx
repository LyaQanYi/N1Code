import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@n1code/client-runtime/environment";
import { parseThreadKey, threadKey } from "@n1code/client-runtime/state/entities";
import { visibilityParentKey } from "@n1code/client-runtime/state/threads";
import type { ScopedThreadRef } from "@n1code/contracts";
import * as Option from "effect/Option";
import { Link, Navigate, useNavigate, useRouterState } from "@tanstack/react-router";
import { T } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import { getSplitTargetKey } from "../workspaceSplitLayout";
import ChatView from "./ChatView";
import { BackgroundThreadContext, HiddenThreadContext } from "./chat/backgroundThread";
import type { ChatSplitPaneContext, SinglePaneSplitActions } from "./chat/splitPaneTypes";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { useComposerDraftStore } from "../composerDraftStore";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import {
  useEnvironmentThreadRefs,
  useAnyEnvironmentHiding,
  useQuietThreadShell,
} from "../state/entities";
import { environmentUnreachableAtom } from "../state/presentation";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentShellStatus } from "../state/shell";
import { environmentThreadShells, threadFamilies, useEnvironmentThread } from "../state/threads";
import {
  buildThreadRouteParams,
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
  type ThreadRouteTarget,
} from "../threadRoutes";

/**
 * Keeps the family of an open thread the shell leaves out (an older settled thread) in the shell
 * rows until the route leaves it, so every reader of its shell row finds it.
 */
export function useOpenThreadFamily(threadRef: ScopedThreadRef | null, missing: boolean) {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  // Sticks to the route thread, so the row the family brings in does not release it.
  const [mountedKey, setMountedKey] = useState<string | null>(null);
  const nextKey = missing || mountedKey === key ? key : null;
  if (nextKey !== mountedKey) setMountedKey(nextKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the open thread's family in the thread family registry until the route leaves it
  useEffect(() => {
    const ref = mountedKey === null ? null : parseScopedThreadKey(mountedKey);
    if (ref === null) return;
    return threadFamilies.mount(appAtomRegistry, ref.environmentId, ref.threadId);
  }, [mountedKey]);
}

/**
 * Unkeyed so navigating between server threads reuses one ChatView. Rendered by the `_chat`
 * layout, since an element only survives a route swap when the same parent renders it. Draft
 * promotion runs in the draft store; this only follows the redirect it leaves behind.
 * `background` keeps the thread mounted, inert and in place under Settings or Usage.
 */
export function ThreadRouteView({
  target,
  background = false,
  insideSplitHost = false,
  splitPane,
  singlePaneSplitActions,
}: {
  target: ThreadRouteTarget;
  background?: boolean;
  insideSplitHost?: boolean;
  splitPane?: ChatSplitPaneContext;
  singlePaneSplitActions?: SinglePaneSplitActions;
}) {
  const isSplitMode = splitPane?.isSplitMode === true;
  const isExtraSplitPane = isSplitMode && !splitPane.isPrimary;
  const targetKey = getSplitTargetKey(target);
  const closeSplitPaneStable = useStableCallback(() => splitPane?.onClosePane());
  const navigateSplitTargetStable = useStableCallback((nextTarget: ThreadRouteTarget) =>
    splitPane?.onNavigateTarget?.(nextTarget),
  );
  const handledCloseTargetKeyRef = useRef<string | null>(null);
  const handledRedirectKeyRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets per-target deduplication guards when the pane navigates to a new target
  useEffect(() => {
    if (handledCloseTargetKeyRef.current !== targetKey) {
      handledCloseTargetKeyRef.current = null;
    }
    if (
      handledRedirectKeyRef.current !== null &&
      !handledRedirectKeyRef.current.startsWith(`${targetKey}->`)
    ) {
      handledRedirectKeyRef.current = null;
    }
  }, [targetKey]);
  const closeSplitPaneOnce = useStableCallback((staleTargetKey: string) => {
    if (handledCloseTargetKeyRef.current === staleTargetKey) return;
    handledCloseTargetKeyRef.current = staleTargetKey;
    closeSplitPaneStable();
  });
  const navigateSplitTargetOnce = useStableCallback(
    (sourceKey: string, nextTarget: ThreadRouteTarget) => {
      const transitionKey = `${sourceKey}->${getSplitTargetKey(nextTarget)}`;
      if (handledRedirectKeyRef.current === transitionKey) return;
      handledRedirectKeyRef.current = transitionKey;
      navigateSplitTargetStable(nextTarget);
    },
  );
  const navigate = useNavigate();
  // Matches still name the thread being left while a navigation away from it loads.
  const navigating = useRouterState({ select: (state) => state.isLoading });
  const draftId = target.kind === "draft" ? target.draftId : null;
  const draftSession = useComposerDraftStore((store) =>
    draftId === null ? null : store.getDraftSession(draftId),
  );
  const draftRedirect = useComposerDraftStore((store) =>
    draftId === null ? null : store.getPromotedDraftRedirect(draftId),
  );
  const serverThreadRef = target.kind === "server" ? target.threadRef : null;
  const serverThreadShell = useQuietThreadShell(serverThreadRef);
  const shellStatus = useEnvironmentShellStatus(serverThreadRef?.environmentId ?? null);
  const environmentThreadRefs = useEnvironmentThreadRefs(serverThreadRef?.environmentId ?? null);
  const environmentUnreachable = useAtomValue(
    environmentUnreachableAtom(serverThreadRef?.environmentId ?? null),
  );
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(shellStatus);
  const draftThread = useComposerDraftStore((store) =>
    serverThreadRef ? store.getDraftThreadByRef(serverThreadRef) : null,
  );
  // Reached from the sidebar before finalize, the thread still has its draft.
  const serverThreadDraftId = useComposerDraftStore((store) =>
    serverThreadRef ? store.getDraftIdByRef(serverThreadRef) : null,
  );
  // The ChatView that carried a draft keeps its key through the redirect to its thread, and only
  // until the route leaves that thread, so later visits reuse the shared unkeyed ChatView.
  const [handoffKey, setHandoffKey] = useState<{ threadKey: string; key: string } | null>(null);
  const nextHandoffKey =
    draftId !== null && draftSession === null && draftRedirect
      ? handoffKey?.key === draftId
        ? handoffKey
        : { threadKey: scopedThreadKey(draftRedirect), key: draftId }
      : serverThreadRef && handoffKey?.threadKey === scopedThreadKey(serverThreadRef)
        ? handoffKey
        : serverThreadRef && serverThreadDraftId
          ? { threadKey: scopedThreadKey(serverThreadRef), key: serverThreadDraftId }
          : null;
  if (nextHandoffKey !== handoffKey) {
    setHandoffKey(nextHandoffKey);
  }
  const environmentHasDraftThreads = useComposerDraftStore((store) =>
    serverThreadRef ? store.hasDraftThreadsInEnvironment(serverThreadRef.environmentId) : false,
  );
  // Until the shell lists the thread, its own load (HTTP, then the socket)
  // decides whether it exists. Read only then: once listed, ChatView keeps
  // this stream open and its updates need not re-render the route.
  const unlistedThreadRef =
    target.kind === "server" && serverThreadShell === null && draftThread === null
      ? target.threadRef
      : null;
  const unlistedThreadDetail = useEnvironmentThread(
    unlistedThreadRef?.environmentId ?? null,
    unlistedThreadRef?.threadId ?? null,
  );
  useOpenThreadFamily(serverThreadRef, bootstrapComplete && unlistedThreadRef !== null);
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const unlistedThread = Option.getOrNull(Option.map(unlistedThreadDetail.data, (p) => p.thread));
  const unlistedParentKey =
    unlistedThreadRef === null || unlistedThread === null
      ? null
      : visibilityParentKey(unlistedThreadRef.environmentId, unlistedThread);
  const unlistedParentShell = useQuietThreadShell(
    unlistedParentKey === null ? null : parseThreadKey(unlistedParentKey),
  );
  const hidingAnywhere = useAnyEnvironmentHiding();
  const draftRedirectShell = useQuietThreadShell(draftRedirect ?? null);
  const hiddenByTagFilter = serverThreadRef !== null && hiddenKeys.has(threadKey(serverThreadRef));
  // Cached detail can predate a tag or an archive, so while hiding an off-shell thread opens only
  // as the child of a loaded, visible parent (lineage never changes); anything else stays closed.
  const offShellBlocked =
    hidingAnywhere &&
    unlistedThreadRef !== null &&
    !(
      unlistedParentKey !== null &&
      unlistedParentShell !== null &&
      !hiddenKeys.has(unlistedParentKey)
    );
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: serverThreadShell !== null,
    serverThreadDeleted: serverThreadShell?.deletedAt != null,
    unlistedThreadDetail,
    draftThreadExists: draftThread !== null,
    environmentUnreachable,
  });
  const environmentHasAnyThreads = environmentThreadRefs.length > 0 || environmentHasDraftThreads;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending file drops and navigates the router home once a server thread is confirmed missing
  useEffect(() => {
    if (target.kind !== "server" || !bootstrapComplete) {
      return;
    }
    if (renderState === "missing") {
      const { clearPendingFileDropsForThread } = useSidebarPendingFileDropStore.getState();
      clearPendingFileDropsForThread(target.threadRef);
      if (isSplitMode) {
        if (!background) {
          closeSplitPaneOnce(targetKey);
        }
        return;
      }
      // A navigation under way, such as archive opening the project's draft, is not replaced.
      if (environmentHasAnyThreads && !background && !navigating) {
        void navigate({ to: "/", replace: true });
      }
    }
  }, [
    background,
    bootstrapComplete,
    closeSplitPaneOnce,
    environmentHasAnyThreads,
    isSplitMode,
    navigate,
    navigating,
    renderState,
    target,
    targetKey,
  ]);

  // Inside a split pane, update that specific leaf when its draft promotes or disappears instead of hijacking the router.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles promoted/discarded draft targets inside a split pane leaf
  useEffect(() => {
    if (!isSplitMode || background) return;
    if (target.kind === "draft") {
      if (draftSession) {
        if (
          hiddenKeys.has(
            threadKey({
              environmentId: draftSession.environmentId,
              threadId: draftSession.threadId,
            }),
          )
        ) {
          closeSplitPaneOnce(targetKey);
        }
        return;
      }
      if (draftRedirect) {
        if (hiddenKeys.has(threadKey(draftRedirect))) {
          closeSplitPaneOnce(targetKey);
        } else {
          navigateSplitTargetOnce(targetKey, { kind: "server", threadRef: draftRedirect });
        }
        return;
      }
      closeSplitPaneOnce(targetKey);
      return;
    }
    if (hiddenByTagFilter || (offShellBlocked && bootstrapComplete && unlistedThread !== null)) {
      closeSplitPaneOnce(targetKey);
    }
  }, [
    background,
    bootstrapComplete,
    closeSplitPaneOnce,
    draftRedirect,
    draftSession,
    hiddenByTagFilter,
    hiddenKeys,
    isSplitMode,
    navigateSplitTargetOnce,
    offShellBlocked,
    target.kind,
    targetKey,
    unlistedThread,
  ]);

  let view: React.ReactNode = null;
  let redirect: React.ReactNode = null;
  if (target.kind === "draft") {
    if (
      draftSession &&
      hiddenKeys.has(
        threadKey({ environmentId: draftSession.environmentId, threadId: draftSession.threadId }),
      )
    ) {
      // A draft whose thread is already live and hidden (mid-promotion): never mount it.
      redirect = <Navigate to="/" replace />;
    } else if (draftSession) {
      view = (
        <ChatView
          key={target.draftId}
          draftId={target.draftId}
          environmentId={draftSession.environmentId}
          threadId={draftSession.threadId}
          routeKind="draft"
          forceExpandedMobileComposer
          {...(splitPane ? { splitPane } : {})}
          {...(singlePaneSplitActions ? { singlePaneSplitActions } : {})}
        />
      );
    } else if (draftRedirect && hiddenKeys.has(threadKey(draftRedirect))) {
      // Back to a promoted draft whose thread is now hidden: never mount it.
      redirect = <Navigate to="/" replace />;
    } else if (draftRedirect && hidingAnywhere && draftRedirectShell === null) {
      // While hiding, a thread outside the live list is judged by the server route, unmounted here.
      redirect = (
        <Navigate
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(draftRedirect)}
          replace
        />
      );
    } else if (draftRedirect) {
      // Same slot and key as the server route renders, so the swap keeps this instance.
      view = (
        <ChatView
          key={target.draftId}
          environmentId={draftRedirect.environmentId}
          threadId={draftRedirect.threadId}
          routeKind="server"
          {...(splitPane ? { splitPane } : {})}
          {...(singlePaneSplitActions ? { singlePaneSplitActions } : {})}
        />
      );
      if (!isExtraSplitPane) {
        redirect = (
          <Navigate
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(draftRedirect)}
            replace
          />
        );
      }
    } else if (!isExtraSplitPane) {
      redirect = <Navigate to="/" replace />;
    }
  } else if (renderState === "unreachable") {
    view = <UnreachableEnvironmentState />;
  } else if (hiddenByTagFilter) {
    if (!isExtraSplitPane) redirect = <Navigate to="/" replace />;
  } else if (offShellBlocked) {
    // Before the shell bootstraps, a listed visible thread can still look off-shell.
    if (!isExtraSplitPane && bootstrapComplete && unlistedThread !== null) {
      redirect = <Navigate to="/" replace />;
    }
  } else if (renderState === "ready" || (renderState === "loading" && serverThreadShell !== null)) {
    view = (
      <ChatView
        key={nextHandoffKey?.key}
        environmentId={target.threadRef.environmentId}
        threadId={target.threadRef.threadId}
        routeKind="server"
        {...(splitPane ? { splitPane } : {})}
        {...(singlePaneSplitActions ? { singlePaneSplitActions } : {})}
      />
    );
  }

  const effectiveBackground =
    background || (isSplitMode && splitPane ? !splitPane.isFocused : false);
  const body = (
    <>
      <BackgroundThreadContext value={effectiveBackground}>
        <HiddenThreadContext value={background}>{view}</HiddenThreadContext>
      </BackgroundThreadContext>
      {background || isSplitMode ? null : redirect}
    </>
  );

  if (insideSplitHost || isSplitMode) {
    return (
      <div
        className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden overscroll-y-none"
        inert={background}
      >
        {body}
      </div>
    );
  }

  return (
    <SidebarInset
      className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
      inert={background}
    >
      {body}
    </SidebarInset>
  );
}

function UnreachableEnvironmentState() {
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyTitle>
          <T>Thread unavailable</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>This thread is on an environment this app is not connected to.</T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button render={<Link to="/settings/general" />} size="sm">
          <T>Open Settings</T>
        </Button>
      </EmptyContent>
    </Empty>
  );
}
