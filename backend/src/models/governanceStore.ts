/**
 * Governance proposal store for reading proposals from the timelock governance system.
 * Proposals are indexed from smart contract events and stored in the database.
 */

import { getPool } from '../db.js'

export interface Proposal {
  id: string
  title: string
  description: string
  status: 'pending' | 'active' | 'cancelled' | 'defeated' | 'succeeded' | 'executed'
  startBlock: number
  endBlock: number
  createdAt: Date
  createdBy: string
  votes?: {
    for: number
    against: number
    abstain: number
  }
}

export interface IGovernanceStore {
  getProposal(proposalId: string): Promise<Proposal | null>
  listProposals(status?: string, page?: number, limit?: number): Promise<{ proposals: Proposal[]; total: number }>
}

export class InMemoryGovernanceStore implements IGovernanceStore {
  private proposals: Map<string, Proposal> = new Map()

  async getProposal(proposalId: string): Promise<Proposal | null> {
    return this.proposals.get(proposalId) || null
  }

  async listProposals(status?: string, page = 1, limit = 20): Promise<{ proposals: Proposal[]; total: number }> {
    let proposals = Array.from(this.proposals.values())

    if (status) {
      proposals = proposals.filter((p) => p.status === status)
    }

    const total = proposals.length
    const start = (page - 1) * limit
    return {
      proposals: proposals.slice(start, start + limit),
      total,
    }
  }
}

export class PostgresGovernanceStore implements IGovernanceStore {
  async getProposal(proposalId: string): Promise<Proposal | null> {
    const pool = await getPool()
    if (!pool) return null

    const { rows } = await pool.query(
      `SELECT id, title, description, status, start_block, end_block, created_at, created_by
       FROM timelock_governance_proposals
       WHERE id = $1`,
      [proposalId],
    )

    if (rows.length === 0) return null

    const row = rows[0]
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      status: row.status,
      startBlock: row.start_block,
      endBlock: row.end_block,
      createdAt: row.created_at,
      createdBy: row.created_by,
    }
  }

  async listProposals(status?: string, page = 1, limit = 20): Promise<{ proposals: Proposal[]; total: number }> {
    const pool = await getPool()
    if (!pool) return { proposals: [], total: 0 }

    let query = 'SELECT id, title, description, status, start_block, end_block, created_at, created_by FROM timelock_governance_proposals'
    const params: any[] = []

    if (status) {
      query += ' WHERE status = $1'
      params.push(status)
    }

    query += ' ORDER BY created_at DESC'

    const totalResult = await pool.query(`SELECT COUNT(*) as count FROM timelock_governance_proposals ${status ? 'WHERE status = $1' : ''}`, params)
    const total = parseInt(totalResult.rows[0].count, 10)

    query += ` LIMIT $${params.length + 1} OFFSET $${params.length + 2}`
    params.push(limit, (page - 1) * limit)

    const { rows } = await pool.query(query, params)

    const proposals = rows.map((row: any) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      status: row.status,
      startBlock: row.start_block,
      endBlock: row.end_block,
      createdAt: row.created_at,
      createdBy: row.created_by,
    }))

    return { proposals, total }
  }
}

let governanceStore: IGovernanceStore

export function getGovernanceStore(): IGovernanceStore {
  if (!governanceStore) {
    // In test/development environments use in-memory, production uses Postgres
    if (process.env.NODE_ENV === 'test') {
      governanceStore = new InMemoryGovernanceStore()
    } else {
      governanceStore = new PostgresGovernanceStore()
    }
  }
  return governanceStore
}
