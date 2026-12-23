import { useQuery } from '@tanstack/react-query'
import { getLabels, type Label } from '@/lib/api'

const NONE: Label[] = []

/** Every label, active ones first (Reports → Income & Expense → Labels manages them). */
export function useLabels(): Label[] {
  const { data } = useQuery({ queryKey: ['labels'], queryFn: getLabels, staleTime: 60_000 })
  return data ?? NONE
}

export const joinLabels = (...lists: (number[] | null | undefined)[]) => [...new Set(lists.flatMap(l => l ?? []))].sort((a, b) => a - b)
