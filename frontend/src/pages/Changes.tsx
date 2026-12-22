import ChangeHistory from '@/components/ChangeHistory'
import { PageHeader } from '@/components/ui'

export default function Changes() {
  return (
    <div>
      <PageHeader title="Change History" subtitle="What was changed, by whom, and undoing it" />
      <div className="px-3 sm:px-6 py-6"><ChangeHistory /></div>
    </div>
  )
}
