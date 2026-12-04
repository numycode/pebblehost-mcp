// Secret-safe structured config editing for config_get and config_set. Only files in CONFIG_POLICIES
// are reachable. Values are read and changed through the parsed YAML document, secrets are masked
// server-side, and a change replaces only the target value's own bytes in the file, so every other
// byte (comments, indentation, quoting, trailing spaces) stays as it was.
import { isAlias, isMap, isNode, isScalar, isSeq, parseDocument, Scalar, stringify, visit, type Document, type Node, type YAMLMap, type YAMLSeq } from "yaml";
import { isConfigSecretKey, normalizedSegments, REDACTED, SNAPSHOT_DIR } from "./guard.js";

export interface ConfigPolicy {
  /** The file's path as it is on the server; tools always read and write this exact path. */
  path: string;
  format: "yaml";
  /** Key paths config_set may change: these keys and everything under them. */
  writable: string[];
  /** Key paths under writable that config_set still refuses. */
  notWritable: string[];
  /** Key paths that are masked by config_get and never writable, whatever the name rule says. */
  secrets: string[];
  /**
   * Exact key paths (case-sensitive, not their children) that the name rule would mask but that hold
   * settings, not secrets. One counts only while its current value is a boolean or whole number;
   * any other value is treated as secret. secrets and notWritable always win.
   */
  nameRuleExemptions: string[];
}

export const CONFIG_POLICIES: readonly ConfigPolicy[] = [
  {
    path: "plugins/AuthMe/config.yml",
    format: "yaml",
    writable: ["settings", "Protection", "Security", "Purge", "limbo", "GroupOptions"],
    notWritable: ["settings.security.passwordHash", "settings.security.legacyHashes"],
    secrets: [
      "Protection.geoIpDatabase.licenseKey",
      "Protection.geoIpDatabase.clientId",
      "DataSource.mySQLUsername",
      "DataSource.mySQLPassword",
      "Email.mailAccount",
      "Email.mailPassword",
      "Email.mailAddress",
      "Hooks.proxySharedSecret",
    ],
    nameRuleExemptions: [
      "settings.restrictions.kickOnWrongPassword",
      "settings.restrictions.displayOtherAccounts",
      "settings.registration.dialog.showForgotPasswordButton",
      "settings.security.minPasswordLength",
      "settings.security.passwordMaxLength",
      "Security.recoveryCode.passwordChangeTimeout",
    ],
  },
];

/** The policy for a path, matched case-insensitively after the same normalization as the file guards. */
export function findConfigPolicy(path: string): ConfigPolicy | undefined {
  const joined = normalizedSegments(path).join("/");
  return CONFIG_POLICIES.find((p) => p.path.toLowerCase() === joined);
}

export function requireConfigPolicy(path: string): ConfigPolicy {
  const policy = findConfigPolicy(path);
  if (!policy) {
    throw new Error(`Refused: ${path} is not a config these tools can reach. Supported: ${CONFIG_POLICIES.map((p) => p.path).join(", ")}.`);
  }
  return policy;
}

/** Where config_set saves the raw original before a change: mcp-config-snapshots/plugins__AuthMe__config.yml.<UTC>.yml */
export function snapshotPath(policy: ConfigPolicy, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return `${SNAPSHOT_DIR}/${policy.path.replace(/\//g, "__")}.${stamp}.yml`;
}

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

// Bukkit plugins read YAML with SnakeYAML, which follows YAML 1.1 (yes, no, on, and off are booleans,
// and <<: merges), so configs are parsed the same way here.
const YAML_OPTIONS = { version: "1.1", uniqueKeys: true, prettyErrors: false } as const;

/** Splits a dotted key such as "settings.sessions.enabled" into checked segments. */
export function parseKey(key: string): string[] {
  const segments = key.split(".");
  if (segments.length > 16 || !segments.every((s) => SEGMENT.test(s))) {
    throw new Error(`Invalid key "${key}": use dot-separated names of A-Z, a-z, 0-9, _ and -, such as "settings.sessions.enabled".`);
  }
  return segments;
}

