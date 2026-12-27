// A static malware check for mod jars: reads class files as data and never runs them. It refuses
// traces of known Minecraft malware and lists risky abilities, which only a comparison with the
// installed build makes meaningful: many honest mods load native code, few start doing so in an update.
// A clean result means that nothing known was found, not that the jar is safe.
import { readZipEntry, zipEntries } from "./plugin-updater.js";

const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

export interface JarScan {
  /** Traces of malware; such a jar is never installed. */
  malware: Set<string>;
  /** Risky abilities, as ability -> places in the jar. */
  risks: Map<string, Set<string>>;
}

/** Published traces of fractureiser and SkyRage: github.com/fractureiser-investigation/fractureiser, docs/tech.md. */
const KNOWN = /dev[/.]neko[/.]neko(?:client|injector)|85\.217\.144\.130|107\.189\.3\.101|95\.214\.27\.172|files-8ie\.pages\.dev|\bskyrage\.de\b|vmd-gnu/;
/** What has no honest reason to be spelled out byte by byte, as fractureiser does to hide it. */
const HIDDEN = /java[/.]net[/.]URLClassLoader|java[/.]lang[/.](?:Runtime|ProcessBuilder)|^https?$|https?:\/\/|\b\d{1,3}(?:\.\d{1,3}){3}\b|cmd\.exe|powershell|\/bin\/(?:ba)?sh/m;

