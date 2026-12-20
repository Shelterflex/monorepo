import { GovernanceProposalDetail } from "@/components/governance/GovernanceProposalDetail"

export default async function GovernanceProposalPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  return <GovernanceProposalDetail proposalId={id} />
}
