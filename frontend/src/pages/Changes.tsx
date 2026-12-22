import { useLocation, useNavigate } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import ChangeHistory from '@/components/ChangeHistory'
import { Button, PageHeader } from '@/components/ui'

export default function Changes() {
  const navigate = useNavigate()
  const canGoBack = !!(useLocation().state as { back?: boolean } | null)?.back   // opened from the notice's History button, not from the menu
  return (
    <div>
      <PageHeader title="Change History" subtitle="What was changed, by whom, and undoing it"
        actions={canGoBack ? (
          <Button size="sm" variant="secondary" onClick={() => navigate(-1)}>
            <ArrowLeft size={13} /> Back
          </Button>
        ) : undefined} />
      <div className="px-3 sm:px-6 py-6"><ChangeHistory /></div>
    </div>
  )
}
