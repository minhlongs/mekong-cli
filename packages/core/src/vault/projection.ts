/**
 * Lightweight JSONPath / dot-path response projection to minimize agent token consumption.
 * Supports:
 *   - "$.data.qrCode" or "data.qrCode"
 *   - "$.items[0].id"
 *   - "$.items[*].name" (maps across arrays)
 *   - Comma-separated multi-field selection: "$.code,$.data.qrDataURL"
 */
function selectSinglePath(root: unknown, rawPath: string): unknown {
  const cleaned = rawPath.trim().replace(/^\$\.?/, "");
  if (!cleaned) return root;

  const tokens: Array<string | number | "*"> = [];
  const regex = /([^.[\]]+)|\[(\d+|\*)\]/g;
  let match: RegExpExecArray | null = regex.exec(cleaned);
  while (match !== null) {
    if (match[1] !== undefined) {
      tokens.push(match[1]);
    } else if (match[2] === "*") {
      tokens.push("*");
    } else if (match[2] !== undefined) {
      tokens.push(Number.parseInt(match[2], 10));
    }
    match = regex.exec(cleaned);
  }

  const walk = (current: unknown, idx: number): unknown => {
    if (idx >= tokens.length) return current;
    if (current === null || current === undefined) return undefined;
    const token = tokens[idx]!;
    if (token === "*") {
      if (!Array.isArray(current)) return undefined;
      return current.map((item) => walk(item, idx + 1));
    }
    if (typeof token === "number") {
      if (!Array.isArray(current)) return undefined;
      return walk(current[token], idx + 1);
    }
    if (typeof current !== "object" || Array.isArray(current)) return undefined;
    return walk((current as Record<string, unknown>)[token], idx + 1);
  };

  return walk(root, 0);
}

export function projectResponse(data: unknown, projectionPath?: string | null): unknown {
  if (!projectionPath || !projectionPath.trim()) return data;
  const parts = projectionPath
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 1) {
    return selectSinglePath(data, parts[0]!);
  }
  const out: Record<string, unknown> = {};
  for (const part of parts) {
    const key = part.replace(/^\$\.?/, "");
    out[key] = selectSinglePath(data, part);
  }
  return out;
}
