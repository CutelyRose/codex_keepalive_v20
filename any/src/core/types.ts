export type Channel = 'gpt' | 'claude';
export type Scheduler = 'browser' | 'server';
export type SchedulerChoice = Scheduler | 'both';
export interface NotificationSettings {
  showdocPushUrl?: string;
  telegramChatId: string;
  telegramBotToken: string;
  serverchanSendKey?: string;
  serverchanTags?: string;
}
export interface AppSettings extends NotificationSettings {
  attempts: number;
  intervalSeconds: number;
  timeoutSeconds: number;
  concurrency: number;
  keepalive: boolean;
  keepaliveMinSeconds: number;
  keepaliveMaxSeconds: number;
}
export interface KeyRecord {
  id: string;
  alias: string;
  value: string;
  baseUrl: string;
  authStatus: 'checking' | 'ready' | 'error';
  models: string[];
  lastAuthenticatedAt?: number;
  error?: string;
}
export interface AuthResult { ok: boolean; models: string[]; error?: string }
export type TaskStatus = 'running' | 'requesting' | 'waiting' | 'keepalive' | 'paused' |
  'accepted-streaming' | 'accepted-completed' | 'accepted-stream-interrupted' |
  'exhausted' | 'cancelled';
export type NotificationStatus = 'not-requested' | 'queued' | 'retrying' | 'sent' | 'dead';
export interface TaskConfig extends NotificationSettings {
  name: string;
  channel: Channel;
  keyId: string;
  baseUrl: string;
  model: string;
  prompt: string;
  maxAttempts: number;
  intervalSeconds: number;
  timeoutSeconds: number;
  concurrency: number;
  keepalive: boolean;
  keepaliveMinSeconds: number;
  keepaliveMaxSeconds: number;
  oneMillion: boolean;
  /** UUID used for every request of the task, e.g. the ID after `codex resume`; generated when omitted. */
  sessionId?: string;
}
export type SessionRotateTaskConfig = Omit<TaskConfig, 'maxAttempts' | 'keepalive'> & {
  rotateSession: true;
  keepalive: true;
  /** Seconds the current session retries after a drop before rotating to a new UUID; defaults to 15. */
  recoverySeconds?: number;
};
export type SingleKeyTaskConfig = TaskConfig | SessionRotateTaskConfig;
export type PoolTaskConfig = Omit<TaskConfig, 'keyId' | 'baseUrl' | 'maxAttempts' | 'keepalive' | 'sessionId'> & {
  keyIds: string[];
  keepalive: true;
  /** Seconds the dropped leader retries alone before the whole pool races; defaults to 15. */
  recoverySeconds?: number;
};
export type ManagedTaskConfig = SingleKeyTaskConfig | PoolTaskConfig;
export interface PoolMember {
  keyId: string;
  alias: string;
  keyTail: string;
  baseUrl: string;
  sessionId: string;
  attemptsMade: number;
  successes: number;
  disabled: boolean;
  lastError?: string;
  nextAttemptAt?: number;
  retryAfterAt?: number;
}
export interface PoolState {
  phase: 'racing' | 'keeping' | 'recovering';
  activeKeyId?: string;
  recoveryDeadline?: number;
  races: number;
  members: PoolMember[];
}
export interface SessionRotationState {
  phase: 'squeezing' | 'keeping' | 'recovering';
  rotations: number;
  recoveryDeadline?: number;
  retryAfterAt?: number;
  notifiedSessionId?: string;
}
export interface TaskEvent {
  id: string;
  at: number;
  type: string;
  title: string;
  detail: string;
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
}
export interface Task<C extends ManagedTaskConfig = SingleKeyTaskConfig> {
  id: string;
  scheduler: Scheduler;
  config: C;
  pool?: PoolState;
  rotation?: SessionRotationState;
  status: TaskStatus;
  attemptsMade: number;
  probeAttempts: number;
  successes: number;
  healthy: boolean;
  sessionId: string;
  notificationConfigured: boolean;
  lastAttemptAt?: number;
  lastNotifiedAt?: number;
  startedAt: number;
  updatedAt: number;
  acceptedAt?: number;
  completedAt?: number;
  nextAttemptAt?: number;
  pausedFrom?: TaskStatus;
  lastError?: string;
  stopReason?: 'permanent-error';
  responseSummary: string;
  events: TaskEvent[];
  notificationStatus: NotificationStatus;
  notificationAttempts: number;
  notificationId?: string;
  notificationNextAttemptAt?: number;
  notificationReadFailures?: number;
  notificationPollingPaused?: boolean;
  notificationReadError?: string;
}
export type ManagedTask = Task<ManagedTaskConfig>;
export interface StoreChangeDetail { kind: 'keys' | 'tasks' | 'settings' }
export interface NotificationPayload {
  taskId: string;
  taskName: string;
  channel: Channel;
  model: string;
  keyTail: string;
  sessionId?: string;
  attempts: number;
  elapsedMs: number;
  acceptedAt: number;
  showdocUrl?: string;
  chatId?: string;
  botToken?: string;
  sendKey?: string;
  tags?: string;
}
export interface NotificationReceipt {
  id: string;
  status: 'queued' | 'retrying' | 'sent' | 'dead';
  attempts: number;
  error?: string;
  nextAttemptAt?: number;
}
export interface NotificationClient {
  enqueue(payload: NotificationPayload): Promise<NotificationReceipt>;
  get(id: string): Promise<NotificationReceipt>;
}
