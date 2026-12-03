import { DEFAULT_RECOVERY_SECONDS, LIMITS, MODEL_ID_PATTERN } from './constants';
import { normalizeApiBaseUrl } from './api-url';
import type { ManagedTaskConfig, NotificationSettings, PoolTaskConfig, SessionRotateTaskConfig, SingleKeyTaskConfig, TaskConfig } from './types';

export function showdocEndpoint(pushUrl: string): string {
  if (!/^https:\/\/push\.showdoc\.com\.cn\/server\/api\/push\/[A-Za-z0-9_-]+$/.test(pushUrl)) {
    throw new Error('ShowDoc 推送 URL 无效，请复制推送服务提供的完整 HTTPS 地址');
  }
  return pushUrl;
}

export function serverchanEndpoint(sendKey: string): string {
  const match = /^sctp(\d+)t[A-Za-z0-9_-]+$/.exec(sendKey);
  if (match) return `https://${match[1]}.push.ft07.com/send/${sendKey}.send`;
  if (/^SCT[A-Za-z0-9_-]+$/.test(sendKey)) return `https://sctapi.ftqq.com/${sendKey}.send`;
  throw new Error('Server 酱 SendKey 格式无效，需要 SCT 或 sctp 开头的密钥');
}

export function notificationConfigured(config: NotificationSettings): boolean {
  return Boolean(config.showdocPushUrl || config.serverchanSendKey || config.telegramChatId && config.telegramBotToken);
}

