"use client"

import Link from "next/link"
import { useEffect, useState } from "react"
import { useFeatureFlag } from "@/lib/featureFlags"
import {
  getGovernanceProposals,
  type GovernanceProposal,
  type GovernanceProposalStatus,
} from "@/lib/governanceApi"

const statuses: Array<{ value: GovernanceProposalStatus | ""; label: string }> = [
  { value: "", label: "All statuses" },
  { value: "pending", label: "Pending" },
  { value: "active", label: "Active" },
  { value: "succeeded", label: "Succeeded" },
  { value: "defeated", label: "Defeated" },
  { value: "executed", label: "Executed" },
  { value: "cancelled", label: "Cancelled" },
]

export function GovernanceProposalList() {
  const enabled = useFeatureFlag("GOVERNANCE_ENABLED")
  const [status, setStatus] = useState<GovernanceProposalStatus | "">("")
  const [page, setPage] = useState(1)
  const [retry, setRetry] = useState(0)
  const [proposals, setProposals] = useState<GovernanceProposal[]>([])
  const [totalPages, setTotalPages] = useState(0)
  const [settledRequest, setSettledRequest] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const requestKey = `${status}:${page}:${retry}`
  const loading = enabled && settledRequest !== requestKey

  useEffect(() => {
    if (!enabled) return

    let active = true
    getGovernanceProposals({ status: status || undefined, page })
      .then((response) => {
        if (!active) return
        setProposals(response.data.proposals)
        setTotalPages(response.data.pagination.pages)
        setError(null)
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(cause instanceof Error ? cause.message : "Unable to load proposals.")
        }
      })
      .finally(() => {
        if (active) setSettledRequest(requestKey)
      })

    return () => {
      active = false
    }
  }, [enabled, page, requestKey, status])

  if (!enabled) return null

  return (
    <main id="main-content" className="container mx-auto min-h-screen px-4 py-10">
      <header className="mb-8">
        <h1 className="font-mono text-3xl font-black">Governance proposals</h1>
        <p className="mt-2 text-muted-foreground">
          Review proposals and their voting status.
        </p>
      </header>

      <div className="mb-6">
        <label htmlFor="proposal-status" className="mr-3 font-bold">
          Filter by status
        </label>
        <select
          id="proposal-status"
          value={status}
          onChange={(event) => {
            setStatus(event.target.value as GovernanceProposalStatus | "")
            setPage(1)
          }}
          className="min-h-11 border-2 border-foreground bg-background px-3"
        >
          {statuses.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      {loading ? (
        <p role="status" aria-live="polite">Loading proposals…</p>
      ) : error ? (
        <div role="alert" className="border-2 border-destructive p-4">
          <p>Could not load proposals: {error}</p>
          <button
            type="button"
            onClick={() => setRetry((value) => value + 1)}
            className="mt-3 min-h-11 font-bold underline"
          >
            Try again
          </button>
        </div>
      ) : proposals.length === 0 ? (
        <p className="border-2 border-foreground/20 p-6">
          {status
            ? `No ${status} proposals found.`
            : "No governance proposals have been published yet."}
        </p>
      ) : (
        <>
          <ul className="space-y-4">
            {proposals.map((proposal) => (
              <li key={proposal.id}>
                <Link
                  href={`/governance/${encodeURIComponent(proposal.id)}`}
                  className="block border-2 border-foreground bg-card p-5 transition-colors hover:bg-primary/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <h2 className="font-mono text-xl font-bold">{proposal.title}</h2>
                    <span className="rounded border border-foreground/30 px-2 py-1 text-sm capitalize">
                      {proposal.status}
                    </span>
                  </div>
                  <p className="mt-3 line-clamp-3 text-muted-foreground">
                    {proposal.description}
                  </p>
                  <p className="mt-4 text-sm">
                    Voting ends at block {proposal.endBlock}
                  </p>
                </Link>
              </li>
            ))}
          </ul>

          {totalPages > 1 && (
            <nav aria-label="Proposal pages" className="mt-6 flex items-center gap-4">
              <button
                type="button"
                disabled={page <= 1 || loading}
                onClick={() => setPage((value) => value - 1)}
                className="min-h-11 border-2 border-foreground px-4 font-bold disabled:opacity-50"
              >
                Previous
              </button>
              <span aria-live="polite">Page {page} of {totalPages}</span>
              <button
                type="button"
                disabled={page >= totalPages || loading}
                onClick={() => setPage((value) => value + 1)}
                className="min-h-11 border-2 border-foreground px-4 font-bold disabled:opacity-50"
              >
                Next
              </button>
            </nav>
          )}
        </>
      )}
    </main>
  )
}
