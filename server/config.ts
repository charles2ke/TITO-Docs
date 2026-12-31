import { resolve } from 'node:path';

const flag = (name: string, fallback: boolean): boolean => {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
};

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  production: boolean;
  /** Mark cookies `Secure` (enable when served over HTTPS). */
  secureCookies: boolean;
  allowRegistration: boolean;
  /** The site's externally reachable address, used for links shown or sent to users. */
  publicUrl?: string;
  /** Extra origins allowed to make state-changing requests / open collaboration sockets. */
  allowedOrigins: string[];
  trustProxy: boolean;
  maxUploadBytes: number;
  sessionDays: number;
  ai: AiConfig;
  /** Outgoing email, for password resets. Unset when SMTP is not configured. */
  mail?: MailConfig;
}

export interface MailConfig {
  smtpUrl: string;
  from: string;
  /** The site's address, for links in emails. Never taken from a request, whose Host header can be forged. */
  publicUrl: string;
}

export interface AiKeyProvider {
  apiKey: string;
  model: string;
  /** API root, for proxies and compatible services (such as Azure OpenAI's v1 API). */
  baseUrl: string;
}

export interface M365Provider {
  allowedUserIds: string[];
  /** A delegated Microsoft Graph access token (expires after about an hour). */
  accessToken?: string;
  /** Or a refresh token for the account, which the server trades for access tokens as needed. */
  refreshToken?: string;
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  graphUrl: string;
  loginUrl: string;
  timeZone: string;
}

/** AI providers are enabled by setting their keys; the keys stay on the server. */
export interface AiConfig {
  openai?: AiKeyProvider;
  anthropic?: AiKeyProvider;
  gemini?: AiKeyProvider;
  m365?: M365Provider;
  requestsPerHour: number;
}

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const trimSlash = (url: string): string => url.replace(/\/+$/, '');

function keyProvider(prefix: string, model: string, baseUrl: string): AiKeyProvider | undefined {
  const apiKey = env(`${prefix}_API_KEY`);
  if (!apiKey) return undefined;
  return { apiKey, model: env(`${prefix}_MODEL`) ?? model, baseUrl: trimSlash(env(`${prefix}_BASE_URL`) ?? baseUrl) };
}

function m365Provider(): M365Provider | undefined {
  const accessToken = env('M365_COPILOT_ACCESS_TOKEN');
  const refreshToken = env('M365_REFRESH_TOKEN');
  const tenantId = env('M365_TENANT_ID');
  const clientId = env('M365_CLIENT_ID');
  if (!accessToken && !(refreshToken && tenantId && clientId)) return undefined;
  return {
    accessToken,
    refreshToken,
    tenantId,
    clientId,
    clientSecret: env('M365_CLIENT_SECRET'),
    allowedUserIds: (env('M365_ALLOWED_USER_IDS') ?? '').split(',').map((id) => id.trim()).filter(Boolean),
    graphUrl: trimSlash(env('M365_GRAPH_URL') ?? 'https://graph.microsoft.com/beta'),
    loginUrl: trimSlash(env('M365_LOGIN_URL') ?? 'https://login.microsoftonline.com'),
    timeZone: env('M365_TIME_ZONE') ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
  };
}

export function loadAiConfig(): AiConfig {
  const requestsPerHour = Number(env('AI_REQUESTS_PER_HOUR') ?? 100);
  return {
    openai: keyProvider('OPENAI', 'gpt-5-mini', 'https://api.openai.com/v1'),
    anthropic: keyProvider('ANTHROPIC', 'claude-sonnet-4-5', 'https://api.anthropic.com/v1'),
    gemini: keyProvider('GEMINI', 'gemini-2.5-flash', 'https://generativelanguage.googleapis.com/v1beta'),
    m365: m365Provider(),
    requestsPerHour: Number.isFinite(requestsPerHour) && requestsPerHour >= 0 ? requestsPerHour : 100,
  };
}

function mailConfig(publicUrl: string | undefined): MailConfig | undefined {
  const smtpUrl = env('SMTP_URL');
  if (!smtpUrl) return undefined;
  const from = env('MAIL_FROM');
  if (!from || !publicUrl) throw new Error('SMTP_URL also needs MAIL_FROM and PUBLIC_URL.');
  return { smtpUrl, from, publicUrl };
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const production = process.env.NODE_ENV === 'production' || process.argv.includes('--production');
  const configuredPublicUrl = env('PUBLIC_URL');
  const publicUrl = configuredPublicUrl ? trimSlash(configuredPublicUrl) : undefined;
  return {
    port: Number(process.env.PORT ?? 3000),
    host: process.env.HOST ?? '0.0.0.0',
    dataDir: resolve(process.env.DATA_DIR ?? 'data'),
    production,
    secureCookies: flag('SECURE_COOKIES', false),
    allowRegistration: flag('ALLOW_REGISTRATION', true),
    publicUrl,
    allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    trustProxy: flag('TRUST_PROXY', false),
    maxUploadBytes: Number(process.env.MAX_UPLOAD_MB ?? 10) * 1024 * 1024,
    sessionDays: 30,
    ai: loadAiConfig(),
    mail: mailConfig(publicUrl),
    ...overrides,
  };
}