const CALLS: Array<[RegExp, string]> = [
  [/^java\/lang\/(?:Runtime\.exec|ProcessBuilder\.start\w*)$/, "runs other programs"],
  [/^java\/net\/URLClassLoader\.|\.define(?:Class|HiddenClass|AnonymousClass)$/, "loads code from outside the normal mod classes"],
  [/^java\/lang\/(?:System|Runtime)\.load(?:Library)?$/, "loads native code"],
  [/^java\/util\/jar\/JarOutputStream\./, "writes jar files"],
  [/^com\/sun\/tools\/attach\//, "attaches to other Java programs"],
];
const TEXTS: Array<[RegExp, string]> = [
  [/^java\.(?:lang\.(?:Runtime|ProcessBuilder)|net\.URLClassLoader)$/, "names a risky Java class as text (a way to hide its use)"],
  [/https?:\/\/(?!127\.|0\.0\.0\.0|10\.|192\.168\.)\d{1,3}(?:\.\d{1,3}){3}/, "contacts a bare IP address"],
  [/discord(?:app)?\.com\/api\/webhooks\/\d|api\.telegram\.org\/bot|pastebin\.com\/raw/i, "sends to or loads from a chat or paste service"],
  [/\/etc\/systemd\/system|CurrentVersion\\+Run|schtasks|\bcrontab\b/i, "names a place that starts programs with the computer"],
  [/launcher_accounts\.json|Local Storage[/\\]+leveldb|\\Login Data/, "names files that hold logins"],
];

/** Text built with new byte[] { ... }, which is in no string constant: dup, index, value, bastore. */
function byteArrayTexts(code: Buffer): string {
  const text = code.toString("latin1");
  const one = /\x59(?:[\x03-\x08]|\x10[\s\S]|\x11[\s\S]{2})([\x02-\x08]|\x10[\s\S])\x54/g;
  return [...text.matchAll(new RegExp(`(?:${one.source}){4,}`, "g"))]
    .map(([run]) => [...run.matchAll(one)].map(([, v]) => (v.length === 2 ? v[1] : String.fromCharCode((v.charCodeAt(0) - 3) & 0xff))).join(""))
    .join("\n");
}

/** Every text and every called "owner.method" in a class file's constant pool. */
function constantPool(b: Buffer): { texts: string[]; calls: string[] } {
  const utf8 = new Map<number, string>();
  const refs = new Map<number, [number, number]>();
  const methods: number[] = [];
  let p = 10;
  for (let i = 1, count = b.readUInt16BE(8); i < count; i++) {
    const tag = b[p];
    if (tag === 1) {
      const length = b.readUInt16BE(p + 1);
      if (p + 3 + length > b.length) throw new Error("cut off");
      utf8.set(i, b.toString("utf8", p + 3, p + 3 + length));
      p += 3 + length;
    } else if (tag === 5 || tag === 6) {
      i++;
      p += 9;
    } else if ([7, 8, 16, 19, 20].includes(tag)) {
      refs.set(i, [b.readUInt16BE(p + 1), 0]);
      p += 3;
    } else if ([3, 4, 9, 10, 11, 12, 17, 18].includes(tag)) {
      refs.set(i, [b.readUInt16BE(p + 1), b.readUInt16BE(p + 3)]);
      if (tag === 10 || tag === 11) methods.push(i);
      p += 5;
    } else if (tag === 15) p += 4;
    else throw new Error(`unknown constant ${tag}`);
  }
  const calls = methods.map((i) => {
    const [owner, nameAndType] = refs.get(i)!;
    return `${utf8.get(refs.get(owner)?.[0] ?? 0)}.${utf8.get(refs.get(nameAndType)?.[0] ?? 0)}`;
  });
  return { texts: [...utf8.values()], calls };
}

export function scanJar(bytes: Uint8Array): JarScan {
  const malware = new Set<string>();
  const risks = new Map<string, Set<string>>();
  const risk = (what: string, where: string) => void risks.set(what, (risks.get(what) ?? new Set()).add(where));
  let total = 0;

  const scanClass = (b: Buffer, where: string) => {
    const hidden = byteArrayTexts(b);
    if (HIDDEN.test(hidden)) malware.add(`${where} hides ${JSON.stringify(HIDDEN.exec(hidden)![0])} byte by byte, as the fractureiser malware does`);
    let pool: ReturnType<typeof constantPool>;
    try {
      pool = constantPool(b);
    } catch {
      return risk("has class files that can't be read", where);
    }
    const known = [...pool.texts, hidden].map((t) => KNOWN.exec(t)?.[0]).find(Boolean);
    if (known) malware.add(`${where} contains ${JSON.stringify(known)}, a trace of known malware`);
    for (const [pattern, what] of CALLS) if (pool.calls.some((c) => pattern.test(c))) risk(what, where);
    for (const [pattern, what] of TEXTS) if (pool.texts.some((t) => pattern.test(t))) risk(what, where);
  };

  const scanZip = (buf: Buffer, prefix: string, depth: number) => {
    const entries = zipEntries(buf);
    // Java and this scan could read different copies.
    if (entries.size !== buf.readUInt16LE(buf.lastIndexOf(Buffer.from("PK\x05\x06")) + 10)) risk("holds two files with the same name", prefix || "the jar");
    for (const [entryName, entry] of entries) {
      // Java also loads "A.class/" as a class.
      const name = entryName.replace(/\/+$/, "");
      // The author chose the name, and it ends up in a report.
      const where = prefix + name.replace(/[^\x20-\x7e]/g, "?").slice(-120);
      if (KNOWN.test(name)) malware.add(`${where} is named like known malware`);
      if (!entry.size && !entry.compressedSize) continue;
      if ((total += entry.size) > MAX_TOTAL_BYTES) return risk("is too large to check completely", prefix || "the jar");
      let b: Buffer;
      try {
        b = readZipEntry(buf, entry, name, MAX_ENTRY_BYTES);
      } catch {
        risk("has files that can't be read", where);
        continue;
      }
      const magic = b.toString("latin1", 0, 4);
      if (magic === "\xca\xfe\xba\xbe") {
        if (!name.endsWith(".class")) risk("hides code in files with another type", where);
        scanClass(b, where);
      } else if (name.endsWith(".class")) risk("has class files that can't be read", where);
      else if (magic === "PK\x03\x04" || /\.jar$/i.test(name)) {
        if (!/\.(?:jar|zip)$/i.test(name)) risk("hides code in files with another type", where);
        if (depth >= 5) risk("has archives nested too deeply to check", where);
        else {
          try {
            // Without the version, so an updated library isn't new everywhere.
            scanZip(b, `${prefix}${name.replace(/[-_+.]v?\d[^/]*(?=\.jar$)/, "")}!/`, depth + 1);
          } catch {
            risk("has files that can't be read", where);
          }
        }
      } else if (/^(?:MZ|\x7fELF|\xcf\xfa\xed\xfe|\xfe\xed\xfa)/.test(magic) || /\.(?:exe|dll|so|dylib|bat|cmd|ps1|vbs|sh)$/i.test(name)) risk("contains programs or native libraries", where);
    }
  };
  scanZip(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), "", 0);
  return { malware, risks };
}

/** What the new build can do in places where the installed one couldn't. */
export function newRisks(installed: JarScan, next: JarScan): string[] {
  return [...next.risks].flatMap(([what, places]) => {
    const old = installed.risks.get(what);
    const added = [...places].filter((p) => !old?.has(p));
    if (!added.length) return [];
    const more = added.length > 3 ? ` and ${added.length - 3} more` : "";
    return [`${old ? "in new places, " : "NEW: "}it ${what}: ${added.slice(0, 3).join(", ")}${more}`];
  });
}
