// Hermes has no Intl.Locale, Intl.DisplayNames or Intl.PluralRules; without them gt-i18n can't
// pick plural branches and shared work-log summaries render as raw ICU ("{count, plural, ...}").
// Use forced installers for APIs absent in Nitro's Hermes build. The conditional installers
// run locale matching against the full supported-locale list before installing the same APIs.
import "@formatjs/intl-getcanonicallocales/polyfill";
import "@formatjs/intl-locale/polyfill";
import "@formatjs/intl-displaynames/polyfill-force";
import "@formatjs/intl-displaynames/locale-data/en";
import "@formatjs/intl-pluralrules/polyfill-force";
import "@formatjs/intl-pluralrules/locale-data/en";
import "@formatjs/intl-pluralrules/locale-data/de";
import "@formatjs/intl-pluralrules/locale-data/es";
import "@formatjs/intl-pluralrules/locale-data/fr";
import "@formatjs/intl-pluralrules/locale-data/ja";
import "@formatjs/intl-pluralrules/locale-data/ko";
import "@formatjs/intl-pluralrules/locale-data/pl";
import "@formatjs/intl-pluralrules/locale-data/pt";
import "@formatjs/intl-pluralrules/locale-data/ru";
import "@formatjs/intl-pluralrules/locale-data/sv";
import "@formatjs/intl-pluralrules/locale-data/zh";

import { Platform } from "nitro-ui-core";

import { markStartupPhase } from "./startupTrace.ts";

const PLURAL_CACHE_LIMIT = 1000;
const DATE_FORMATTER_CACHE_LIMIT = 500;
const DATE_FIELDS = ["weekday", "year", "month", "day"] as const;
const TIME_FIELDS = ["dayPeriod", "hour", "minute", "second", "fractionalSecondDigits"] as const;

// FormatJS runs decimal arithmetic on every select; category depends only on resolved options and value.
export function installPluralRulesCache(
  prototype: Pick<Intl.PluralRules, "select"> = Intl.PluralRules.prototype,
): () => void {
  const selectPlural = prototype.select;
  const rulesKeys = new WeakMap<Intl.PluralRules, string>();
  const categoriesByRules = new Map<string, Map<number, Intl.LDMLPluralRule>>();

  prototype.select = function (this: Intl.PluralRules, value: number) {
    if (typeof value !== "number") return selectPlural.call(this, value);
    let key = rulesKeys.get(this);
    if (key === undefined) {
      key = JSON.stringify(this.resolvedOptions());
      rulesKeys.set(this, key);
    }
    let categories = categoriesByRules.get(key);
    if (!categories || categories.size > PLURAL_CACHE_LIMIT) {
      categories = new Map();
      categoriesByRules.set(key, categories);
    }
    const cached = categories.get(value);
    if (cached !== undefined) return cached;
    const category = selectPlural.call(this, value);
    categories.set(value, category);
    return category;
  };

  return () => {
    prototype.select = selectPlural;
  };
}

export interface AndroidIntlCacheTargets {
  readonly stringPrototype?: { localeCompare: typeof String.prototype.localeCompare };
  readonly datePrototype?: Pick<
    Date,
    "toLocaleString" | "toLocaleDateString" | "toLocaleTimeString"
  >;
  readonly createCollator?: () => Intl.Collator;
  readonly createDateTimeFormat?: (
    locales?: Intl.LocalesArgument,
    options?: Intl.DateTimeFormatOptions,
  ) => Intl.DateTimeFormat;
  readonly maxDateFormatters?: number;
}

// Hermes on Android constructs fresh JNI collators and date formatters per call; reusing them avoids JNI churn.
export function installAndroidIntlCaches(targets: AndroidIntlCacheTargets = {}): () => void {
  const stringPrototype = targets.stringPrototype ?? String.prototype;
  const datePrototype = targets.datePrototype ?? Date.prototype;
  const createCollator = targets.createCollator ?? (() => new Intl.Collator());
  const createDateTimeFormat =
    targets.createDateTimeFormat ??
    ((locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(locales, options));
  const maxDateFormatters = targets.maxDateFormatters ?? DATE_FORMATTER_CACHE_LIMIT;

  const collator = createCollator();
  const originalLocaleCompare = stringPrototype.localeCompare;
  stringPrototype.localeCompare = function (
    this: string,
    that: string,
    locales?: Intl.LocalesArgument,
    options?: Intl.CollatorOptions,
  ) {
    return locales === undefined && options === undefined
      ? collator.compare(this, that)
      : originalLocaleCompare.call(this, that, locales, options);
  };

  const formatters = new Map<string, Intl.DateTimeFormat>();
  const cachedDateMethod = (
    native: (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) => string,
    required: "any" | "date" | "time",
    defaults: "all" | "date" | "time",
  ) =>
    function (this: Date, locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      // Preserve native TypeErrors, invalid-date formatting, and inherited option properties.
      if (
        (options != null && Object.getPrototypeOf(options) !== Object.prototype) ||
        (required === "date" && options?.timeStyle !== undefined) ||
        (required === "time" && options?.dateStyle !== undefined) ||
        Number.isNaN(this.getTime())
      ) {
        return native.call(this, locales, options);
      }
      // Intl.Locale stringifies to its tag (JSON would collapse it to {}); offset tracks device zone shifts.
      const normalizedLocales =
        locales != null && typeof locales === "object" ? [locales].flat().map(String) : locales;
      const key = JSON.stringify([
        required,
        defaults,
        normalizedLocales,
        options,
        options?.timeZone === undefined ? this.getTimezoneOffset() : null,
      ]);
      let formatter = formatters.get(key);
      if (!formatter) {
        if (formatters.size >= maxDateFormatters) {
          formatters.clear();
        }
        const has = (fields: ReadonlyArray<keyof Intl.DateTimeFormatOptions>) =>
          fields.some((field) => options?.[field] !== undefined);
        const needsDefaults =
          options?.dateStyle === undefined &&
          options?.timeStyle === undefined &&
          !(required !== "time" && has(DATE_FIELDS)) &&
          !(required !== "date" && has(TIME_FIELDS));
        formatter = createDateTimeFormat(locales, {
          ...options,
          ...(needsDefaults && defaults !== "time"
            ? { year: "numeric", month: "numeric", day: "numeric" }
            : {}),
          ...(needsDefaults && defaults !== "date"
            ? { hour: "numeric", minute: "numeric", second: "numeric" }
            : {}),
        });
        formatters.set(key, formatter);
      }
      return formatter.format(this);
    };

  const originalToLocaleString = datePrototype.toLocaleString;
  const originalToLocaleDateString = datePrototype.toLocaleDateString;
  const originalToLocaleTimeString = datePrototype.toLocaleTimeString;
  datePrototype.toLocaleString = cachedDateMethod(originalToLocaleString, "any", "all");
  datePrototype.toLocaleDateString = cachedDateMethod(originalToLocaleDateString, "date", "date");
  datePrototype.toLocaleTimeString = cachedDateMethod(originalToLocaleTimeString, "time", "time");

  return () => {
    stringPrototype.localeCompare = originalLocaleCompare;
    datePrototype.toLocaleString = originalToLocaleString;
    datePrototype.toLocaleDateString = originalToLocaleDateString;
    datePrototype.toLocaleTimeString = originalToLocaleTimeString;
  };
}

installPluralRulesCache();
if (Platform.OS === "android") {
  installAndroidIntlCaches();
}

markStartupPhase("Intl polyfills installed");
