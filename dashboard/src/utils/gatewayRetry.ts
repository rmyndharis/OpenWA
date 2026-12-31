// For read-only React queries only. Preserve the original one retry on other transient errors.
export function retryDashboardQuery(failures: number, error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  if (status === 401 || status === 403) return false;
  if (status === 502 || status === 503 || status === 504) return failures < 3;
  return failures < 1;
}
