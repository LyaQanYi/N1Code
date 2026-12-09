export {
  threadPullRequestSearchTerms,
  visibleThreadPullRequests,
} from "@n1code/shared/threadPullRequests";
export {
  pullRequestListLines,
  type PullRequestListLine,
  type ThreadCurrentPullRequest,
  type ThreadPullRequestBadge,
  type ThreadPullRequestChain,
} from "@n1code/source-control-core/shared/threadPullRequests";
export declare const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadCurrentPullRequest,
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestChains,
  resolveThreadPullRequestBadge,
  threadPullRequestsOf,
  isThreadPullRequestDismissed,
  applyThreadPullRequestLinkUpdate,
}: {
  normalizeThreadPullRequestKey: (
    key: {
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    } & {
      readonly authority?: string;
      readonly url?: string;
    },
  ) => import("@n1code/contracts").ThreadPullRequestKey;
  legacyThreadPullRequestKey: (
    linked: Pick<
      import("@n1code/contracts").ThreadLinkedPullRequest,
      "repository" | "number" | "url"
    >,
    fallbackHost?: string,
  ) => import("@n1code/contracts").ThreadPullRequestKey;
  threadPullRequestKeysEqual: (
    left: {
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    } & {
      readonly authority?: string;
      readonly url?: string;
    },
    right: {
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    } & {
      readonly authority?: string;
      readonly url?: string;
    },
  ) => boolean;
  threadPullRequestKeyOf: (
    key: {
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    } & {
      readonly authority?: string;
      readonly url?: string;
    },
  ) => string;
  resolveThreadCurrentPullRequest: (
    links: ReadonlyArray<import("@n1code/contracts").ThreadPullRequestLink>,
  ) =>
    | import("@n1code/source-control-core/shared/threadPullRequests").ThreadCurrentPullRequest
    | null;
  resolveThreadCurrentPullRequestLink: (
    links: ReadonlyArray<import("@n1code/contracts").ThreadPullRequestLink>,
  ) => import("@n1code/contracts").ThreadPullRequestLink | null;
  resolveThreadPullRequestChains: (
    links: ReadonlyArray<import("@n1code/contracts").ThreadPullRequestLink>,
  ) => ReadonlyArray<
    import("@n1code/source-control-core/shared/threadPullRequests").ThreadPullRequestChain
  >;
  resolveThreadPullRequestBadge: (
    pullRequests: ReadonlyArray<import("@n1code/contracts").ThreadPullRequestLink> | undefined,
    status?: (link: import("@n1code/contracts").ThreadPullRequestLink) => {
      readonly state: NonNullable<
        import("@n1code/contracts").ThreadPullRequestLink["snapshot"]
      >["state"];
      readonly isDraft?: boolean | undefined;
    } | null,
  ) =>
    | import("@n1code/source-control-core/shared/threadPullRequests").ThreadPullRequestBadge
    | null;
  threadPullRequestsOf: (thread: {
    readonly pullRequests?:
      | ReadonlyArray<import("@n1code/contracts").ThreadPullRequestLink>
      | undefined;
    readonly linkedPullRequest?:
      | import("@n1code/contracts").ThreadLinkedPullRequest
      | null
      | undefined;
  }) => ReadonlyArray<import("@n1code/contracts").ThreadPullRequestLink>;
  isThreadPullRequestDismissed: (
    links: ReadonlyArray<import("@n1code/contracts").ThreadPullRequestLink>,
    url: string,
  ) => boolean;
  applyThreadPullRequestLinkUpdate: (
    thread: import("@n1code/contracts").OrchestrationV2AppThread,
    updated: import("@n1code/contracts").ThreadPullRequestLink,
  ) => import("@n1code/contracts").OrchestrationV2AppThread;
};
