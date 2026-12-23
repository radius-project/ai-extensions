// Evaluates the GitHub Actions expressions a workflow test reads from YAML, so
// the test can check what an expression does for each trigger instead of
// matching its text. It covers the subset the repository's workflows use:
// `||`, `&&`, `!`, `==`, `!=`, parentheses, string, number, boolean, and null
// literals, and context references such as `inputs.aws-s3-case` or
// `needs.cloud-e2e.outputs.aws`. Anything else throws, so a workflow that
// starts using more of the language fails its test rather than evaluating
// wrongly.
// https://docs.github.com/en/actions/reference/workflows-and-actions/expressions

export type ExpressionValue = string | number | boolean | null;

/** The contexts an expression reads, such as `{ inputs: {...}, github: {...} }`. */
export type ExpressionContext = Readonly<Record<string, unknown>>;

type Token =
  | { readonly kind: "operator"; readonly text: string }
  | { readonly kind: "literal"; readonly value: ExpressionValue }
  | { readonly kind: "reference"; readonly path: readonly string[] };

const OPERATORS = ["||", "&&", "==", "!=", "!", "(", ")"] as const;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const rest = source.slice(index);
    const space = /^\s+/.exec(rest);
    if (space) {
      index += space[0].length;
      continue;
    }
    const operator = OPERATORS.find((item) => rest.startsWith(item));
    if (operator) {
      tokens.push({ kind: "operator", text: operator });
      index += operator.length;
      continue;
    }
    // A string literal is single-quoted; '' escapes a quote.
    const quoted = /^'((?:[^']|'')*)'/.exec(rest);
    if (quoted) {
      tokens.push({
        kind: "literal",
        value: (quoted[1] ?? "").replaceAll("''", "'")
      });
      index += quoted[0].length;
      continue;
    }
    const number = /^-?\d+(\.\d+)?(?![\w-])/.exec(rest);
    if (number) {
      tokens.push({ kind: "literal", value: Number(number[0]) });
      index += number[0].length;
      continue;
    }
    const word = /^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*/.exec(rest);
    if (word) {
      const text = word[0];
      if (text === "true" || text === "false")
        tokens.push({ kind: "literal", value: text === "true" });
      else if (text === "null") tokens.push({ kind: "literal", value: null });
      else tokens.push({ kind: "reference", path: text.split(".") });
      index += text.length;
      continue;
    }
    throw new Error(`Unsupported expression syntax at "${rest}" in: ${source}`);
  }
  return tokens;
}

function truthy(value: ExpressionValue): boolean {
  return value !== false && value !== 0 && value !== "" && value !== null;
}

function toNumber(value: ExpressionValue): number {
  if (value === null) return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value;
  return value.trim() === "" ? 0 : Number(value);
}

// Strings compare without case; other types compare as numbers.
function looselyEqual(left: ExpressionValue, right: ExpressionValue): boolean {
  if (typeof left === "string" && typeof right === "string")
    return left.toLowerCase() === right.toLowerCase();
  if (typeof left === typeof right) return left === right;
  return toNumber(left) === toNumber(right);
}

function lookup(
  context: ExpressionContext,
  path: readonly string[]
): ExpressionValue {
  let current: unknown = context;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return null;
    current = (current as Record<string, unknown>)[key];
  }
  if (current === undefined || current === null) return null;
  if (
    typeof current === "string" ||
    typeof current === "number" ||
    typeof current === "boolean"
  )
    return current;
  throw new Error(`${path.join(".")} is not a single value.`);
}

/** Evaluates one expression, the text inside `${{ }}`. */
export function evaluateExpression(
  source: string,
  context: ExpressionContext
): ExpressionValue {
  const tokens = tokenize(source);
  let position = 0;
  const peek = (text: string) => {
    const token = tokens[position];
    return token?.kind === "operator" && token.text === text;
  };
  const expect = (text: string) => {
    if (!peek(text)) throw new Error(`Expected "${text}" in: ${source}`);
    position += 1;
  };

  const primary = (): ExpressionValue => {
    const token = tokens[position];
    if (!token) throw new Error(`Unexpected end of: ${source}`);
    if (token.kind === "operator") {
      if (token.text === "(") {
        position += 1;
        const value = or();
        expect(")");
        return value;
      }
      if (token.text === "!") {
        position += 1;
        return !truthy(primary());
      }
      throw new Error(`Unexpected "${token.text}" in: ${source}`);
    }
    position += 1;
    return token.kind === "literal" ? token.value : lookup(context, token.path);
  };
  const comparison = (): ExpressionValue => {
    const left = primary();
    if (peek("==") || peek("!=")) {
      const equal = peek("==");
      position += 1;
      const same = looselyEqual(left, primary());
      return equal ? same : !same;
    }
    return left;
  };
  const and = (): ExpressionValue => {
    let value = comparison();
    while (peek("&&")) {
      position += 1;
      const right = comparison();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  const or = (): ExpressionValue => {
    let value = and();
    while (peek("||")) {
      position += 1;
      const right = and();
      value = truthy(value) ? value : right;
    }
    return value;
  };

  const value = or();
  if (position !== tokens.length)
    throw new Error(`Unexpected trailing tokens in: ${source}`);
  return value;
}

/**
 * Evaluates a workflow value: a whole `${{ }}` expression gives its value,
 * and text with expressions inside gives the text with each one replaced.
 */
export function evaluateWorkflowValue(
  template: string,
  context: ExpressionContext
): ExpressionValue {
  const whole = /^\$\{\{([\s\S]*)\}\}$/.exec(template.trim());
  if (whole && !whole[1]?.includes("}}"))
    return evaluateExpression(whole[1] ?? "", context);
  return template.replace(/\$\{\{([\s\S]*?)\}\}/g, (_match, inner: string) => {
    const value = evaluateExpression(inner, context);
    return value === null ? "" : String(value);
  });
}
