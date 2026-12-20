import { apiGet, withQuery } from "@/lib/apiClient"

export type GovernanceProposalStatus =
  | "pending"
  | "active"
  | "cancelled"
  | "defeated"
  | "succeeded"
  | "executed"

export interface GovernanceProposal {
  id: string
  title: string
  description: string
  status: GovernanceProposalStatus
  startBlock: number
  endBlock: number
  createdAt: string
  createdBy: string
  votes?: {
    for: number
    against: number
    abstain: number
  }
}

export interface GovernanceProposalListResponse {
  success: boolean
  data: {
    proposals: GovernanceProposal[]
    pagination: {
      page: number
      limit: number
      total: number
      pages: number
    }
  }
}

export interface GovernanceProposalResponse {
  success: boolean
  data: GovernanceProposal
}

const PROPOSALS_PATH = "/api/v1/governance/proposals"

export function getGovernanceProposals({
  status,
  page,
  limit = 20,
}: {
  status?: GovernanceProposalStatus
  page: number
  limit?: number
}): Promise<GovernanceProposalListResponse> {
  return apiGet<GovernanceProposalListResponse>(
    withQuery(PROPOSALS_PATH, { status, page, limit }),
  )
}

export function getGovernanceProposal(
  id: string,
): Promise<GovernanceProposalResponse> {
  return apiGet<GovernanceProposalResponse>(
    `${PROPOSALS_PATH}/${encodeURIComponent(id)}`,
  )
}
