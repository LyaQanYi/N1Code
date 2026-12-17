const DEFAULT_REPOSITORY_URL = "https://github.com/LyaQanYi/N1Code";
const DEFAULT_LEGAL_URL = `${DEFAULT_REPOSITORY_URL}/blob/main/LICENSE`;
const DEFAULT_ALLOWED_LEGAL_DOCUMENT_URLS = [
  DEFAULT_LEGAL_URL,
  `${DEFAULT_REPOSITORY_URL}/blob/main/TRADEMARK.md`,
  `${DEFAULT_REPOSITORY_URL}/blob/main/SECURITY.md`,
  `${DEFAULT_REPOSITORY_URL}/blob/main/docs/user/telemetry.md`,
  DEFAULT_REPOSITORY_URL,
] as const;

function resolveMarketingSiteOverride(override: string | undefined): URL | null {
  const trimmed = override?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }

    url.search = "";
    url.hash = "";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
    return url;
  } catch {
    return null;
  }
}

function webDocumentIdentity(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

function resolveLegalDocuments(override: string | undefined): {
  readonly legalUrl: string;
  readonly allowedUrls: ReadonlyArray<string>;
} {
  const siteUrl = resolveMarketingSiteOverride(override);
  if (siteUrl === null) {
    return {
      legalUrl: DEFAULT_LEGAL_URL,
      allowedUrls: DEFAULT_ALLOWED_LEGAL_DOCUMENT_URLS,
    };
  }
  const legalUrl = new URL("legal", siteUrl).toString();
  return {
    legalUrl,
    allowedUrls: [
      legalUrl,
      new URL("privacy-policy", siteUrl).toString(),
      new URL("terms-of-service", siteUrl).toString(),
      new URL("security-policy", siteUrl).toString(),
    ],
  };
}

const RESOLVED_LEGAL_DOCUMENTS = resolveLegalDocuments(process.env.EXPO_PUBLIC_MARKETING_SITE_URL);

export const LEGAL_URL = RESOLVED_LEGAL_DOCUMENTS.legalUrl;

const ALLOWED_LEGAL_DOCUMENT_IDENTITIES = new Set(
  RESOLVED_LEGAL_DOCUMENTS.allowedUrls
    .map(webDocumentIdentity)
    .filter((value): value is string => value !== null),
);

export function isLegalDocumentUrl(value: string): boolean {
  const identity = webDocumentIdentity(value);
  return identity !== null && ALLOWED_LEGAL_DOCUMENT_IDENTITIES.has(identity);
}
