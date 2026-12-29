/**
 * What this client tells Orca it can read. Each name is a promise about
 * parsing, so one is added only with the code that honours it. The strings are
 * Orca's: src/shared/agent-session/capabilities/, agent-launch/contracts/ and
 * agent-session/requests/ at the revision docs/orca-g2.md names.
 */
export const CURRENT_REQUESTS = "agent-session.current-requests.v1";
export const CLIENT_CAPABILITIES = [
  "agent-session.structured.v1",
  "agent-session.structured.claude.v1",
  "agent-session.structured.registered-agents.v1",
  // Turns arrive as items of their own, which is what lets Stop name one.
  "agent-session.turn-item.v1",
  // A send may answer "pending"; the journal then settles it.
  "agent-session.pending-send-result.v1",
  CURRENT_REQUESTS,
  "agent.launch.v2",
  "agent.launch.unstarted-tab.v1",
  "agent.launch.tab-closed.v1",
  "agent-status.restored-unconfirmed.v1",
] as const;

/** What this client asks of a host before offering an action. */
export const HostCapability = {
  QueuedMessages: "agent-session.queued-messages.v2",
  SendRecorded: "agent-session.send-recorded.v1",
  ItemDetail: "agent-session.item-detail.v1",
  QuestionAnswers: "agent-session.question-answers.v1",
  Launch: "agent.launch.v2",
  LaunchSurface: "agent.launch.surface.v1",
  StatusFeed: "agent-session.status-feed.v1",
} as const;
