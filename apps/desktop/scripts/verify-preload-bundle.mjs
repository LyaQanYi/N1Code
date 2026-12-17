import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeTimers from "node:timers";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { parse } from "acorn";

const preloadExecutionTimeoutMs = 1_000;
const desktopPackage = JSON.parse(
  NodeFS.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const electronVersion = desktopPackage.dependencies.electron;
const contractsIpcUrl = new URL("../../../packages/contracts/src/ipc.ts", import.meta.url);

const stripTypeScriptComments = (source) => {
  let result = "";
  let index = 0;
  let quote = null;

  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];
    if (quote !== null) {
      result += ch;
      if (ch === "\\" && index + 1 < source.length) {
        result += next;
        index += 2;
        continue;
      }
      if (ch === quote || (ch === "\n" && quote !== "`")) {
        quote = null;
      }
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      result += ch;
      index += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") {
        index += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        index += 1;
      }
      index += 2;
      result += " ";
      continue;
    }
    result += ch;
    index += 1;
  }

  return result;
};

const findMatchingBrace = (source, openIndex) => {
  let depth = 0;
  let quote = null;

  for (let index = openIndex; index < source.length; index += 1) {
    const ch = source[index];
    if (quote !== null) {
      if (ch === "\\") {
        index += 1;
        continue;
      }
      if (ch === quote || (ch === "\n" && quote !== "`")) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
};

const parseInterfaces = (source) => {
  const cleaned = stripTypeScriptComments(source);
  const interfaces = new Map();
  const headerPattern =
    /(?:^|\n)\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)(?:\s*<[^>{]*>)?(?:\s+extends\s+([^{]+))?\s*\{/gu;

  for (const match of cleaned.matchAll(headerPattern)) {
    const name = match[1];
    const extendsClause = match[2];
    const openBraceIndex = match.index + match[0].length - 1;
    const closeBraceIndex = findMatchingBrace(cleaned, openBraceIndex);
    if (closeBraceIndex === -1) {
      throw new Error(`Unterminated interface declaration: ${name}`);
    }
    const baseNames = extendsClause
      ? extendsClause
          .split(",")
          .map((item) => item.trim().replace(/<.*>$/u, ""))
          .filter(Boolean)
      : [];
    interfaces.set(name, {
      baseNames,
      body: cleaned.slice(openBraceIndex + 1, closeBraceIndex),
    });
  }

  return interfaces;
};

const splitInterfaceMembers = (body) => {
  const members = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let quote = null;
  let start = 0;

  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index];
    if (quote !== null) {
      if (ch === "\\") {
        index += 1;
        continue;
      }
      if (ch === quote || (ch === "\n" && quote !== "`")) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "<") angleDepth += 1;
    else if (ch === ">" && body[index - 1] !== "=") angleDepth = Math.max(0, angleDepth - 1);
    else if (
      (ch === ";" || ch === ",") &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      angleDepth === 0
    ) {
      const member = body.slice(start, index).trim();
      if (member.length > 0) members.push(member);
      start = index + 1;
    }
  }

  const trailing = body.slice(start).trim();
  if (trailing.length > 0) members.push(trailing);
  return members;
};

export const extractDesktopBridgeApis = (contractsSource, rootInterfaceName = "DesktopBridge") => {
  const interfaces = parseInterfaces(contractsSource);
  if (!interfaces.has(rootInterfaceName)) {
    throw new Error(`Could not find interface ${rootInterfaceName} in contracts IPC source`);
  }

  const apis = [];
  const collectBody = (body, prefix, activeInterfaces) => {
    for (const member of splitInterfaceMembers(body)) {
      const headerMatch = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*\??\s*([:(<])/u.exec(member);
      if (headerMatch === null) continue;
      const propertyName = headerMatch[1];
      const delimiter = headerMatch[2];
      const nextPrefix = [...prefix, propertyName];

      if (delimiter !== ":") {
        apis.push(nextPrefix.join("."));
        continue;
      }

      const typeExpression = member.slice(headerMatch[0].length).trim();
      if (typeExpression.startsWith("{") && typeExpression.endsWith("}")) {
        collectBody(typeExpression.slice(1, -1), nextPrefix, activeInterfaces);
        continue;
      }
      if (interfaces.has(typeExpression) && !activeInterfaces.has(typeExpression)) {
        collectInterface(typeExpression, nextPrefix, activeInterfaces);
        continue;
      }
      apis.push(nextPrefix.join("."));
    }
  };

  const collectInterface = (interfaceName, prefix, activeInterfaces) => {
    const declaration = interfaces.get(interfaceName);
    if (declaration === undefined) return;
    const nextActive = new Set(activeInterfaces);
    nextActive.add(interfaceName);
    for (const baseName of declaration.baseNames) {
      if (interfaces.has(baseName) && !nextActive.has(baseName)) {
        collectInterface(baseName, prefix, nextActive);
      }
    }
    collectBody(declaration.body, prefix, nextActive);
  };

  collectInterface(rootInterfaceName, [], new Set());

  if (apis.length === 0) {
    throw new Error(`Extracted no APIs from interface ${rootInterfaceName}`);
  }

  return [...new Set(apis)];
};

export const expectedDesktopBridgeApis = extractDesktopBridgeApis(
  NodeFS.readFileSync(contractsIpcUrl, "utf8"),
);

const resolveBridgePath = (root, apiPath) => {
  let current = root;
  for (const segment of apiPath.split(".")) {
    if (typeof current !== "object" || current === null || !(segment in current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
};

const isSyntaxNode = (value) =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

const inspectBundle = (source) => {
  const runtimeImports = [];
  const visit = (node) => {
    if (node.type === "ImportExpression") {
      throw new Error("Desktop preload bundle contains a dynamic import() call");
    }

    if (node.type === "CallExpression" && node.callee.type === "Identifier") {
      if (node.callee.name === "require") {
        const [argument] = node.arguments;
        if (node.arguments.length !== 1 || argument?.type !== "Literal") {
          throw new Error("Desktop preload bundle contains a dynamic require() call");
        }
        if (typeof argument.value !== "string") {
          throw new Error("Desktop preload bundle contains a dynamic require() call");
        }
        runtimeImports.push(argument.value);
      }
    }

    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isSyntaxNode(item)) visit(item);
        }
      } else if (isSyntaxNode(child)) {
        visit(child);
      }
    }
  };

  visit(parse(source, { ecmaVersion: "latest", sourceType: "script" }));
  return runtimeImports;
};

const createSandboxModules = (exposedGlobals) => {
  const ipcRenderer = {
    invoke: () => Promise.resolve(undefined),
    off: () => undefined,
    on: () => undefined,
    removeListener: () => undefined,
    sendSync: () => undefined,
  };
  const electron = {
    contextBridge: {
      exposeInMainWorld: (name, api) => exposedGlobals.set(name, api),
    },
    ipcRenderer,
    webFrame: {
      getZoomFactor: () => 1,
    },
    webUtils: {
      getPathForFile: () => "",
    },
  };

  return new Map([
    ["electron", electron],
    ["electron/common", electron],
    ["electron/renderer", electron],
    ["events", NodeEvents.default],
    ["node:events", NodeEvents.default],
    ["timers", NodeTimers.default],
    ["node:timers", NodeTimers.default],
    ["url", NodeURL.default],
    ["node:url", NodeURL.default],
  ]);
};

const executeBundle = (source, sandboxModules) => {
  const sandboxProcess = {
    contextIsolated: true,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone CI verifier supplies the preload's host platform without loading Effect.
    platform: process.platform,
    versions: { electron: electronVersion },
  };
  const requireSandboxModule = (moduleName) => {
    if (!sandboxModules.has(moduleName)) {
      throw new Error(
        `Unsupported sandbox module requested during preload execution: ${moduleName}`,
      );
    }
    return sandboxModules.get(moduleName);
  };

  // A real preload loads with the page's DOM; no page events fire while the bundle runs here.
  const document = Object.assign(new EventTarget(), { fullscreenElement: null });
  const window = Object.assign(new EventTarget(), { document });

  NodeVM.runInNewContext(
    source,
    {
      document,
      process: sandboxProcess,
      require: requireSandboxModule,
      window,
    },
    {
      filename: "desktop-preload.cjs",
      timeout: preloadExecutionTimeoutMs,
    },
  );
};

export const verifyPreloadBundle = (source, { expectedApis = expectedDesktopBridgeApis } = {}) => {
  const runtimeImports = inspectBundle(source);
  const exposedGlobals = new Map();
  const sandboxModules = createSandboxModules(exposedGlobals);
  const unsupportedImports = [...new Set(runtimeImports)]
    .filter((moduleName) => !sandboxModules.has(moduleName))
    .toSorted();

  if (unsupportedImports.length > 0) {
    throw new Error(
      `Desktop preload bundle contains unsupported sandbox imports: ${unsupportedImports.join(", ")}`,
    );
  }

  executeBundle(source, sandboxModules);

  const desktopBridge = exposedGlobals.get("desktopBridge");
  const missingApis = expectedApis.filter(
    (api) => typeof resolveBridgePath(desktopBridge, api) !== "function",
  );
  if (!exposedGlobals.has("desktopBridge")) missingApis.unshift("desktopBridge exposure");

  if (missingApis.length > 0) {
    throw new Error(`Desktop preload bundle is missing executable APIs: ${missingApis.join(", ")}`);
  }
};

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  const preloadUrl = new URL("../dist-electron/preload.cjs", import.meta.url);
  const source = await NodeFSP.readFile(preloadUrl, "utf8");
  verifyPreloadBundle(source);
}
