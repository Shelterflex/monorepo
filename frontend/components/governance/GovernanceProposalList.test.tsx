import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { GovernanceProposalList } from "./GovernanceProposalList"

const { featureEnabled, fetchProposals } = vi.hoisted(() => ({
  featureEnabled: vi.fn(() => true),
  fetchProposals: vi.fn(),
}))

vi.mock("@/lib/featureFlags", () => ({
  useFeatureFlag: featureEnabled,
}))

vi.mock("@/lib/governanceApi", () => ({
  getGovernanceProposals: fetchProposals,
}))

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
    href: string
    children: React.ReactNode
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

describe("GovernanceProposalList", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    featureEnabled.mockReturnValue(true)
    fetchProposals.mockResolvedValue({
      success: true,
      data: { proposals: [], pagination: { page: 1, limit: 20, total: 0, pages: 0 } },
    })
  })

  it("shows loading and empty states", async () => {
    let resolveRequest!: (value: unknown) => void
    fetchProposals.mockReturnValue(
      new Promise((resolve) => {
        resolveRequest = resolve
      }),
    )
    render(<GovernanceProposalList />)

    expect(screen.getByRole("status")).toHaveTextContent("Loading proposals")
    resolveRequest({
      success: true,
      data: { proposals: [], pagination: { page: 1, limit: 20, total: 0, pages: 0 } },
    })
    expect(
      await screen.findByText("No governance proposals have been published yet."),
    ).toBeInTheDocument()
  })

  it("surfaces API errors and retries on request", async () => {
    fetchProposals.mockRejectedValueOnce(new Error("Service unavailable"))
    render(<GovernanceProposalList />)

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load proposals: Service unavailable",
    )
    fetchProposals.mockResolvedValueOnce({
      success: true,
      data: {
        proposals: [],
        pagination: { page: 1, limit: 20, total: 0, pages: 0 },
      },
    })
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))

    await waitFor(() => {
      expect(fetchProposals).toHaveBeenCalledTimes(2)
    })
  })

  it("does not request proposals while the flag is disabled", () => {
    featureEnabled.mockReturnValue(false)
    const { container } = render(<GovernanceProposalList />)

    expect(container).toBeEmptyDOMElement()
    expect(fetchProposals).not.toHaveBeenCalled()
  })
})
