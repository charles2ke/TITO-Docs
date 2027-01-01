import type {
  AiProviderInfo,
  AiRequest,
  ComponentType,
  FileDetails,
  FileMeta,
  FileType,
  FileView,
  LinkAccess,
  MemberRole,
  PublicUser,
  SearchResult,
  SharingInfo,
  VersionMeta,
} from '@shared/types';

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class AccountSessionError extends ApiError {}

let sessionBlocked = false;
let sessionGeneration = 0;
let expectedAccountId: string | null = null;
const accountMismatchListeners = new Set<() => void>();
const ACCOUNT_MISMATCH_MESSAGE = 'The signed-in account does not match this request.';

export function setSessionBlocked(blocked: boolean): void {
  if (sessionBlocked !== blocked) sessionGeneration += 1;
  sessionBlocked = blocked;
}

export function onAccountSessionMismatch(listener: () => void): () => void {
  accountMismatchListeners.add(listener);
  return () => accountMismatchListeners.delete(listener);
}

export function accountIdentityHeaders(): Record<string, string> {
  return expectedAccountId ? { 'X-TitoDocs-Account-Id': expectedAccountId } : {};
}

export function handleAccountMismatch(status: number, message: string, generation: number): boolean {
  if (status !== 401 || message !== ACCOUNT_MISMATCH_MESSAGE || generation !== sessionGeneration || sessionBlocked) {
    return false;
  }
  setSessionBlocked(true);
  for (const listener of accountMismatchListeners) listener();
  return true;
}

export function requireAccountSession(generation = sessionGeneration): number {
  if (sessionBlocked || generation !== sessionGeneration) {
    throw new AccountSessionError(401, 'Sign in to the original account before continuing.');
  }
  return sessionGeneration;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const publicRequest = (
    (method === 'GET' && (path === '/auth/me' || path === '/auth/config')) ||
    (method === 'POST' && ['/auth/login', '/auth/register', '/auth/logout'].includes(path))
  );
  const generation = publicRequest ? null : requireAccountSession();
  const headers = accountIdentityHeaders();
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (publicRequest) delete headers['X-TitoDocs-Account-Id'];
  const response = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: Object.keys(headers).length ? headers : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    let message = response.statusText || 'Request failed';
    try {
      message = ((await response.json()) as { error?: string }).error ?? message;
    } catch {
      // Not JSON (e.g. a proxy error page).
    }
    if (generation !== null) {
      handleAccountMismatch(response.status, message, generation);
      requireAccountSession(generation);
    }
    throw new ApiError(response.status, message);
  }
  const data = (await response.json()) as T;
  if (generation !== null) requireAccountSession(generation);
  if ((method === 'GET' && path === '/auth/me' && expectedAccountId === null) ||
      ((method === 'POST' && ['/auth/login', '/auth/register'].includes(path)) && expectedAccountId === null)) {
    const user = (data as { user?: PublicUser | null }).user;
    if (user) expectedAccountId = user.id;
  }
  return data;
}

export interface NewFileInput {
  type: FileType;
  title?: string;
  icon?: string | null;
  workspaceId?: string;
  parentId?: string | null;
  language?: string | null;
  componentType?: ComponentType;
}

export interface FilePatch {
  title?: string;
  icon?: string | null;
  language?: string | null;
  parentId?: string | null;
  position?: number;
}

const query = (params: Record<string, string | undefined>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
  const text = search.toString();
  return text ? `?${text}` : '';
};

