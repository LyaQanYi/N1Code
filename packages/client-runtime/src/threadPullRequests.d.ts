export { threadPullRequestSearchTerms, visibleThreadPullRequests, } from "@t3tools/shared/threadPullRequests";
export { pullRequestListLines, type PullRequestListLine, type ThreadCurrentPullRequest, type ThreadPullRequestBadge, type ThreadPullRequestChain, } from "@t3tools/source-control-core/shared/threadPullRequests";
export declare const { normalizeThreadPullRequestKey, legacyThreadPullRequestKey, threadPullRequestKeysEqual, threadPullRequestKeyOf, resolveThreadCurrentPullRequest, resolveThreadCurrentPullRequestLink, resolveThreadPullRequestChains, resolveThreadPullRequestBadge, threadPullRequestsOf, isThreadPullRequestDismissed, applyThreadPullRequestLinkUpdate, }: {
    normalizeThreadPullRequestKey: (key: {
        readonly host: string;
        readonly repository: string;
        readonly number: number;
    } & {
        readonly authority?: string;
        readonly url?: string;
    }) => import("@t3tools/contracts").ThreadPullRequestKey;
    legacyThreadPullRequestKey: (linked: Pick<import("@t3tools/contracts").ThreadLinkedPullRequest, "repository" | "number" | "url">, fallbackHost?: string) => import("@t3tools/contracts").ThreadPullRequestKey;
    threadPullRequestKeysEqual: (left: {
        readonly host: string;
        readonly repository: string;
        readonly number: number;
    } & {
        readonly authority?: string;
        readonly url?: string;
    }, right: {
        readonly host: string;
        readonly repository: string;
        readonly number: number;
    } & {
        readonly authority?: string;
        readonly url?: string;
    }) => boolean;
    threadPullRequestKeyOf: (key: {
        readonly host: string;
        readonly repository: string;
        readonly number: number;
    } & {
        readonly authority?: string;
        readonly url?: string;
    }) => string;
    resolveThreadCurrentPullRequest: (links: ReadonlyArray<import("@t3tools/contracts").ThreadPullRequestLink>) => import("@t3tools/source-control-core/shared/threadPullRequests").ThreadCurrentPullRequest | null;
    resolveThreadCurrentPullRequestLink: (links: ReadonlyArray<import("@t3tools/contracts").ThreadPullRequestLink>) => import("@t3tools/contracts").ThreadPullRequestLink | null;
    resolveThreadPullRequestChains: (links: ReadonlyArray<import("@t3tools/contracts").ThreadPullRequestLink>) => ReadonlyArray<import("@t3tools/source-control-core/shared/threadPullRequests").ThreadPullRequestChain>;
    resolveThreadPullRequestBadge: (pullRequests: ReadonlyArray<import("@t3tools/contracts").ThreadPullRequestLink> | undefined, status?: (link: import("@t3tools/contracts").ThreadPullRequestLink) => {
        readonly state: NonNullable<import("@t3tools/contracts").ThreadPullRequestLink["snapshot"]>["state"];
        readonly isDraft?: boolean | undefined;
    } | null) => import("@t3tools/source-control-core/shared/threadPullRequests").ThreadPullRequestBadge | null;
    threadPullRequestsOf: (thread: {
        readonly pullRequests?: ReadonlyArray<import("@t3tools/contracts").ThreadPullRequestLink> | undefined;
        readonly linkedPullRequest?: import("@t3tools/contracts").ThreadLinkedPullRequest | null | undefined;
    }) => ReadonlyArray<import("@t3tools/contracts").ThreadPullRequestLink>;
    isThreadPullRequestDismissed: (links: ReadonlyArray<import("@t3tools/contracts").ThreadPullRequestLink>, url: string) => boolean;
    applyThreadPullRequestLinkUpdate: (thread: import("@t3tools/contracts").OrchestrationV2AppThread, updated: import("@t3tools/contracts").ThreadPullRequestLink) => import("@t3tools/contracts").OrchestrationV2AppThread;
};
