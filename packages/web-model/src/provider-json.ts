/** Parse one complete JSON value, plain or inside a single closed Markdown fence. */
export function parseProviderJson(content: string | null | undefined): unknown {
  const text = content?.trim() ?? '';
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(text);
  return JSON.parse(fenced?.[1] ?? text);
}