export const api = {
  config: () => request<{ allowRegistration: boolean }>('GET', '/auth/config'),
  me: () => request<{ user: PublicUser | null }>('GET', '/auth/me'),
  login: (username: string, password: string) =>
    request<{ user: PublicUser }>('POST', '/auth/login', { username, password }),
  register: (username: string, password: string, displayName: string) =>
    request<{ user: PublicUser }>('POST', '/auth/register', { username, password, displayName }),
  logout: () => request<{ ok: true }>('POST', '/auth/logout'),
  updateProfile: (patch: { displayName?: string; color?: string }) =>
    request<{ user: PublicUser }>('PATCH', '/auth/me', patch),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: true }>('POST', '/auth/password', { currentPassword, newPassword }),

  listFiles: (view: FileView, type?: FileType) => request<{ files: FileMeta[] }>('GET', `/files${query({ view, type })}`),
  search: (q: string, type?: FileType) => request<{ files: SearchResult[] }>('GET', `/files${query({ q, type })}`),
  createFile: (input: NewFileInput) => request<{ file: FileMeta }>('POST', '/files', input),
  getFile: (id: string) => request<FileDetails>('GET', `/files/${id}`),
  updateFile: (id: string, patch: FilePatch) => request<{ file: FileMeta }>('PATCH', `/files/${id}`, patch),
  trash: (id: string) => request<{ file: FileMeta }>('POST', `/files/${id}/trash`),
  restore: (id: string) => request<{ file: FileMeta }>('POST', `/files/${id}/restore`),
  deleteForever: (id: string) => request<{ ok: true }>('DELETE', `/files/${id}`),
  duplicate: (id: string, title?: string) => request<{ file: FileMeta }>('POST', `/files/${id}/duplicate`, { title }),
  star: (id: string, starred: boolean) =>
    request<{ starred: boolean }>(starred ? 'POST' : 'DELETE', `/files/${id}/star`),

  sharing: (id: string) => request<SharingInfo>('GET', `/files/${id}/sharing`),
  setLinkAccess: (id: string, linkAccess: LinkAccess) =>
    request<SharingInfo>('PUT', `/files/${id}/sharing`, { linkAccess }),
  addMember: (id: string, username: string, role: MemberRole) =>
    request<SharingInfo>('POST', `/files/${id}/members`, { username, role }),
  updateMember: (id: string, userId: string, role: MemberRole) =>
    request<SharingInfo>('PATCH', `/files/${id}/members/${userId}`, { role }),
  removeMember: (id: string, userId: string) => request<SharingInfo>('DELETE', `/files/${id}/members/${userId}`),

  versions: (id: string) => request<{ versions: VersionMeta[] }>('GET', `/files/${id}/versions`),
  saveVersion: (id: string, name?: string) => request<{ version: VersionMeta }>('POST', `/files/${id}/versions`, { name }),
  renameVersion: (id: string, versionId: string, name: string | null) =>
    request<{ versions: VersionMeta[] }>('PATCH', `/files/${id}/versions/${versionId}`, { name }),
  async versionState(id: string, versionId: string): Promise<Uint8Array> {
    const generation = requireAccountSession();
    const headers = accountIdentityHeaders();
    const response = await fetch(`/api/files/${id}/versions/${versionId}`, { credentials: 'same-origin', headers });
    if (!response.ok) {
      let message = '';
      try {
        message = ((await response.json()) as { error?: string }).error ?? '';
      } catch {
        // Not JSON (e.g. a proxy error page).
      }
      if (!handleAccountMismatch(response.status, message, generation)) requireAccountSession(generation);
      throw new ApiError(response.status, 'Could not load this version.');
    }
    const state = new Uint8Array(await response.arrayBuffer());
    requireAccountSession(generation);
    return state;
  },

  pages: (workspaceId: string) => request<{ pages: FileMeta[] }>('GET', `/files/${workspaceId}/pages`),
  trashedPages: (workspaceId: string) => request<{ pages: FileMeta[] }>('GET', `/files/${workspaceId}/trashed-pages`),
  aiProviders: () => request<{ providers: AiProviderInfo[] }>('GET', '/ai'),
  aiComplete: (input: AiRequest) => request<{ text: string }>('POST', '/ai/complete', input),

  searchUsers: (q: string) => request<{ users: PublicUser[] }>('GET', `/users${query({ q })}`),

  async upload(file: Blob): Promise<string> {
    const generation = requireAccountSession();
    const response = await fetch('/api/uploads', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        ...accountIdentityHeaders(),
      },
      body: file,
    });
    const data = (await response.json().catch(() => ({}))) as { url?: string; error?: string };
    if (!response.ok) {
      const message = data.error ?? 'Upload failed';
      if (!handleAccountMismatch(response.status, message, generation)) requireAccountSession(generation);
      throw new ApiError(response.status, message);
    }
    requireAccountSession(generation);
    if (!data.url) throw new ApiError(response.status, data.error ?? 'Upload failed');
    return data.url;
  },
};

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : 'Something went wrong.';
