import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const platformState = vi.hoisted(() => ({
  os: "ios" as "ios" | "android",
  phases: [] as Array<string>,
}));

vi.mock("nitro-ui-core", () => ({
  Platform: {
    get OS() {
      return platformState.os;
    },
  },
}));

vi.mock("./startupTrace.ts", () => ({
  markStartupPhase: (phase: string) => {
    platformState.phases.push(phase);
  },
}));

import { installAndroidIntlCaches, installPluralRulesCache } from "./intlPolyfills.ts";

describe("mobile-nitro intlPolyfills", () => {
  afterEach(() => {
    platformState.os = "ios";
    platformState.phases.length = 0;
  });

  it("installs Intl.Locale, Intl.DisplayNames, and Intl.PluralRules for supported locales", () => {
    expect(new Intl.Locale("pt-BR").region).toBe("BR");
    expect(new Intl.DisplayNames(["en"], { type: "language" }).of("ja")).toBe("Japanese");

    const en = new Intl.PluralRules("en");
    expect(en.select(1)).toBe("one");
    expect(en.select(2)).toBe("other");

    const ru = new Intl.PluralRules("ru");
    expect(ru.select(1)).toBe("one");
    expect(ru.select(2)).toBe("few");
    expect(ru.select(5)).toBe("many");

    const zh = new Intl.PluralRules("zh");
    expect(zh.select(1)).toBe("other");
  });

  it("caches Intl.PluralRules.prototype.select hits across instances with matching resolvedOptions", () => {
    const rawSelect = vi.fn(function (this: Intl.PluralRules, value: number): Intl.LDMLPluralRule {
      const options = this.resolvedOptions();
      if (options.type === "ordinal") {
        return value === 1 ? "one" : value === 2 ? "two" : "other";
      }
      return value === 1 ? "one" : "other";
    });
    const fakePrototype = { select: rawSelect };
    const restore = installPluralRulesCache(fakePrototype);

    try {
      const cardinalA = Object.assign(Object.create(fakePrototype) as Intl.PluralRules, {
        resolvedOptions: () =>
          ({ locale: "en", type: "cardinal" }) as Intl.ResolvedPluralRulesOptions,
      });
      const cardinalB = Object.assign(Object.create(fakePrototype) as Intl.PluralRules, {
        resolvedOptions: () =>
          ({ locale: "en", type: "cardinal" }) as Intl.ResolvedPluralRulesOptions,
      });
      const ordinal = Object.assign(Object.create(fakePrototype) as Intl.PluralRules, {
        resolvedOptions: () =>
          ({ locale: "en", type: "ordinal" }) as Intl.ResolvedPluralRulesOptions,
      });

      expect(cardinalA.select(1)).toBe("one");
      expect(cardinalA.select(1)).toBe("one");
      expect(cardinalB.select(1)).toBe("one");
      expect(rawSelect).toHaveBeenCalledTimes(1);

      expect(ordinal.select(2)).toBe("two");
      expect(ordinal.select(2)).toBe("two");
      expect(rawSelect).toHaveBeenCalledTimes(2);

      // Non-number inputs bypass the numeric cache and delegate directly.
      expect(cardinalA.select("1" as unknown as number)).toBe("other");
      expect(rawSelect).toHaveBeenCalledTimes(3);

      // Exceeding 1000 cached numeric entries resets the bucket to bound memory.
      for (let i = 0; i <= 1002; i += 1) {
        cardinalA.select(i);
      }
      const callsBeforeRecompute = rawSelect.mock.calls.length;
      expect(cardinalA.select(1)).toBe("one");
      expect(rawSelect.mock.calls.length).toBe(callsBeforeRecompute + 1);
    } finally {
      restore();
    }
  });

  it("caches Android localeCompare collator and Date.prototype.toLocale* formatters while preserving native edge cases", () => {
    const compareSpy = vi.fn((left: string, right: string) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const createCollator = vi.fn(() => ({ compare: compareSpy }) as unknown as Intl.Collator);
    const createdFormatters: Array<{
      readonly locales: Intl.LocalesArgument | undefined;
      readonly options: Intl.DateTimeFormatOptions | undefined;
    }> = [];
    const createDateTimeFormat = vi.fn(
      (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) => {
        createdFormatters.push({ locales, options });
        return new Intl.DateTimeFormat(locales, options);
      },
    );

    const nativeLocaleCompare = vi.fn(function (
      this: string,
      that: string,
      locales?: Intl.LocalesArgument,
      options?: Intl.CollatorOptions,
    ) {
      return String.prototype.localeCompare.call(this, that, locales, options);
    });
    const nativeToLocaleString = vi.fn(function (
      this: Date,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      return Date.prototype.toLocaleString.call(this, locales, options);
    });
    const nativeToLocaleDateString = vi.fn(function (
      this: Date,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      return Date.prototype.toLocaleDateString.call(this, locales, options);
    });
    const nativeToLocaleTimeString = vi.fn(function (
      this: Date,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      return Date.prototype.toLocaleTimeString.call(this, locales, options);
    });

    const stringProto: { localeCompare: typeof String.prototype.localeCompare } = {
      localeCompare: nativeLocaleCompare,
    };
    const dateProto: Pick<Date, "toLocaleString" | "toLocaleDateString" | "toLocaleTimeString"> = {
      toLocaleString: nativeToLocaleString,
      toLocaleDateString: nativeToLocaleDateString,
      toLocaleTimeString: nativeToLocaleTimeString,
    };

    const restore = installAndroidIntlCaches({
      stringPrototype: stringProto,
      datePrototype: dateProto,
      createCollator,
      createDateTimeFormat,
      maxDateFormatters: 4,
    });

    try {
      // Single shared collator handles default localeCompare calls; explicit args delegate to native.
      expect(createCollator).toHaveBeenCalledTimes(1);
      expect(stringProto.localeCompare.call("alpha", "beta")).toBe(-1);
      expect(stringProto.localeCompare.call("beta", "alpha")).toBe(1);
      expect(compareSpy).toHaveBeenCalledTimes(2);
      expect(nativeLocaleCompare).not.toHaveBeenCalled();

      stringProto.localeCompare.call("a", "b", "en-US");
      expect(nativeLocaleCompare).toHaveBeenCalledTimes(1);

      // Repeated Date formatting reuses the cached Intl.DateTimeFormat instance.
      const dateA = new Date("2026-06-15T12:34:56.000Z");
      const dateB = new Date("2026-06-16T08:00:00.000Z");
      const firstDateStr = dateProto.toLocaleDateString.call(dateA, "en-US", { timeZone: "UTC" });
      const secondDateStr = dateProto.toLocaleDateString.call(dateB, "en-US", { timeZone: "UTC" });
      expect(firstDateStr).toBe(
        new Intl.DateTimeFormat("en-US", {
          timeZone: "UTC",
          year: "numeric",
          month: "numeric",
          day: "numeric",
        }).format(dateA),
      );
      expect(secondDateStr).not.toBe(firstDateStr);
      expect(createDateTimeFormat).toHaveBeenCalledTimes(1);

      // Intl.Locale instances are keyed by tag rather than collapsing to "{}".
      const usLocale = new Intl.Locale("en-US");
      const deLocale = new Intl.Locale("de-DE");
      const usFormatted = dateProto.toLocaleDateString.call(dateA, usLocale, { timeZone: "UTC" });
      const deFormatted = dateProto.toLocaleDateString.call(dateA, deLocale, { timeZone: "UTC" });
      expect(usFormatted).not.toBe(deFormatted);
      expect(createDateTimeFormat).toHaveBeenCalledTimes(3);

      // Repeated Intl.Locale call hits cache.
      expect(dateProto.toLocaleDateString.call(dateB, usLocale, { timeZone: "UTC" })).toBe(
        new Intl.DateTimeFormat(usLocale, {
          timeZone: "UTC",
          year: "numeric",
          month: "numeric",
          day: "numeric",
        }).format(dateB),
      );
      expect(createDateTimeFormat).toHaveBeenCalledTimes(3);

      // Time-only calls apply default time fields and reuse their own cache key.
      const timeA = dateProto.toLocaleTimeString.call(dateA, "en-US", { timeZone: "UTC" });
      const timeA2 = dateProto.toLocaleTimeString.call(dateA, "en-US", { timeZone: "UTC" });
      expect(timeA).toBe(timeA2);
      expect(createDateTimeFormat).toHaveBeenCalledTimes(4);
      expect(createdFormatters[3]?.options).toMatchObject({
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });

      // Invalid Date, mismatched styles, and inherited option prototypes fall back to native.
      const invalidDate = new Date(Number.NaN);
      dateProto.toLocaleString.call(invalidDate, "en-US");
      expect(nativeToLocaleString).toHaveBeenCalledTimes(1);

      expect(() =>
        dateProto.toLocaleDateString.call(dateA, "en-US", { timeStyle: "short" }),
      ).toThrow(TypeError);
      expect(nativeToLocaleDateString).toHaveBeenCalledTimes(1);

      expect(() =>
        dateProto.toLocaleTimeString.call(dateA, "en-US", { dateStyle: "short" }),
      ).toThrow(TypeError);
      expect(nativeToLocaleTimeString).toHaveBeenCalledTimes(1);

      const inheritedOptions = Object.assign(Object.create({ timeZone: "UTC" }), {
        year: "numeric",
      }) as Intl.DateTimeFormatOptions;
      dateProto.toLocaleString.call(dateA, "en-US", inheritedOptions);
      expect(nativeToLocaleString).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  it("installs Android Intl caches automatically when imported with Platform.OS === 'android'", async () => {
    const origSelect = Intl.PluralRules.prototype.select;
    const origLocaleCompare = String.prototype.localeCompare;
    const origToLocaleString = Date.prototype.toLocaleString;
    const origToLocaleDateString = Date.prototype.toLocaleDateString;
    const origToLocaleTimeString = Date.prototype.toLocaleTimeString;

    platformState.os = "android";
    vi.resetModules();

    try {
      await import("./intlPolyfills.ts");

      expect(String.prototype.localeCompare).not.toBe(origLocaleCompare);
      expect(Date.prototype.toLocaleString).not.toBe(origToLocaleString);
      expect(Date.prototype.toLocaleDateString).not.toBe(origToLocaleDateString);
      expect(Date.prototype.toLocaleTimeString).not.toBe(origToLocaleTimeString);
      expect(platformState.phases).toContain("Intl polyfills installed");
      expect("alpha".localeCompare("beta")).toBeLessThan(0);
      expect(
        new Date("2026-06-15T12:34:56.000Z").toLocaleDateString("en-US", { timeZone: "UTC" }),
      ).toBe("6/15/2026");
    } finally {
      const pluralProto = Intl.PluralRules.prototype;
      const stringProto = String.prototype;
      const dateProto = Date.prototype;
      pluralProto.select = origSelect;
      stringProto.localeCompare = origLocaleCompare;
      dateProto.toLocaleString = origToLocaleString;
      dateProto.toLocaleDateString = origToLocaleDateString;
      dateProto.toLocaleTimeString = origToLocaleTimeString;
    }
  });
});