const lower = (segments: string[]) => segments.join(".").toLowerCase();
/** True when segments is the key path, or under it (case-insensitive, for secrets). */
const underFold = (segments: string[], path: string) => {
  const p = path.toLowerCase();
  const s = lower(segments);
  return s === p || s.startsWith(`${p}.`);
};
/** Exact-case version for the writable allowlist: YAML keys are case-sensitive. */
const under = (segments: string[], path: string) => {
  const s = segments.join(".");
  return s === path || s.startsWith(`${path}.`);
};

/**
 * True when the path is (or is under) an explicit secret path, or any segment's name looks secret,
 * unless the path is exactly one of the policy's nameRuleExemptions and value, its current node in
 * the file, is a boolean or whole-number scalar.
 */
export function isSecretConfigPath(policy: ConfigPolicy, segments: string[], value?: unknown): boolean {
  if (policy.secrets.some((s) => underFold(segments, s))) return true;
  if (!segments.some(isConfigSecretKey)) return false;
  return !(policy.nameRuleExemptions.includes(segments.join(".")) && isBooleanOrInteger(value));
}

function isBooleanOrInteger(node: unknown): boolean {
  if (!isScalar(node) || node.anchor || node.tag) return false;
  if (typeof node.value === "boolean") return true;
  return typeof node.value === "number" && Number.isSafeInteger(node.value) && INTEGER_SOURCE.test(String(node.source ?? ""));
}

/**
 * Parses a config and refuses anything these tools don't handle safely: parse errors or warnings,
 * duplicate keys, several documents, anchors, aliases, explicit tags, non-map roots, and keys that
 * are not plain strings. Error messages give only codes and positions, never file content.
 */
export function parseConfig(raw: string, path: string): Document.Parsed {
  const doc = parseDocument(raw, YAML_OPTIONS);
  const problems = [...doc.errors, ...doc.warnings];
  if (problems.length) {
    const where = problems.slice(0, 5).map((e) => `${e.code} at offset ${e.pos[0]}`);
    throw new Error(`Refused: ${path} does not parse cleanly as one YAML document (${where.join("; ")}).`);
  }
  if (!isMap(doc.contents)) throw new Error(`Refused: ${path} is not a YAML mapping at the top level.`);
  const check = (node: unknown, at: string): void => {
    if (isAlias(node)) throw new Error(`Refused: ${path} uses a YAML alias (at ${at || "the root"}), which these tools don't handle.`);
    if (!isNode(node)) return;
    if (node.anchor) throw new Error(`Refused: ${path} uses a YAML anchor (at ${at || "the root"}), which these tools don't handle.`);
    if (node.tag) throw new Error(`Refused: ${path} uses an explicit YAML tag (at ${at || "the root"}), which these tools don't handle.`);
    if (isMap(node)) {
      for (const pair of node.items) {
        const k = pair.key;
        if (!isScalar(k) || typeof k.value !== "string" || k.anchor || k.tag || k.value === "<<") {
          throw new Error(`Refused: ${path} has a key that is not a plain string (under ${at || "the root"}).`);
        }
        check(pair.value, at ? `${at}.${k.value}` : k.value);
      }
    } else if (isSeq(node)) {
      node.items.forEach((item, i) => check(item, `${at}[${i}]`));
    }
  };
  check(doc.contents, "");
  return doc;
}

/** The pair holding a key path, walking maps only (list items are never addressed), or undefined. */
function findPair(doc: Document.Parsed, segments: string[]) {
  let map: unknown = doc.contents;
  let pair: { key: Scalar<string>; value: unknown } | undefined;
  for (const segment of segments) {
    if (!isMap(map)) return undefined;
    pair = (map as YAMLMap<Scalar<string>, unknown>).items.find((p) => p.key.value === segment);
    if (!pair) return undefined;
    map = pair.value;
  }
  return pair;
}

