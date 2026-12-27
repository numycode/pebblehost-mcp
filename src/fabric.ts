// What Fabric Loader reads from mod jars, and how it decides whether a set of mods fits together.
// Follows fabric-loader's SemanticVersionImpl, VersionPredicateParser, and VersionComparisonOperator.
import { readZipEntry, zipEntries } from "./plugin-updater.js";

const MAX_NESTED_BYTES = 64 * 1024 * 1024;

export interface FabricMod {
  id: string;
  version: string;
  name: string;
  environment: string;
  provides: string[];
  depends: Ranges;
  breaks: Ranges;
  conflicts: Ranges;
  nested: FabricMod[];
}

/** Mod id -> version predicates, any of which may match. */
type Ranges = Record<string, string[]>;

/** fabric.mod.json of a jar and of the jars it bundles. */
export function readMod(bytes: Uint8Array, depth = 0): FabricMod {
  if (depth > 5) throw new Error("its bundled jars are nested too deeply");
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = zipEntries(buf);
  const read = (name: string, max: number) => {
    const entry = entries.get(name);
    if (!entry) throw new Error(`it has no ${name}`);
    return readZipEntry(buf, entry, name, max);
  };
  // Loader's parser accepts raw line breaks inside strings; JSON.parse does not.
  const text = read("fabric.mod.json", 1024 * 1024).toString("utf8").replace(/^\uFEFF/, "").replace(/[\u0000-\u001f]/g, " ");
  const json = JSON.parse(text) as Record<string, unknown>;
  const { id, version } = json;
  if (typeof id !== "string" || !/^[a-z][a-z0-9_-]{1,63}$/.test(id)) throw new Error("its fabric.mod.json has no valid id");
  if (typeof version !== "string" || !version) throw new Error("its fabric.mod.json has no version");
  const ranges = (v: unknown): Ranges =>
    Object.fromEntries(Object.entries((v ?? {}) as Record<string, unknown>).map(([k, r]) => [k, [r].flat().map(String)]));
  const jars = (json.jars ?? []) as Array<{ file?: unknown }>;
  return {
    id,
    version,
    name: typeof json.name === "string" ? json.name : id,
    environment: typeof json.environment === "string" ? json.environment : "*",
    provides: Array.isArray(json.provides) ? json.provides.map(String) : [],
    depends: ranges(json.depends),
    breaks: ranges(json.breaks),
    conflicts: ranges(json.conflicts),
    // A bundled jar without a fabric.mod.json is a plain library, not a mod.
    nested: jars.flatMap((j) => {
      const bytes = read(String(j.file), MAX_NESTED_BYTES);
      return zipEntries(bytes).has("fabric.mod.json") ? [readMod(bytes, depth + 1)] : [];
    }),
  };
}

interface SemVer {
  parts: number[];
  pre?: string;
}

