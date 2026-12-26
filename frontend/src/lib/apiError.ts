/** The message of a failed API call, as the server gave it. */
export function apiErrorMsg(err: unknown): string {
  if (!err) return ''
  const axiosErr = err as { response?: { data?: { detail?: string } }; message?: string }
  return axiosErr.response?.data?.detail || axiosErr.message || 'Unknown error'
}
