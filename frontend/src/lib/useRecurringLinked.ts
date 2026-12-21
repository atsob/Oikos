import { useQuery } from '@tanstack/react-query'
import { getRecurringLinked } from '@/lib/api'

export function useRecurringLinked() {
  return useQuery({ queryKey: ['recurring-linked'], queryFn: getRecurringLinked })
}