function semver(version: string): SemVer | undefined {
  const [, core, pre] = /^([^-+]*)(?:-([^+]*))?(?:\+.*)?$/.exec(version) ?? [];
  if (!core || !/^\d+(\.\d+)*$/.test(core) || (pre !== undefined && !/^([0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(pre))) return undefined;
  return { parts: core.split(".").map(Number), ...(pre !== undefined ? { pre } : {}) };
}

export const isSemver = (version: string) => semver(version) !== undefined;

/** Versions that aren't semantic compare as strings, like Loader. */
export function compareModVersions(a: string, b: string): number {
  const x = semver(a);
  const y = semver(b);
  if (!x || !y) return a === b ? 0 : a < b ? -1 : 1;
  for (let i = 0; i < Math.max(x.parts.length, y.parts.length); i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (x.pre === undefined || y.pre === undefined) return Number(x.pre === undefined) - Number(y.pre === undefined);
  const p = x.pre.split(".").filter(Boolean);
  const q = y.pre.split(".").filter(Boolean);
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    const [n, m] = [/^(0|[1-9]\d*)$/.test(p[i]), /^(0|[1-9]\d*)$/.test(q[i])];
    if (n !== m) return n ? -1 : 1;
    if (n && p[i].length !== q[i].length) return Math.sign(p[i].length - q[i].length);
    if (p[i] !== q[i]) return p[i] < q[i] ? -1 : 1;
  }
  return Math.sign(p.length - q.length);
}

/** The first number differs. */
export function isMajorChange(from: string, to: string): boolean {
  const a = /\d+/.exec(from)?.[0];
  const b = /\d+/.exec(to)?.[0];
  return Number(a) !== Number(b);
}

/** One predicate string: space-separated terms that must all match. */
export function matches(version: string, predicate: string): boolean {
  return predicate.split(" ").every((term) => {
    if (!term || term === "*") return true;
    const [, op = "=", ref] = /^(>=|<=|>|<|=|~|\^)?(.*)$/.exec(term)!;
    const v = semver(version);
    // 1.x and 1.2.x: the leading numbers must be equal.
    const wildcard = /^(\d+(?:\.\d+)*?)(?:\.[xX*])+$/.exec(ref);
    if (wildcard) return !!v && wildcard[1].split(".").every((n, i) => (v.parts[i] ?? 0) === Number(n));
    const r = semver(ref);
    if (!v || !r) return op !== ">" && op !== "<" && version === ref;
    const c = compareModVersions(version, ref);
    const same = (i: number) => (v.parts[i] ?? 0) === (r.parts[i] ?? 0);
    if (op === ">=") return c >= 0;
    if (op === "<=") return c <= 0;
    if (op === ">") return c > 0;
    if (op === "<") return c < 0;
    if (op === "~") return c >= 0 && same(0) && same(1);
    if (op === "^") return c >= 0 && same(0);
    return c === 0;
  });
}

const anyMatches = (version: string, predicates: string[]) => predicates.some((p) => matches(version, p));

/** Built-in ids such as minecraft and java; an undefined version matches anything. */
export type Builtins = Map<string, string | undefined>;

export interface Resolution {
  /** Reasons Loader would refuse to start. */
  errors: string[];
  /** `conflicts` entries, which Loader only warns about. */
  conflicts: string[];
}

/**
 * Checks the jars directly in mods/ (roots) and what they bundle. Loader uses the jar in mods/ when
 * there is one for an id, and otherwise picks among the bundled versions.
 */
export function resolveMods(roots: FabricMod[], builtins: Builtins): Resolution {
  const errors: string[] = [];
  const conflicts: string[] = [];
  const active = roots.filter((m) => m.environment !== "client");
  const found = new Map<string, FabricMod[]>();
  for (const mod of active) {
    for (const id of [mod.id, ...mod.provides]) {
      if (found.has(id)) errors.push(`${id} is in mods/ twice (${found.get(id)![0].version} and ${mod.version})`);
      else found.set(id, [mod]);
    }
  }
  const rootIds = new Set(found.keys());
  const bundled = (mod: FabricMod) => {
    for (const child of mod.nested) {
      if (child.environment === "client") continue;
      for (const id of [child.id, ...child.provides]) {
        if (!rootIds.has(id)) found.set(id, [...(found.get(id) ?? []), child]);
      }
      bundled(child);
    }
  };
  active.forEach(bundled);

  const best = [...found]
    .filter(([id]) => !rootIds.has(id))
    .map(([, mods]) => mods.reduce((a, b) => (compareModVersions(b.version, a.version) > 0 ? b : a)));
  const versionsOf = (id: string): Array<string | undefined> =>
    builtins.has(id) ? [builtins.get(id)] : (found.get(id) ?? []).map((m) => m.version);

  for (const mod of new Set([...active, ...best])) {
    const who = `${mod.id} ${mod.version}`;
    for (const [id, predicates] of Object.entries(mod.depends)) {
      const have = versionsOf(id);
      if (!have.some((v) => v === undefined || anyMatches(v, predicates))) {
        errors.push(`${who} depends on ${id} ${predicates.join(" or ")}, ${have.length ? `but ${id} is ${have.join(", ")}` : "which is not installed"}`);
      }
    }
    for (const [list, out, verb] of [[mod.breaks, errors, "breaks"], [mod.conflicts, conflicts, "conflicts with"]] as const) {
      for (const [id, predicates] of Object.entries(list)) {
        const have = versionsOf(id);
        if (have.length && have.every((v) => v !== undefined && anyMatches(v, predicates))) {
          out.push(`${who} ${verb} ${id} ${predicates.join(" or ")}, and ${id} ${have.join(", ")} is installed`);
        }
      }
    }
  }
  // Loader loads one copy per id, so one bundled version has to suit every mod at once.
  for (const [id, copies] of found) {
    if (rootIds.has(id) || builtins.has(id)) continue;
    const suits = (version: string) =>
      [...active, ...best].every((m) => (!m.depends[id] || anyMatches(version, m.depends[id])) && !(m.breaks[id] && anyMatches(version, m.breaks[id])));
    if (!copies.some((c) => suits(c.version)) && !errors.some((e) => e.includes(` ${id} `))) {
      errors.push(`no single bundled copy of ${id} (${copies.map((c) => c.version).join(", ")}) suits every mod`);
    }
  }
  return { errors, conflicts };
}
