"use client"

import Link from "next/link"
import { useEffect, useState } from "react"
import { useFeatureFlag } from "@/lib/featureFlags"
import {
  getGovernanceProposal,
  type GovernanceProposal,
} from "@/lib/governanceApi"

export function GovernanceProposalDetail({ proposalId }: { proposalId: string }) {
  const enabled = useFeatureFlag("GOVERNANCE_ENABLED")
  const [retry, setRetry] = useState(0)
  const [proposal, setProposal] = useState<GovernanceProposal | null>(null)
  const [settledRequest, setSettledRequest] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const requestKey = `${proposalId}:${retry}`
  const loading = enabled && settledRequest !== requestKey

  useEffect(() => {
    if (!enabled) return

    let active = true
    getGovernanceProposal(proposalId)
      .then((response) => {
        if (active) {
          setProposal(response.data)
          setError(null)
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(cause instanceof Error ? cause.message : "Unable to load this proposal.")
        }
      })
      .finally(() => {
        if (active) setSettledRequest(requestKey)
      })

    return () => {
      active = false
    }
  }, [enabled, proposalId, requestKey])

  if (!enabled) return null

  return (
    <main id="main-content" className="container mx-auto min-h-screen px-4 py-10">
      <Link href="/governance" className="inline-block min-h-11 font-bold underline">
        Back to proposals
      </Link>

      {loading ? (
        <p role="status" aria-live="polite" className="mt-6">Loading proposal…</p>
      ) : error ? (
        <div role="alert" className="mt-6 border-2 border-destructive p-4">
          <p>Could not load this proposal: {error}</p>
          <button
            type="button"
            onClick={() => setRetry((value) => value + 1)}
            className="mt-3 min-h-11 font-bold underline"
          >
            Try again
          </button>
        </div>
      ) : proposal ? (
        <article className="mt-6 border-2 border-foreground bg-card p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <h1 className="font-mono text-2xl font-black">{proposal.title}</h1>
            <span className="rounded border border-foreground/30 px-2 py-1 capitalize">
              {proposal.status}
            </span>
          </div>

          <p className="mt-6 whitespace-pre-wrap">{proposal.description}</p>

          <dl className="mt-8 grid gap-4 sm:grid-cols-2">
            <div>
              <dt className="font-bold">Proposed by</dt>
              <dd className="break-all">{proposal.createdBy}</dd>
            </div>
            <div>
              <dt className="font-bold">Created</dt>
              <dd>{new Date(proposal.createdAt).toLocaleString()}</dd>
            </div>
            <div>
              <dt className="font-bold">Voting starts at block</dt>
              <dd>{proposal.startBlock}</dd>
            </div>
            <div>
              <dt className="font-bold">Voting ends at block</dt>
              <dd>{proposal.endBlock}</dd>
            </div>
          </dl>

          {proposal.votes && (
            <section aria-labelledby="proposal-votes-heading" className="mt-8">
              <h2 id="proposal-votes-heading" className="font-mono text-lg font-bold">
                Votes
              </h2>
              <dl className="mt-3 grid gap-4 sm:grid-cols-3">
                <div><dt className="font-bold">For</dt><dd>{proposal.votes.for}</dd></div>
                <div><dt className="font-bold">Against</dt><dd>{proposal.votes.against}</dd></div>
                <div><dt className="font-bold">Abstain</dt><dd>{proposal.votes.abstain}</dd></div>
              </dl>
            </section>
          )}
        </article>
      ) : null}
    </main>
  )
}