/** Replaces every secret value (by name rule or explicit path) with [redacted], in place. */
function maskSecrets(policy: ConfigPolicy, node: unknown, at: string[]): void {
  if (isMap(node)) {
    for (const pair of (node as YAMLMap<Scalar<string>, unknown>).items) {
      const path = [...at, pair.key.value];
      if (isSecretConfigPath(policy, path, pair.value)) pair.value = new Scalar(REDACTED);
      else maskSecrets(policy, pair.value, path);
    }
  } else if (isSeq(node)) {
    for (const item of node.items) maskSecrets(policy, item, at);
  }
}

/**
 * The config as YAML (the whole file or the subtree at key), with every secret value masked.
 * Comments are left out: one could hold an old or commented-out secret that no key rule sees.
 */
export function maskedConfig(policy: ConfigPolicy, raw: string, key?: string): string {
  const doc = parseConfig(raw, policy.path);
  const segments = key === undefined ? [] : parseKey(key);
  if (segments.length && !findPair(doc, segments)) throw new Error(`No key ${key} in ${policy.path}.`);
  const masked = doc.clone() as Document.Parsed;
  maskSecrets(policy, masked.contents, []);
  masked.commentBefore = null;
  masked.comment = null;
  visit(masked, {
    Node(_, node) {
      node.commentBefore = null;
      node.comment = null;
    },
  });
  if (!segments.length) return masked.toString({ lineWidth: 0 });
  const value = findPair(masked, segments)!.value;
  return stringify(value, { lineWidth: 0 });
}

export type ConfigScalar = string | number | boolean;
export type ConfigValue = ConfigScalar | ConfigScalar[];

const MAX_STRING = 500;
const MAX_ITEMS = 200;
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const INTEGER_SOURCE = /^[-+]?(?:[0-9][0-9_]*|0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7]+)$/;

type Kind = "boolean" | "integer" | "number" | "string";

function kindOfNode(node: Scalar, raw: string): Kind | undefined {
  const v = node.value;
  if (typeof v === "boolean" || typeof v === "string") return typeof v as Kind;
  if (typeof v === "number") return INTEGER_SOURCE.test(raw.slice(node.range![0], node.range![1])) ? "integer" : "number";
  return undefined;
}

function checkScalar(value: unknown, kind: Kind, key: string): void {
  const fail = (why: string) => new Error(`Refused: ${key} ${why}`);
  if (kind === "string") {
    if (typeof value !== "string") throw fail(`is a string, not ${JSON.stringify(typeof value)}.`);
    if (BAD_CHARS.test(value)) throw fail("takes one line of text without control characters.");
    if (value.length > MAX_STRING) throw fail(`takes at most ${MAX_STRING} characters.`);
  } else if (kind === "boolean") {
    if (typeof value !== "boolean") throw fail("is a boolean: use true or false.");
  } else {
    if (typeof value !== "number" || !Number.isFinite(value)) throw fail(`is a ${kind === "integer" ? "whole number" : "number"}.`);
    if (kind === "integer" && !Number.isSafeInteger(value)) throw fail("is a whole number.");
  }
}

const kindOfValue = (v: unknown): Kind | undefined =>
  typeof v === "boolean" || typeof v === "string" ? (typeof v as Kind) : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : undefined;

/**
 * A scalar as YAML text. Strings stay plain only when that is unambiguous; otherwise single-quoted.
 * A whole number for a decimal setting gets ".0", so the setting stays decimal and its old value
 * can be set back.
 */
function scalarText(value: ConfigScalar, style?: string, kind?: Kind): string {
  if (typeof value === "number" && kind === "number" && /^-?\d+$/.test(String(value))) return `${value}.0`;
  if (typeof value !== "string") return String(value);
  if (style === "QUOTE_DOUBLE") return JSON.stringify(value);
  const plainSafe =
    /^[A-Za-z_/][A-Za-z0-9 _./-]*$/.test(value) &&
    !value.endsWith(" ") &&
    !/^(?:y|n|yes|no|on|off|true|false|null)$/i.test(value) &&
    parseDocument(value, YAML_OPTIONS).toJS() === value;
  if (style !== "QUOTE_SINGLE" && plainSafe) return value;
  return `'${value.replace(/'/g, "''")}'`;
}

