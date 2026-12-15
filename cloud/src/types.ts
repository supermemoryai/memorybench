export type RunStatus =
  | "idle"
  | "starting"
  | "fetching"
  | "running"
  | "verifying"
  | "completed"
  | "failed"
  | "cancelled"

export interface RunRequest {
  runId: string
  benchmark: string
  provider?: string
  preset?: string
  config?: string
  benchmarkConfig?: Record<string, unknown>
  providerConfig?: Record<string, unknown>
  judge?: string
  answeringModel?: string
  limit?: number
  sample?: number
  sampleType?: "consecutive" | "random"
  force?: boolean
  fromPhase?: string
  maxRetries?: number
  gitSha?: string
  triggeredBy?: string
}

export interface ContainerStartPayload {
  generation?: string
  request: RunRequest
  callbackOrigin: string
  internalSecret: string
  runtimeEnv: Record<string, string>
}

export interface VerificationSummary {
  verifyOk: boolean
  auditOk: boolean
  reportGenerated: boolean
  verifyOutput?: string
  auditOutput?: string
  reportPath?: string
}

export interface RunProgress {
  runId: string
  status: RunStatus
  gitSha: string
  startedAt: string
  updatedAt: string
  finishedAt?: string
  exitCode?: number
  error?: string
  lastSyncAt?: string
  syncedFiles: number
  checkpointAdvanced?: boolean
  logTail: string[]
  verification?: VerificationSummary
  summary?: Record<string, unknown>
}

export interface StoredRunRecord {
  request: RunRequest
  status: RunStatus
  generation?: string
  attempts: number
  lastProgressAttempt?: number
  maxRetries: number
  createdAt: string
  updatedAt: string
  finishedAt?: string
  error?: string
  gitSha?: string
  reportUrl?: string
  verification?: VerificationSummary
  summary?: Record<string, unknown>
  lastContainerStatus?: RunProgress
}
