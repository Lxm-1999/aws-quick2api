/**
 * Returns the top-level `required` keys declared by a tool input schema that are absent from `args`.
 * Used to reject tool calls whose arguments were truncated upstream and auto-closed into a
 * syntactically valid but incomplete object (e.g. `{"file_path":"x"` -> `{"file_path":"x"}`).
 */
export function findMissingRequiredArgs(
  schema: Record<string, unknown> | undefined,
  args: Record<string, unknown> | undefined,
): string[] {
  const required = schema && Array.isArray(schema.required) ? (schema.required as unknown[]) : [];
  if (required.length === 0) return [];
  const obj = args && typeof args === "object" ? args : {};
  return required.filter(
    (k): k is string => typeof k === "string" && !Object.prototype.hasOwnProperty.call(obj, k),
  );
}
