// Types and constants shared by the server and the browser client.

export type FileType = 'doc' | 'code' | 'workspace' | 'page' | 'component';
export type Role = 'owner' | 'editor' | 'commenter' | 'viewer';
export type MemberRole = Exclude<Role, 'owner'>;
export type LinkAccess = 'none' | 'view' | 'comment' | 'edit';
export type ComponentType = 'rich' | 'tasks' | 'voting' | 'progress' | 'qna';
export type FileView = 'recent' | 'mine' | 'shared' | 'starred' | 'trash';

export const FILE_TYPES: readonly FileType[] = ['doc', 'code', 'workspace', 'page', 'component'];
export const MEMBER_ROLES: readonly MemberRole[] = ['viewer', 'commenter', 'editor'];
export const LINK_ACCESS: readonly LinkAccess[] = ['none', 'view', 'comment', 'edit'];
export const COMPONENT_TYPES: readonly ComponentType[] = ['rich', 'tasks', 'voting', 'progress', 'qna'];

export const ROLE_RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };
export const LINK_ROLE: Record<LinkAccess, MemberRole | null> = {
  none: null,
  view: 'viewer',
  comment: 'commenter',
  edit: 'editor',
};

export const canEdit = (role: Role | null | undefined): boolean => !!role && ROLE_RANK[role] >= ROLE_RANK.editor;
export const canComment = (role: Role | null | undefined): boolean =>
  !!role && ROLE_RANK[role] >= ROLE_RANK.commenter;

/** Yjs field holding rich-text content (TipTap's default fragment name). */
export const RICH_FIELD = 'default';
/** Yjs field holding the plain text of code files. */
export const CODE_FIELD = 'content';
/** Yjs map holding synced per-document settings (page setup, code EOL, ...). */
export const META_FIELD = 'meta';
/** Yjs array holding structured Loop component items. */
export const ITEMS_FIELD = 'items';
/** Yjs array holding the columns of a database component. */
export const FIELDS_FIELD = 'fields';
/** Yjs map holding comment threads (in the `<fileId>:comments` document). */
export const THREADS_FIELD = 'threads';

/** Collaboration document names: `<fileId>` for content, `<fileId>:comments` for comments. */
export const commentsDocName = (fileId: string): string => `${fileId}:comments`;

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  color: string;
}

export interface CurrentUser extends PublicUser {
  email: string | null;
  admin: boolean;
}

export interface AdminUser extends CurrentUser {
  createdAt: number;
  disabled: boolean;
  /** When they last signed in, if they still have a session. */
  lastSignIn: number | null;
  files: number;
  /** Bytes used by their files, version history and uploaded images. */
  storage: number;
}

export interface FileMeta {
  id: string;
  type: FileType;
  title: string;
  icon: string | null;
  ownerId: string;
  ownerName: string;
  workspaceId: string | null;
  parentId: string | null;
  position: number;
  language: string | null;
  componentType: ComponentType | null;
  linkAccess: LinkAccess;
  createdAt: number;
  updatedAt: number;
  updatedByName: string | null;
  trashedAt: number | null;
  starred: boolean;
  role: Role;
}

export interface FileDetails {
  file: FileMeta;
  /** For pages: the containing workspace. */
  workspace: FileMeta | null;
}

export interface Member {
  user: PublicUser;
  role: MemberRole;
}

export interface SharingInfo {
  owner: PublicUser;
  linkAccess: LinkAccess;
  members: Member[];
  /** The file whose permissions apply (pages inherit from their workspace). */
  rootId: string;
}

export interface VersionMeta {
  id: string;
  name: string | null;
  auto: boolean;
  createdAt: number;
  createdByName: string | null;
}

export interface SearchResult extends FileMeta {
  snippet: string | null;
  /** For a component: a page that shows it. */
  page?: Pick<FileMeta, 'id' | 'type' | 'title' | 'workspaceId'>;
}

/** A Loop component's content as saved with a version of a page. */
export interface VersionComponent {
  id: string;
  type: ComponentType;
  title: string;
  /** Yjs state, base64 encoded. */
  state: string;
}

/** Stateless messages broadcast by the server over a collaboration document. */
export type StatelessMessage =
  | { type: 'meta'; file: Partial<FileMeta> & { id: string } }
  | { type: 'tree' }
  /** The file was trashed, restored or deleted, or its sharing changed: clients re-check it. */
  | { type: 'access' };

// ---------------------------------------------------------------- AI assistant

export type AiProviderId = 'openai' | 'anthropic' | 'gemini' | 'm365';
export const AI_PROVIDERS: readonly AiProviderId[] = ['openai', 'anthropic', 'gemini', 'm365'];
export const AI_PROVIDER_NAMES: Record<AiProviderId, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
  gemini: 'Google Gemini',
  m365: 'Microsoft 365 Copilot',
};

/**
 * What the assistant does with the text: write new text (create), answer about it (read) or rewrite it
 * (update). `edit` rewrites it following the user's own instruction, which can also remove parts of it.
 */
export type AiAction =
  | 'write'
  | 'continue'
  | 'summarize'
  | 'ask'
  | 'improve'
  | 'fix'
  | 'shorten'
  | 'expand'
  | 'translate'
  | 'edit';
export const AI_ACTIONS: readonly AiAction[] = ['write', 'continue', 'summarize', 'ask', 'improve', 'fix', 'shorten', 'expand', 'translate', 'edit'];
/** Actions that need an instruction from the user (the topic, question, language or change). */
export const AI_PROMPT_ACTIONS: readonly AiAction[] = ['write', 'ask', 'translate', 'edit'];
/** Actions that need some text to work on. */
export const AI_TEXT_ACTIONS: readonly AiAction[] = ['continue', 'summarize', 'improve', 'fix', 'shorten', 'expand', 'translate', 'edit'];
/** Longest text and instruction the server accepts, in characters. */
export const AI_MAX_TEXT = 100_000;
export const AI_MAX_PROMPT = 2_000;

export interface AiProviderInfo {
  id: AiProviderId;
  name: string;
  model: string;
}

export interface AiRequest {
  provider: AiProviderId;
  action: AiAction;
  /** The selected text, or the whole document. */
  text?: string;
  prompt?: string;
}
