/**
 * Session secrets: values the user typed into a masked prompt, exported to
 * child processes through the environment and redacted from everything the
 * model can read.
 */

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Redaction replaces every occurrence of the value, so a short value such as
 * "test" would also hide ordinary words and hint at the secret.
 */
export const MIN_SECRET_LENGTH = 6;

/** Variables that steer the shell, the loader, or Pi itself; a secret must not replace them. */
const RESERVED_NAMES = new Set([
  "BASH_ENV",
  "ENV",
  "HOME",
  "IFS",
  "NODE_OPTIONS",
  "PATH",
  "PS4",
  "PWD",
  "SHELL",
  "SHELLOPTS",
  "TMPDIR",
  "USER",
]);
const RESERVED_PREFIXES = ["PI_", "REX_", "LD_", "DYLD_"];

export function secretNameProblem(name: string): string | undefined {
  if (!NAME_PATTERN.test(name)) {
    return `"${name}" is not a valid environment variable name (letters, digits, and underscores, not starting with a digit).`;
  }
  const upper = name.toUpperCase();
  if (
    RESERVED_NAMES.has(upper) ||
    RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix))
  ) {
    return `${name} is reserved for the shell, the loader, or Pi and cannot hold a secret.`;
  }
  return undefined;
}

export function redactionMarker(name: string): string {
  return `[secret:${name}]`;
}

/** The spellings of a value that commonly appear in output: raw, JSON-escaped, URL-encoded, and base64. */
function spellings(value: string): string[] {
  const forms = new Set([
    value,
    JSON.stringify(value).slice(1, -1),
    encodeURIComponent(value),
    Buffer.from(value, "utf8").toString("base64"),
    Buffer.from(value, "utf8").toString("base64").replace(/=+$/, ""),
  ]);
  return [...forms].filter((form) => form.length > 0);
}

interface Entry {
  value: string;
  /** The variable's value before the secret replaced it, restored on clear. */
  previous: string | undefined;
}

export class SecretStore {
  readonly #env: NodeJS.ProcessEnv;
  readonly #entries = new Map<string, Entry>();
  /** [spelling, marker] pairs, longest spelling first so overlapping values redact whole. */
  #patterns: Array<[string, string]> = [];

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.#env = env;
  }

  names(): string[] {
    return [...this.#entries.keys()].sort();
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  /** Whether the variable already exists in the environment without being a secret held here. */
  shadowsExisting(name: string): boolean {
    return !this.#entries.has(name) && this.#env[name] !== undefined;
  }

  set(name: string, value: string): void {
    const problem = secretNameProblem(name);
    if (problem) throw new Error(problem);
    if (value.length < MIN_SECRET_LENGTH) {
      throw new Error(`A secret needs at least ${MIN_SECRET_LENGTH} characters to be redacted reliably.`);
    }

    const existing = this.#entries.get(name);
    const previous = existing ? existing.previous : this.#env[name];
    this.#entries.set(name, { value, previous });
    this.#env[name] = value;
    this.#rebuildPatterns();
  }

  delete(name: string): boolean {
    const entry = this.#entries.get(name);
    if (!entry) return false;
    this.#entries.delete(name);
    if (entry.previous === undefined) delete this.#env[name];
    else this.#env[name] = entry.previous;
    this.#rebuildPatterns();
    return true;
  }

  clear(): void {
    for (const name of this.names()) this.delete(name);
  }

  redactText(text: string): string {
    let result = text;
    for (const [spelling, marker] of this.#patterns) {
      if (result.includes(spelling)) result = result.split(spelling).join(marker);
    }
    return result;
  }

  /**
   * Redacts every string inside a JSON-like value. Returns the input itself when
   * nothing matched, so callers can tell whether to report a change.
   */
  redactDeep<T>(value: T): T {
    if (this.#patterns.length === 0) return value;
    return this.#redactValue(value) as T;
  }

  #redactValue(value: unknown): unknown {
    if (typeof value === "string") return this.redactText(value);
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((item) => {
        const redacted = this.#redactValue(item);
        if (redacted !== item) changed = true;
        return redacted;
      });
      return changed ? next : value;
    }
    if (value !== null && typeof value === "object") {
      if (Object.getPrototypeOf(value) !== Object.prototype) return value;
      let changed = false;
      const next: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        const redacted = this.#redactValue(item);
        if (redacted !== item) changed = true;
        next[key] = redacted;
      }
      return changed ? next : value;
    }
    return value;
  }

  #rebuildPatterns(): void {
    const patterns = new Map<string, string>();
    for (const [name, { value }] of this.#entries) {
      for (const spelling of spellings(value)) {
        if (!patterns.has(spelling)) patterns.set(spelling, redactionMarker(name));
      }
    }
    this.#patterns = [...patterns].sort(([a], [b]) => b.length - a.length);
  }
}
