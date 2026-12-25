// Worker core entry point. The code is split by job under src/worker/core/:
//   common.ts     error type + constants
//   cash.ts       paper cash ledger + free Kraken cash
//   sync.ts       Telegram poll -> posts -> parse -> AI review -> AI trade call -> follow; background sync
//   watch.ts      message watch: edits, deletes confirmed with Telegram, channel gaps
//   exec.ts       AI trade call: lock in execute/skip, re-check with fresh market facts
//   follow.ts     signal -> AI trade call -> position decision and sizing (Kraken cash rules)
//   live.ts       opt-in live Kraken execution, sell queue, live enable/disable
//   positions.ts  pending fills, stop/target checks, manual actions
//   channels.ts   runtime channel store: add, remove and switch public Telegram channels
//   terminals.ts  memecoin terminal connections: webhook intake, feed polling, status
//   analytics.ts  privacy-friendly daily usage counters in D1
//   backups.ts    private R2 database backups (manual + daily)
//   people.ts     sign-up limits, joining, leaving, owner controls
//   members.ts    private paper desks of people who signed up
//   agent.ts      desk agent: prompt, JSON tool loop, chat with step traces
//   agent-tools.ts  tools the agent may use (read + paper changes), scoped to one desk
//   automations.ts  scheduled agent tasks: storage, checks, schedules
//   agent-runner.ts runs due automations and manual runs from the background sync
//   alerts.ts     price alerts
//   board.ts      opt-in leaderboard of practice results
//   state.ts      settings, paper reset, AI re-review, dashboard state
//
// index.ts and the tests import from this file, so this stays the single public surface.

export { ActionError, PENDING_TTL_MS, SYNC_BUSY_ERROR, SYNC_LOCK_MS } from './core/common';
export { paperCash, totalCash, loadKrakenCash, pickCash } from './core/cash';
export { runSync, runBackgroundSync, ingestSimulatedPosts, pollIntervalMs } from './core/sync';
export type { SyncOptions, SyncResult } from './core/sync';
export { watchDeletedPosts } from './core/watch';
export type { WatchResult } from './core/watch';
export { followSignal } from './core/follow';
export { runEntryCall, saveAiCall, aiCallShort, aiCallSummary } from './core/exec';
export type { EntryCallInput } from './core/exec';
export { enableLive, disableLive, executeLiveEntry, processLiveExitQueue } from './core/live';
export {
  checkPositions,
  closePositionManual,
  editPositionManual,
  cancelPositionManual,
  approveSignal,
  applyManagementSignal,
  ignoreSignal,
} from './core/positions';
export { buildState, updateSettings, resetPaperAccount, setPaperBalance, parsePracticeBalance, runAiReviewForSignal, regionFlagActive } from './core/state';
export { agentOn, signupStatus, loadMember, joinDesk, leaveDesk, countMemberAction, updatePeople, buildPeople, authConfigured, MEMBER_ACTIONS_PER_DAY } from './core/people';
export type { Member } from './core/people';
export { buildMemberState, followForMembers, checkMemberPositions, updateMemberSettings, memberFollow, memberIgnore, memberApply, memberClose, memberEdit, memberReset, setMemberBalance } from './core/members';
export { askAgent, loadChat, clearChat, runAgentLoop, AGENT_PER_DAY, AGENT_MEMBERS_PER_DAY, AGENT_MAX_STEPS } from './core/agent';
export { AGENT_TOOL_SPECS, CHANGE_TOOL_NAMES } from './core/agent-tools';
export { listAutomations, createAutomation, updateAutomation, deleteAutomation, listAgentRuns, AUTOMATION_RUNS_PER_DAY, AUTOMATION_MEMBER_RUNS_PER_DAY, MAX_AUTOMATIONS } from './core/automations';
export { runAutomationNow, runDueAutomations, AUTOMATION_MAX_STEPS, AUTOMATION_BATCH } from './core/agent-runner';
export { checkAlerts, updateAlerts, MAX_ALERTS, OWNER_ID } from './core/alerts';
export { updateBoard } from './core/board';
export { loadChannels, activeChannelList, addDeskChannel, removeDeskChannel, setDeskChannelEnabled, applyChannelToggleMap } from './core/channels';
export {
  loadTerminals,
  activeTerminalList,
  addDeskTerminal,
  removeDeskTerminal,
  setDeskTerminalEnabled,
  ingestTerminalWebhook,
  handleTerminalWebhookRequest,
  pollTerminalFeeds,
  testDeskTerminal,
  buildTerminalStatuses,
} from './core/terminals';
export type { TerminalIngestSummary, TerminalItemResult, TerminalWebhookResult, TerminalFeedPollResult } from './core/terminals';
export { bumpAnalytics, loadAnalytics, todayUtc, ANALYTICS_DAYS, ANALYTICS_METRICS } from './core/analytics';
export { createBackup, listBackups, getLatestBackup, maybeRunDailyBackup, buildBackupSnapshot, buildBackupStatus, BACKUP_KEEP, BACKUP_INTERVAL_MS } from './core/backups';
export { safeJson } from './db';
