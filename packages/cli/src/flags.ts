export interface FlagSchema {
  readonly boolean?: readonly string[];
  readonly string?: readonly string[];
}

export interface ParsedFlags {
  readonly flags: Readonly<Record<string, string | boolean>>;
  readonly positionals: readonly string[];
}

export class CliFlagError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliFlagError";
  }
}

export function parseFlags(args: readonly string[], schema: FlagSchema): ParsedFlags {
  const boolSet = new Set(schema.boolean ?? []);
  const strSet = new Set(schema.string ?? []);
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const name = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (boolSet.has(name)) {
        if (inlineVal !== undefined) {
          throw new CliFlagError(`Option ${name} does not take a value`);
        }
        flags[name] = true;
        continue;
      }

      if (strSet.has(name)) {
        if (inlineVal !== undefined) {
          flags[name] = inlineVal;
          continue;
        }
        const next = args[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new CliFlagError(`Missing value for option: ${name}`);
        }
        flags[name] = next;
        i++;
        continue;
      }

      throw new CliFlagError(`Unknown option: ${name}`);
    }

    if (token.startsWith("-") && token.length > 1) {
      if (boolSet.has(token)) {
        flags[token] = true;
        continue;
      }
      throw new CliFlagError(`Unknown option: ${token}`);
    }

    positionals.push(token);
  }

  return { flags, positionals };
}

export function getStringFlag(parsed: ParsedFlags, name: string): string | undefined {
  const value = parsed.flags[name];
  return typeof value === "string" ? value : undefined;
}

export function getBooleanFlag(parsed: ParsedFlags, name: string): boolean {
  return parsed.flags[name] === true;
}
