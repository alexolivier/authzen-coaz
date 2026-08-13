function format(prefix: string, message: string, data?: unknown): string {
  if (data === undefined) return `[${prefix}] ${message}`;
  const payload = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return `[${prefix}] ${message} ${payload}`;
}

export function log(prefix: string, message: string, data?: unknown): void {
  console.log(format(prefix, message, data));
}

export function warn(prefix: string, message: string, data?: unknown): void {
  console.warn(format(`${prefix} WARN`, message, data));
}