/** Every leaf of a plain JS value, keyed by its JSON path, for comparing two parses. */
function leaves(value: unknown, at: Array<string | number> = [], out = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(value)) {
    if (!value.length) out.set(JSON.stringify(at), "[]");
    value.forEach((v, i) => leaves(v, [...at, i], out));
  } else if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (!entries.length) out.set(JSON.stringify(at), "{}");
    for (const [k, v] of entries) leaves(v, [...at, k], out);
  } else {
    out.set(JSON.stringify(at), JSON.stringify([typeof value, value]));
  }
  return out;
}

export interface PlannedChange {
  key: string;
  oldValue: ConfigValue;
  newValue: ConfigValue;
  newText: string;
}

/**
 * Checks a config_set request against the policy and the file, and returns the new file text.
 * Refuses unless the key is under a writable prefix, not secret, already exists, holds a scalar or a
 * list of scalars, and value has the same type; then verifies the new text by re-parsing it.
 */
export function planConfigChange(policy: ConfigPolicy, raw: string, key: string, value: unknown): PlannedChange {
  const segments = parseKey(key);
  const doc = parseConfig(raw, policy.path);
  const pair = findPair(doc, segments);
  if (isSecretConfigPath(policy, segments, pair?.value)) {
    throw new Error(`Refused: ${key} may hold a secret, so config_set never changes it; ask the owner to change it in the panel.`);
  }
  if (!policy.writable.some((p) => under(segments, p)) || policy.notWritable.some((p) => underFold(segments, p))) {
    throw new Error(
      `Refused: ${key} is not writable in ${policy.path}. Writable: ${policy.writable.join(", ")} (except ${policy.notWritable.join(", ")}).`,
    );
  }
  if (!pair) throw new Error(`Refused: ${key} does not exist in ${policy.path}; config_set only changes existing keys.`);
  const node = pair.value as Node;
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  let start: number;
  let end: number;
  let text: string;
  let oldValue: ConfigValue;

  if (isScalar(node)) {
    const kind = kindOfNode(node, raw);
    if (!kind) throw new Error(`Refused: ${key} is empty or null, so its type is unknown.`);
    if (node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED") throw new Error(`Refused: ${key} is a multi-line block value.`);
    checkScalar(value, kind, key);
    oldValue = node.value as ConfigScalar;
    [start, end] = node.range!;
    text = scalarText(value as ConfigScalar, node.type, kind);
  } else if (isSeq(node)) {
    const items = (node as YAMLSeq).items;
    if (!items.every((i) => isScalar(i))) throw new Error(`Refused: ${key} is a list that holds more than plain values.`);
    const kinds = new Set((items as Scalar[]).map((i) => kindOfNode(i, raw)));
    if (kinds.has(undefined) || kinds.size > 1) throw new Error(`Refused: ${key} is a list of mixed or empty values.`);
    if (!Array.isArray(value)) throw new Error(`Refused: ${key} is a list; pass a JSON array, which replaces the whole list.`);
    if (value.length > MAX_ITEMS) throw new Error(`Refused: ${key} takes at most ${MAX_ITEMS} items.`);
    // An empty list keeps no element type, so any one scalar type is accepted; whole numbers mixed
    // with decimals count as decimals.
    const incoming = new Set(value.map(kindOfValue));
    if (incoming.has("integer") && incoming.has("number")) incoming.delete("integer");
    const kind = ([...kinds][0] as Kind | undefined) ?? (incoming.size === 1 ? [...incoming][0] : kindOfValue(value[0]));
    if (value.length && !kind) throw new Error(`Refused: ${key} takes a list of strings, numbers, or booleans.`);
    for (const v of value) checkScalar(v, kind!, `each item of ${key}`);
    oldValue = (items as Scalar[]).map((i) => i.value as ConfigScalar);
    const styles = (items as Scalar[]).map((i) => i.type);
    const style = styles.length && styles.every((s) => s === styles[0]) ? styles[0] : undefined;
    // The rewrite replaces everything between the items, so only whitespace (and the dashes or
    // commas that separate items) may be there; a comment would be lost.
    const gaps: string[] = [];
    for (let i = 1; i < items.length; i++) gaps.push(raw.slice((items[i - 1] as Scalar).range![1], (items[i] as Scalar).range![0]));
    if (node.flow && items.length) {
      gaps.push(raw.slice(node.range![0] + 1, (items[0] as Scalar).range![0]), raw.slice((items.at(-1) as Scalar).range![1], node.range![1] - 1));
    }
    if (gaps.some((g) => !(node.flow ? /^[\s,]*$/ : /^ *\r?\n *- +$/).test(g))) {
      throw new Error(`Refused: ${key} has a comment or a layout inside the list that rewriting it would lose.`);
    }
    if (node.flow) {
      [start, end] = node.range!;
      text = `[${(value as ConfigScalar[]).map((v) => scalarText(v, style, kind)).join(", ")}]`;
    } else {
      // A block list: one "- item" line per item at the old items' column, from the first dash to the
      // end of the last item's value. Anything else (items sharing a line, nested dashes) is refused.
      const first = items[0] as Scalar;
      const lineStart = raw.lastIndexOf("\n", first.range![0] - 1) + 1;
      const lead = /^( *)- +$/.exec(raw.slice(lineStart, first.range![0]));
      const lines = (items as Scalar[]).every((item) => {
        const ls = raw.lastIndexOf("\n", item.range![0] - 1) + 1;
        return lead && raw.slice(ls, item.range![0]).replace(/ +$/, " ") === `${lead[1]}- `;
      });
      if (!lead || !lines) throw new Error(`Refused: ${key} is a list in a layout config_set doesn't rewrite.`);
      const indent = lead[1];
      start = lineStart;
      end = (items.at(-1) as Scalar).range![1];
      text = value.length
        ? (value as ConfigScalar[]).map((v) => `${indent}- ${scalarText(v, style, kind)}`).join(eol)
        : `${indent}  []`;
    }
  } else {
    throw new Error(`Refused: ${key} is a section, not a single value or list; set the keys inside it one by one.`);
  }

  const newText = raw.slice(0, start) + text + raw.slice(end);
  verifyChange(policy, raw, newText, segments, value as ConfigValue);
  return { key, oldValue, newValue: value as ConfigValue, newText };
}

/**
 * Re-parses newText and refuses unless it is a clean document whose value at the key equals
 * newValue (type included) and whose every other leaf, secrets included, equals the original's.
 */
export function verifyChange(policy: ConfigPolicy, raw: string, newText: string, segments: string[], newValue: ConfigValue): void {
  const before = leaves(parseConfig(raw, policy.path).toJS());
  let after: Map<string, string>;
  let target: unknown;
  try {
    const doc = parseConfig(newText, policy.path);
    after = leaves(doc.toJS());
    target = (findPair(doc, segments)?.value as Node | undefined)?.toJSON();
  } catch {
    throw new Error(`Refused: the changed ${policy.path} would not parse cleanly, so nothing was written.`);
  }
  if (JSON.stringify([...leaves(target)]) !== JSON.stringify([...leaves(newValue)])) {
    throw new Error(`Refused: the changed ${policy.path} would not hold the new value exactly, so nothing was written.`);
  }
  const prefix = JSON.stringify(segments).slice(0, -1);
  const isTarget = (k: string) => k.startsWith(prefix) && (k.length === prefix.length + 1 || k[prefix.length] === ",");
  const rest = (m: Map<string, string>) => JSON.stringify([...m].filter(([k]) => !isTarget(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  if (rest(before) !== rest(after)) {
    throw new Error(`Refused: the change to ${policy.path} would also change other values, so nothing was written.`);
  }
}
