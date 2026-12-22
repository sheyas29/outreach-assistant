export function renderTemplate(template: string, variables: Record<string, unknown>): string {
  return template.replace(/\{\{([^{}]+)\}\}/g, (_, raw: string) => {
    const key = raw.trim();
    const value = Object.hasOwn(variables, key) ? variables[key] : undefined;
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : "";
  });
}
