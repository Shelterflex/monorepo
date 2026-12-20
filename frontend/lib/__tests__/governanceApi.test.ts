import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/apiClient", () => ({
  apiGet: vi.fn(),
  withQuery: vi.fn((path, params) => {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value != null) query.set(key, String(value))
    }
    return `${path}?${query.toString()}`
  }),
}))

import { apiGet, withQuery } from "@/lib/apiClient"
import { getGovernanceProposal, getGovernanceProposals } from "../governanceApi"

describe("governanceApi", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(apiGet).mockResolvedValue({ success: true })
  })

  it("queries the paginated proposal list with status filters", async () => {
    await getGovernanceProposals({ status: "active", page: 2, limit: 10 })

    expect(withQuery).toHaveBeenCalledWith(
      "/api/v1/governance/proposals",
      { status: "active", page: 2, limit: 10 },
    )
    expect(apiGet).toHaveBeenCalledWith(
      "/api/v1/governance/proposals?status=active&page=2&limit=10",
    )
  })

  it("encodes proposal ids in detail requests", async () => {
    await getGovernanceProposal("id/with spaces")

    expect(apiGet).toHaveBeenCalledWith(
      "/api/v1/governance/proposals/id%2Fwith%20spaces",
    )
  })
})