export function validateNotificationSettings(input: NotificationSettings): NotificationSettings {
  const values = {
    showdocPushUrl: input.showdocPushUrl ?? '',
    telegramChatId: input.telegramChatId, telegramBotToken: input.telegramBotToken,
    serverchanSendKey: input.serverchanSendKey ?? '', serverchanTags: input.serverchanTags ?? '',
  };
  for (const [field, value] of Object.entries(values)) {
    const max = field === 'showdocPushUrl' ? 1024 : field.endsWith('Tags') || field.endsWith('ChatId') ? 128 : 256;
    if (typeof value !== 'string' || value.length > max) {
      throw new Error('通知配置无效或超长');
    }
  }
  const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.trim()])) as Required<NotificationSettings>;
  if ([config.showdocPushUrl, config.serverchanSendKey, config.telegramChatId || config.telegramBotToken].filter(Boolean).length > 1) {
    throw new Error('每个任务只能配置一种成功通知方式');
  }
  if (Boolean(config.telegramChatId) !== Boolean(config.telegramBotToken)) throw new Error('Chat ID 和 Bot Token 需要一起填写');
  if (config.telegramBotToken && !/^\d+:[A-Za-z0-9_-]+$/.test(config.telegramBotToken)) throw new Error('Telegram Bot Token 格式无效');
  if (config.serverchanSendKey) serverchanEndpoint(config.serverchanSendKey);
  if (config.showdocPushUrl) showdocEndpoint(config.showdocPushUrl);
  return config;
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label}不能为空或超长`);
  return value.trim();
}

function validateCommon<T extends ManagedTaskConfig>(input: T): T {
  if (!input || typeof input !== 'object') throw new Error('任务配置无效');
  if (input.channel !== 'gpt' && input.channel !== 'claude') throw new Error('请求通道无效');
  const numbers = {
    concurrency: 'concurrency', intervalSeconds: 'intervalSeconds',
    timeoutSeconds: 'timeoutSeconds', keepaliveMinSeconds: 'keepaliveMinSeconds',
    keepaliveMaxSeconds: 'keepaliveMaxSeconds',
  } as const;
  for (const [field, limit] of Object.entries(numbers)) {
    const value = input[field as keyof typeof numbers];
    const range = LIMITS[limit];
    if (!Number.isFinite(value) || value < range.min || ('max' in range && value > range.max) ||
        (['maxAttempts', 'concurrency'].includes(field) && !Number.isSafeInteger(value))) {
      throw new Error(`${field} 超出范围`);
    }
  }
  if (typeof input.keepalive !== 'boolean' || typeof input.oneMillion !== 'boolean') throw new Error('任务开关无效');
  if (input.keepaliveMinSeconds > input.keepaliveMaxSeconds) throw new Error('保活最短间隔不能大于最长间隔');
  const model = text(input.model, '模型', 160);
  if (!new RegExp(`^(?:${MODEL_ID_PATTERN})+$`).test(model)) throw new Error('模型 ID 格式无效');
  return {
    ...input, name: text(input.name, '任务名称', 80),
    prompt: text(input.prompt, '提示词', 1000), model,
    ...validateNotificationSettings(input),
  };
}

function normalizeSessionId(sessionId: unknown): string | undefined {
  const session = sessionId === undefined ? '' : String(sessionId).trim().toLowerCase();
  if (session && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(session)) {
    throw new Error('会话 ID 须为 UUID，例如 codex resume 后面的 ID');
  }
  return session || undefined;
}

function validateRecoverySeconds(value: number | undefined): number {
  const recoverySeconds = value ?? DEFAULT_RECOVERY_SECONDS;
  const { min, max } = LIMITS.recoverySeconds;
  if (!Number.isFinite(recoverySeconds) || recoverySeconds < min || recoverySeconds > max) {
    throw new Error('recoverySeconds 超出范围');
  }
  return recoverySeconds;
}

export function isRotateTaskConfig(input: unknown): input is SessionRotateTaskConfig {
  return Boolean(input && typeof input === 'object' && 'rotateSession' in input && (input as { rotateSession?: unknown }).rotateSession === true);
}

export function validateTaskConfig(input: TaskConfig): TaskConfig {
  const { sessionId, ...config } = validateCommon(input);
  if ('keyIds' in config) throw new Error('Key 池只能通过服务端池任务运行');
  if ('rotateSession' in config) throw new Error('换会话任务请使用换会话配置校验');
  if (!Number.isSafeInteger(config.maxAttempts) || config.maxAttempts < 1) throw new Error('maxAttempts 超出范围');
  const session = normalizeSessionId(sessionId);
  return { ...config, keyId: text(config.keyId, 'Key ID', 100), baseUrl: normalizeApiBaseUrl(config.baseUrl),
    ...(session ? { sessionId: session } : {}) };
}

export function validateRotateTaskConfig(input: SessionRotateTaskConfig): SessionRotateTaskConfig {
  const { sessionId, ...config } = validateCommon(input);
  if ('keyIds' in config) throw new Error('Key 池只能通过服务端池任务运行');
  if ('maxAttempts' in config) throw new Error('换会话任务不接受探活次数上限');
  if (config.rotateSession !== true || !config.keepalive) throw new Error('换会话任务必须开启自动保活');
  const session = normalizeSessionId(sessionId);
  const recoverySeconds = validateRecoverySeconds(config.recoverySeconds);
  return {
    ...config,
    keyId: text(config.keyId, 'Key ID', 100),
    baseUrl: normalizeApiBaseUrl(config.baseUrl),
    rotateSession: true,
    keepalive: true,
    recoverySeconds,
    ...(session ? { sessionId: session } : {}),
  };
}

export function validateSingleTaskConfig(input: SingleKeyTaskConfig): SingleKeyTaskConfig {
  return isRotateTaskConfig(input) ? validateRotateTaskConfig(input) : validateTaskConfig(input);
}

export function validatePoolTaskConfig(input: PoolTaskConfig): PoolTaskConfig {
  const config = validateCommon(input);
  if (!Array.isArray(config.keyIds) || config.keyIds.length < 2) throw new Error('Key 池至少选择两个不同的 Key');
  const keyIds = config.keyIds.map(id => text(id, 'Key ID', 100));
  if (new Set(keyIds).size !== keyIds.length) throw new Error('Key 池不能包含重复成员');
  if (!config.keepalive) throw new Error('Key 池必须开启保活');
  if ('keyId' in config || 'baseUrl' in config || 'maxAttempts' in config || 'sessionId' in config || 'rotateSession' in config) {
    throw new Error('Key 池不接受单 Key 地址、探活次数上限或指定会话 ID');
  }
  const recoverySeconds = validateRecoverySeconds(config.recoverySeconds);
  return { ...config, keyIds, keepalive: true, recoverySeconds };
}
