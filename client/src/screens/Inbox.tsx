import { useEffect, useLayoutEffect, useState, useRef, memo, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api/client';
import { Avatar } from '../components/Avatar';
import BrandMark from '../components/BrandMark';
import { getCachedAvatar, subscribeAvatarUpdates, bufferToDataUrl } from '../lib/avatarCache';
import { translateText, getTargetLanguage } from '../lib/translation';
import { deleteSession, loadSession } from '../lib/secureStorage';
import { destroyTelegramClient, getActiveTelegramClient, reconnect as reconnectTelegramClient } from '../lib/telegram';
import { storeMediaDataUrl } from '../lib/mediaStore';
import { registerNotificationClickHandler, notifyNewMessage, sendTestNotification, forceTestNotification } from '../lib/notifications';
import { useVirtualRows } from '../lib/useVirtualRows';
import {
  cacheChats as cacheChatsToDb,
  cacheChatsUpsert,
  loadCachedChats,
  searchCachedChatIds,
  cacheMessages as cacheMessagesToDb,
  loadCachedMessages,
  chatCacheKey,
  cacheTransferSet,
  cacheTransferGet,
  cacheTransferList,
  cacheTransferListDirty,
  cacheTransferMarkSynced,
  cacheChatsMarkDirty,
  cacheRepeatedSet,
  cacheRepeatedList,
  cacheRepeatedClear,
  syncQueueEnqueue,
  syncQueueList,
  syncQueueMarkDone,
  syncQueueMarkFailed,
  syncQueueCount,
  kvGet,
  kvSet,
} from '../lib/localDb';
import {
  getLiveClient,
  fetchLiveTelegramChats,
  fetchLiveTelegramMessages,
  sendLiveTelegramMessage,
  sendLiveTelegramTemplate,
  sendTelegramFilesRaw,
  subscribeLiveTelegramUpdates,
  chatMatchesPeer,
  buildLiveChatFromPeer,
  isSlowConnection,

  mirrorLiveChatToCRM,
  flushMirrorQueue,
  containsTmeLink,
  searchChatForTmeLink,
  extractMessageSender,
  resolveMessageSenderName,
  detectIsGroupEntity,
  LiveChat,
  LiveMessage,
  LiveStatus,
} from '../lib/telegramLiveService';
import { TelegramClient } from 'telegram';
import {
  MenuIcon,
  ChevronLeftIcon,
  SearchIcon,
  CloseIcon,
  CheckCheckIcon,
  SendIcon,
  PaperclipIcon,
  PhotoIcon,
  ArchiveIcon,
  UnarchiveIcon,
  NotesIcon,
  PhoneIcon,
  BuildingIcon,
  LightningIcon,
  AlertTriangleIcon,
  TrashIcon,
  RepeatIcon,
  RefreshIcon,
  ResetIcon,
  ChevronRightIcon,
  PlusIcon,
  UsersIcon,
  DownloadIcon,
} from '../components/Icons';

// Telegram dialog page size. Large enough to show every real conversation in
// one pass; archived dialogs are fetched separately and best-effort.
const TELEGRAM_DIALOG_LIMIT = 500;

function formatTelegramTime(dateStr?: string) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  if (isToday) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** Compact "just now / 2 min ago" label for sync timestamps. */
function formatAgo(ts: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (seconds < 15) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}

const CHAT_CACHE_KEY = 'realtydesk_chats_cache_v1';

/** Instant local-first chat list so the inbox paints before any network call. */
function readCachedChats(): any[] {
  try {
    const raw = localStorage.getItem(CHAT_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeCachedChats(chats: any[]): void {
  try {
    const light = chats.slice(0, 200).map((chat: any) => {
      const { entity, inputEntity, ...rest } = chat;
      const contactId = rest.contactId
        ? {
            ...rest.contactId,
            // Base64 avatars are already cached separately; don't duplicate them.
            avatarUrl:
              typeof rest.contactId.avatarUrl === 'string' &&
              rest.contactId.avatarUrl.startsWith('data:')
                ? undefined
                : rest.contactId.avatarUrl,
          }
        : rest.contactId;
      return { ...rest, contactId };
    });
    localStorage.setItem(CHAT_CACHE_KEY, JSON.stringify(light));
  } catch {}
}

function ChatSkeletons({ count = 8 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: count }).map((_, i) => (
        <li key={i} className="chat-skeleton-item">
          <div className="chat-skeleton-avatar skeleton-shimmer" />
          <div className="chat-skeleton-content">
            <div className="chat-skeleton-top">
              <div
                className="chat-skeleton-name skeleton-shimmer"
                style={{ width: `${38 + (i % 4) * 12}%` }}
              />
              <div className="chat-skeleton-time skeleton-shimmer" />
            </div>
            <div className="chat-skeleton-bottom">
              <div
                className="chat-skeleton-preview skeleton-shimmer"
                style={{ width: `${55 + (i % 3) * 15}%` }}
              />
            </div>
          </div>
        </li>
      ))}
    </>
  );
}

function MessageSkeletons({ count = 6 }: { count?: number }) {
  return (
    <div className="thread-skeleton-container">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className={`message-skeleton-bubble ${i % 2 === 0 ? 'in' : 'out'}`}>
          <div
            className="message-skeleton-line skeleton-shimmer"
            style={{ width: `${60 + (i % 3) * 18}%` }}
          />
          {i % 2 !== 0 && (
            <div
              className="message-skeleton-line skeleton-shimmer"
              style={{ width: `${35 + (i % 2) * 20}%` }}
            />
          )}
        </div>
      ))}
    </div>
  );
}

function ContactNotesDrawer({
  contactId,
  contactInfo,
  onClose,
  notify,
}: {
  contactId?: string;
  contactInfo?: any;
  onClose: () => void;
  notify: (message: string, kind?: 'error' | 'success') => void;
}) {
  const [notes, setNotes] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [newNote, setNewNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!contactId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    api
      .contactNotes(contactId)
      .then((res: { notes: any[] }) => setNotes(res.notes || []))
      .catch((err: any) => console.warn('Could not load notes:', err))
      .finally(() => setLoading(false));
  }, [contactId]);

  async function handleAddNote(e: React.FormEvent) {
    e.preventDefault();
    if (!newNote.trim() || !contactId) return;
    setSubmitting(true);
    try {
      const res = await api.addContactNote(contactId, newNote.trim());
      setNotes((prev) => [res.note, ...prev]);
      setNewNote('');
      notify('Note saved', 'success');
    } catch (err: any) {
      // Offline-first: queue and keep an optimistic note.
      syncQueueEnqueue('note', contactId, 'create', { text: newNote.trim() }).catch(() => {});
      const tempNote = { _id: `offline-${Date.now()}`, text: newNote.trim(), createdAt: new Date().toISOString(), pending: true };
      setNotes((prev) => [tempNote, ...prev]);
      setNewNote('');
      notify('Saved offline - will sync when connected', 'success');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="notes-drawer-backdrop" onClick={onClose}>
      <div className="notes-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="notes-drawer-header">
          <div>
            <h3>Lead Dossier & Notes</h3>
            <span>
              {contactInfo?.savedName || contactInfo?.displayName || 'Lead Notes'}
            </span>
          </div>
          <button className="icon-btn" onClick={onClose} title="Close Notes" aria-label="Close Lead Dossier & Notes">
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="notes-drawer-body">
          <form onSubmit={handleAddNote} className="note-form">
            <textarea
              rows={3}
              placeholder="Record lead budget, property criteria, timeline, or call notes…"
              value={newNote}
              onChange={(e) => setNewNote(e.target.value)}
              disabled={submitting}
            />
            <button type="submit" className="primary-btn small-btn" disabled={submitting || !newNote.trim()}>
              {submitting ? 'Saving…' : 'Add Note'}
            </button>
          </form>

          <div className="notes-list">
            {loading ? (
              <p className="loading-notes">Loading CRM notes…</p>
            ) : notes.length === 0 ? (
              <p className="empty-notes">No CRM notes recorded yet.</p>
            ) : (
              notes.map((n) => (
                <div key={n._id} className="note-card">
                  <p className="note-text">{n.text}</p>
                  <div className="note-meta">
                    <span className="note-author">{n.authorId?.displayName || 'Agent'}</span>
                    <span className="note-date">{new Date(n.createdAt).toLocaleDateString()}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function getChatDisplayName(chat: any): string {
  if (!chat) return 'Telegram Contact';
  if (chat.contactId?.savedName?.trim()) return chat.contactId.savedName.trim();
  const first = chat.contactId?.firstName?.trim();
  const last = chat.contactId?.lastName?.trim();
  const fullName = [first, last].filter(Boolean).join(' ');
  if (fullName) return fullName;
  if (chat.contactId?.displayName?.trim() && !chat.contactId.displayName.startsWith('@')) {
    return chat.contactId.displayName.trim();
  }
  if (chat.title?.trim() && !chat.title.startsWith('@')) return chat.title.trim();
  if (chat.contactName?.trim() && !chat.contactName.startsWith('@')) return chat.contactName.trim();
  if (chat.contactId?.phoneNumber?.trim()) return chat.contactId.phoneNumber.trim();
  if (chat.contactId?.username?.trim()) return `@${chat.contactId.username.replace(/^@/, '')}`;
  return chat.title || 'Telegram User';
}

function isGroupChat(chat: any): boolean {
  if (!chat) return false;
  if (typeof chat.isGroup === 'boolean') return chat.isGroup;
  if (chat.entity) return detectIsGroupEntity(chat.entity);
  const ext = String(chat.externalChatId || '');
  return ext.startsWith('-') && !chat.isChannel && !chat.entity?.broadcast;
}

function getSenderColorIndex(identifier: string): number {
  let hash = 0;
  for (let i = 0; i < identifier.length; i++) {
    hash = (hash * 31 + identifier.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 8;
}

function getMessageSenderLabel(msg: any, chat: any): string {
  if (!msg) return 'Replied message';
  if (msg.direction === 'out') return 'You';
  if (msg.senderName?.trim()) return msg.senderName.trim();
  if (isGroupChat(chat)) {
    const groupId = String(chat?.entity?.id || chat?.externalChatId || '');
    if (msg.senderId && groupId && String(msg.senderId) === groupId) {
      return getChatDisplayName(chat);
    }
    return 'Member';
  }
  return getChatDisplayName(chat);
}

function getChatAccountId(chat: any): string {
  return String(chat?.telegramAccountId?._id || chat?.telegramAccountId || '');
}

function getChatKey(chat: any): string {
  return `${getChatAccountId(chat)}_${String(chat?.externalChatId || chat?._id || '')}`;
}

/**
 * Stable identity used by the daily counters. Telegram's user/chat id survives
 * the live -> DB merge (where `_id` appears and `externalChatId` may change
 * shape), so one client always maps to one key and is never counted twice.
 */
function getClientStatKey(chat: any): string {
  const contact = chat?.contactId;
  const telegramUserId = contact?.telegramUserId;
  if (telegramUserId) return `tg:${String(telegramUserId)}`;
  if (contact?._id) return `contact:${String(contact._id)}`;
  const external = chat?.externalChatId;
  if (external) return `chat:${getChatAccountId(chat)}:${String(external)}`;
  if (chat?._id) return `id:${String(chat._id)}`;
  return '';
}

type DailyStatEntry = { count: number; names: string[]; ids: string[] };

const DAILY_INCOMING_KEY = 'rd_daily_incoming';
const DAILY_ARCHIVED_KEY = 'rd_daily_archived';
const DAILY_TRANSFERRED_KEY = 'rd_daily_transferred';
const KNOWN_CLIENT_IDS_KEY = 'rd_known_client_ids';
const STATS_VERSION_KEY = 'rd_stats_version';
const STATS_VERSION = '2';

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

// Known-client ids are kept in memory and persisted lazily. Parsing/serializing
// thousands of ids on every live message caused avoidable main-thread work.
let knownClientIdsCache: Set<string> | null = null;
let knownClientIdsWriteTimer: ReturnType<typeof setTimeout> | undefined;

function getKnownClientIds(): Set<string> {
  if (knownClientIdsCache) return knownClientIdsCache;
  try {
    const raw = localStorage.getItem(KNOWN_CLIENT_IDS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    knownClientIdsCache = new Set(
      Array.isArray(parsed)
        ? parsed.filter((n: any) => typeof n === 'string' && n.trim())
        : []
    );
  } catch {
    knownClientIdsCache = new Set();
  }
  return knownClientIdsCache;
}

function scheduleKnownClientIdsFlush(): void {
  if (knownClientIdsWriteTimer) clearTimeout(knownClientIdsWriteTimer);
  knownClientIdsWriteTimer = setTimeout(() => {
    knownClientIdsWriteTimer = undefined;
    try {
      localStorage.setItem(
        KNOWN_CLIENT_IDS_KEY,
        JSON.stringify(Array.from(getKnownClientIds()).slice(0, 5000))
      );
    } catch {}
  }, 2000);
}

export function flushKnownClientIds(): void {
  if (!knownClientIdsCache) return;
  if (knownClientIdsWriteTimer) {
    clearTimeout(knownClientIdsWriteTimer);
    knownClientIdsWriteTimer = undefined;
  }
  try {
    localStorage.setItem(
      KNOWN_CLIENT_IDS_KEY,
      JSON.stringify(Array.from(knownClientIdsCache).slice(0, 5000))
    );
  } catch {}
}

/**
 * Marks every client already present in the inbox as "known" without touching
 * any counter. This is what stops existing/repeat clients from being counted
 * as new when they send their next live message.
 */
function seedKnownClients(chats: any[]): void {
  if (!Array.isArray(chats) || chats.length === 0) return;
  const known = getKnownClientIds();
  let changed = false;
  for (const chat of chats) {
    const key = getClientStatKey(chat);
    if (key && !known.has(key)) {
      known.add(key);
      changed = true;
    }
  }
  if (changed) scheduleKnownClientIdsFlush();
}

function readDailyStatEntry(key: string): DailyStatEntry {
  const empty: DailyStatEntry = { count: 0, names: [], ids: [] };
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (parsed?.date !== todayKey()) return empty;
    return {
      count: typeof parsed.count === 'number' ? parsed.count : 0,
      names: Array.isArray(parsed.names)
        ? parsed.names.filter((n: any) => typeof n === 'string' && n.trim()).slice(0, 50)
        : [],
      ids: Array.isArray(parsed.ids)
        ? parsed.ids.filter((n: any) => typeof n === 'string' && n.trim()).slice(0, 200)
        : [],
    };
  } catch {
    return empty;
  }
}

function writeDailyStatEntry(key: string, entry: DailyStatEntry): void {
  try {
    localStorage.setItem(key, JSON.stringify({ date: todayKey(), ...entry }));
  } catch {}
}

// On narrow screens the thread overlays the list, so we must not auto-open a
// conversation on load — the user should land on the conversation list instead.
function isNarrowViewport(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches;
}

/**
 * Merges live MTProto dialogs with CRM DB chats. A chat is only matched inside
 * the same Telegram account, so the same contact appearing in two accounts is
 * never collapsed into the wrong account's conversation.
 */
function mergeLiveAndDbChats(liveChats: any[], dbChats: any[]): any[] {
  const enriched = liveChats.map((liveChat) => {
    const match = dbChats.find((m: any) => {
      if (getChatAccountId(m) !== getChatAccountId(liveChat)) return false;
      return (
        m.externalChatId === liveChat.externalChatId ||
        (m.contactId?.telegramUserId &&
          liveChat.contactId?.telegramUserId &&
          String(m.contactId.telegramUserId) === String(liveChat.contactId.telegramUserId)) ||
        (m.contactId?.phoneNumber &&
          liveChat.contactId?.phoneNumber &&
          m.contactId.phoneNumber === liveChat.contactId.phoneNumber)
      );
    });

    if (match) {
      return {
        ...liveChat,
        _id: match._id || liveChat._id,
        isGroup: liveChat.isGroup ?? match.isGroup,
        isChannel: liveChat.isChannel ?? (match as any).isChannel,
        lastMessageDirection: liveChat.lastMessageDirection || match.lastMessageDirection,
        lastMessageSenderName: liveChat.lastMessageSenderName || match.lastMessageSenderName,
        isArchived: Boolean(match.isArchived !== undefined ? match.isArchived : liveChat.isArchived),
        isTransferred: Boolean(
          match.isTransferred ||
            liveChat.isTransferred ||
            containsTmeLink(liveChat.lastMessagePreview) ||
            isEverTransferred(match._id) ||
            isEverTransferred(match.externalChatId) ||
            isEverTransferred(liveChat.externalChatId)
        ),
        agentId: match.agentId || liveChat.agentId,
        telegramAccountId: liveChat.telegramAccountId || match.telegramAccountId,
        contactId: {
          ...liveChat.contactId,
          _id: match.contactId?._id || liveChat.contactId?._id,
          // Prefer the DB-stored saved name (incl. auto-save preset) when present,
          // since live chats only know the Telegram address-book name.
          savedName: match.contactId?.savedName || liveChat.contactId?.savedName,
          firstName: match.contactId?.firstName || liveChat.contactId?.firstName,
          lastName: match.contactId?.lastName || liveChat.contactId?.lastName,
          displayName: match.contactId?.displayName || liveChat.contactId?.displayName,
          username: match.contactId?.username || liveChat.contactId?.username,
          phoneNumber: match.contactId?.phoneNumber || liveChat.contactId?.phoneNumber,
          duplicateFlag: match.contactId?.duplicateFlag ?? liveChat.contactId?.duplicateFlag,
          linkedAgents: match.contactId?.linkedAgents || (liveChat.contactId as any)?.linkedAgents,
          linkedAccounts: match.contactId?.linkedAccounts || (liveChat.contactId as any)?.linkedAccounts,
        },
      };
    }
    return liveChat;
  });

  const seen = new Set(enriched.map(getChatKey));
  const combined = [...enriched];
  for (const c of dbChats) {
    const key = getChatKey(c);
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(c);
    }
  }
  return combined.length > 0 ? combined : dbChats;
}

function chatSortTime(chat: any): number {
  const t = chat?.lastMessageAt ? new Date(chat.lastMessageAt).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

function sortChatsByRecent(chats: any[]): any[] {
  return [...chats].sort((a, b) => chatSortTime(b) - chatSortTime(a));
}

function dedupeChatsByKey(chats: any[]): any[] {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const chat of chats) {
    const key = getChatKey(chat);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(chat);
  }
  return out;
}

/**
 * Merge a single incoming chat into an existing chat row, preserving fresher
 * live data and CRM fields. Used by both full and delta list merges.
 */
function mergeChat(old: any, inc: any, selectedChatId?: string | null): any {
  const incTs = chatSortTime(inc);
  const oldTs = chatSortTime(old);
  const oldIsNewer = oldTs > incTs + 1000;
  const selected = Boolean(
    selectedChatId &&
      (inc._id === selectedChatId ||
        inc.externalChatId === selectedChatId ||
        old._id === selectedChatId ||
        old.externalChatId === selectedChatId)
  );

  const base: any = {
    ...old,
    ...inc,
    entity: inc.entity || old.entity,
    inputEntity: inc.inputEntity || old.inputEntity,
    telegramAccountId: inc.telegramAccountId || old.telegramAccountId,
    telegramAccount: inc.telegramAccount || old.telegramAccount,
    isGroup: inc.isGroup ?? old.isGroup,
    isChannel: inc.isChannel ?? old.isChannel,
    lastMessageDirection: inc.lastMessageDirection || old.lastMessageDirection,
    lastMessageSenderName: inc.lastMessageSenderName ?? old.lastMessageSenderName,
    contactId: {
      ...(old.contactId || {}),
      ...(inc.contactId || {}),
      avatarUrl: inc.contactId?.avatarUrl || old.contactId?.avatarUrl,
      savedName: inc.contactId?.savedName || old.contactId?.savedName,
      displayName: inc.contactId?.displayName || old.contactId?.displayName,
      firstName: inc.contactId?.firstName || old.contactId?.firstName,
      lastName: inc.contactId?.lastName || old.contactId?.lastName,
      username: inc.contactId?.username || old.contactId?.username,
      phoneNumber: inc.contactId?.phoneNumber || old.contactId?.phoneNumber,
    },
  };

  if (oldIsNewer) {
    base.lastMessageAt = old.lastMessageAt;
    base.lastMessagePreview = old.lastMessagePreview ?? inc.lastMessagePreview;
    base.lastMessageDirection = old.lastMessageDirection || inc.lastMessageDirection;
    base.lastMessageSenderName = old.lastMessageSenderName ?? inc.lastMessageSenderName;
    base.unreadCount = selected ? 0 : Math.max(Number(old.unreadCount || 0), Number(inc.unreadCount || 0));
  } else {
    base.lastMessageAt = inc.lastMessageAt || old.lastMessageAt;
    base.lastMessagePreview = inc.lastMessagePreview ?? old.lastMessagePreview;
    base.lastMessageDirection = inc.lastMessageDirection || old.lastMessageDirection;
    base.lastMessageSenderName =
      inc.lastMessageDirection === 'out'
        ? undefined
        : (inc.lastMessageSenderName ?? old.lastMessageSenderName);
    base.unreadCount = selected ? 0 : Number(inc.unreadCount ?? old.unreadCount ?? 0);
  }

  if (selected) base.unreadCount = 0;
  return base;
}

/**
 * Upsert a fetched list into the current list without ever wiping rows.
 *
 * Every source (server snapshot, MTProto dialogs, cached list) can come back
 * partial or empty on a slow connection — Telegram can time out, a page can be
 * truncated, or one of several accounts can be offline. A previous version
 * rebuilt the list from `incoming` only, so a single partial response made the
 * whole inbox disappear right after loading. We now start from `prev` and merge
 * incoming rows on top, so a bad/short fetch can only add or refresh chats,
 * never delete them.
 */
function mergeChatLists(
  prev: any[],
  incoming: any[],
  selectedChatId?: string | null,
  _keepKeys?: Set<string>
): any[] {
  const merged = [...prev];
  const index = new Map<string, number>();
  merged.forEach((c, i) => {
    const key = getChatKey(c);
    if (key) index.set(key, i);
  });

  for (const inc of incoming) {
    const key = getChatKey(inc);
    const idx = key ? index.get(key) : undefined;
    if (idx === undefined) {
      const selected = Boolean(
        selectedChatId && (inc._id === selectedChatId || inc.externalChatId === selectedChatId)
      );
      merged.push(selected ? { ...inc, unreadCount: 0 } : inc);
      if (key) index.set(key, merged.length - 1);
    } else {
      merged[idx] = mergeChat(merged[idx], inc, selectedChatId);
    }
  }

  return sortChatsByRecent(dedupeChatsByKey(merged));
}

/**
 * Delta merge: upsert incoming chats into the previous list without dropping
 * chats that are absent from the (partial) server response.
 */
function mergeDeltaChatLists(prev: any[], incoming: any[], selectedChatId?: string | null): any[] {
  const merged = [...prev];
  for (const inc of incoming) {
    const key = getChatKey(inc);
    const idx = merged.findIndex((c) => getChatKey(c) === key);
    if (idx >= 0) {
      merged[idx] = mergeChat(merged[idx], inc, selectedChatId);
    } else {
      const selected = Boolean(selectedChatId && (inc._id === selectedChatId || inc.externalChatId === selectedChatId));
      merged.push(selected ? { ...inc, unreadCount: 0 } : inc);
    }
  }
  return sortChatsByRecent(dedupeChatsByKey(merged));
}

type DraftAttachment = { file: File; dataUrl: string };
type DraftEntry = { text: string; attachments: DraftAttachment[] };

/**
 * Per-conversation unsent drafts. ChatThread remounts when the selected chat
 * changes, so drafts are kept here (keyed by the stable external chat id) to
 * survive navigation instead of being silently destroyed.
 */
const draftStore = new Map<string, DraftEntry>();

/**
 * In-memory message cache per conversation so switching chats renders
 * immediately like Telegram Desktop while refreshing in the background.
 */
const threadMessageCache = new Map<
  string,
  { messages: any[]; hasMore: boolean; oldestId?: number; total?: number }
>();

function RepeatedIndicator({
  collisionInfo,
  size = 'sm',
}: {
  collisionInfo?: string;
  size?: 'sm' | 'md';
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; placement: 'below' | 'above' } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number | undefined>(undefined);

  const accounts = useMemo(() => {
    if (!collisionInfo) return [];
    return collisionInfo.split(' & ').map((s) => s.trim()).filter(Boolean);
  }, [collisionInfo]);

  // The popover is portaled to <body> and positioned with fixed coordinates so it
  // is never clipped by the scrolling chat list or `content-visibility` containment.
  const updatePosition = useCallback(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const width = popRef.current?.offsetWidth || 275;
    const height = popRef.current?.offsetHeight || 170;
    const margin = 8;
    const left = Math.max(margin, Math.min(rect.left - 8, window.innerWidth - width - margin));
    let placement: 'below' | 'above' = 'below';
    // Overlap the pill slightly: the popover is portaled to <body> and is NOT
    // inside the wrap, so a positive gap leaves a dead zone between the pill
    // and the card where the wrap has already left (its mouseleave starts the
    // close timer) but the card hasn't been entered yet.
    let top = rect.bottom - 2;
    if (top + height > window.innerHeight - margin && rect.top - height + 2 > margin) {
      placement = 'above';
      top = rect.top - height + 2;
    }
    setPos({ top, left, placement });
  }, []);

  useLayoutEffect(() => {
    if (isOpen) updatePosition();
  }, [isOpen, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;
    const handler = () => updatePosition();
    window.addEventListener('scroll', handler, true);
    window.addEventListener('resize', handler);
    return () => {
      window.removeEventListener('scroll', handler, true);
      window.removeEventListener('resize', handler);
    };
  }, [isOpen, updatePosition]);

  useEffect(() => {
    if (!isPinned) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setIsPinned(false);
      setIsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsPinned(false);
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [isPinned]);

  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  const open = () => {
    window.clearTimeout(hideTimer.current);
    setIsOpen(true);
  };
  const scheduleClose = () => {
    if (isPinned) return;
    window.clearTimeout(hideTimer.current);
    // Generous delay so moving from the pill into the card doesn't close it
    // while the pointer is still travelling to the (overlapping) card.
    hideTimer.current = window.setTimeout(() => setIsOpen(false), 300);
  };
  const togglePin = (e: { stopPropagation: () => void }) => {
    e.stopPropagation();
    window.clearTimeout(hideTimer.current);
    setIsPinned((prev) => {
      const next = !prev;
      setIsOpen(next);
      return next;
    });
  };

  return (
    <div
      ref={wrapRef}
      className={`repeated-indicator-wrap size-${size} ${isOpen ? 'hovered' : ''}`}
      onMouseEnter={open}
      onMouseLeave={scheduleClose}
    >
      <button
        type="button"
        className="repeated-icon-pill"
        title="Repeated lead — click or hover for details"
        onClick={togglePin}
      >
        <RepeatIcon size={size === 'md' ? 13 : 11} className="repeated-svg-icon" />
      </button>

      {isOpen &&
        createPortal(
          <div
            ref={popRef}
            className={`repeated-detail-popover placement-${pos?.placement || 'below'}`}
            style={
              pos
                ? { position: 'fixed', top: pos.top, left: pos.left }
                : { position: 'fixed', top: -9999, left: -9999 }
            }
            onMouseEnter={() => window.clearTimeout(hideTimer.current)}
            onMouseLeave={scheduleClose}
            onClick={(e) => e.stopPropagation()}
            role="tooltip"
          >
            <div className="popover-arrow" />
            <div className="popover-header">
              <div className="popover-badge">
                <RepeatIcon size={12} />
                <span>Repeated Lead</span>
              </div>
              <span className="popover-count">{accounts.length || 2} accounts</span>
            </div>

            <p className="popover-desc">
              Same client active across multiple Telegram accounts:
            </p>

            <div className="popover-accounts-list">
              {accounts.map((acc, i) => (
                <div key={i} className="popover-account-item">
                  <span className="popover-account-dot" />
                  <span className="popover-account-name">{acc}</span>
                </div>
              ))}
            </div>

            <div className="popover-footer">
              <span>Archived chats are excluded • Coordinate replies internally</span>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}

const ChatItem = memo(function ChatItem({
  chat,
  isSelected,
  isRepeated,
  collisionInfo,
  scope,
  onSelect,
}: {
  chat: any;
  isSelected: boolean;
  isRepeated?: boolean;
  collisionInfo?: string;
  scope: 'mine' | 'all';
  onSelect: (id: string) => void;
}) {
  const contactName = getChatDisplayName(chat);
  const isGroup = isGroupChat(chat);
  const isBlocked = Boolean(chat.isBlocked || chat.contactId?.isBlocked);

  const avatarUrl =
    chat.contactId?.avatarUrl ||
    getCachedAvatar(chat.externalChatId || chat.contactId?.telegramUserId);

  return (
    <li
      className={`chat-item ${isSelected ? 'selected' : ''} ${isBlocked ? 'is-blocked-chat' : ''} ${
        chat.unreadCount > 0 ? 'is-unread' : ''
      }`}
      onClick={() => onSelect(chat._id || chat.externalChatId)}
      role="button"
      tabIndex={0}
      aria-label="Open conversation"
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(chat._id || chat.externalChatId);
        }
      }}
    >
      <div className="chat-avatar-wrap">
        <Avatar
          name={contactName}
          id={chat.externalChatId || chat.contactId?.telegramUserId}
          photoUrl={avatarUrl}
          size={46}
        />
      </div>
      <div className="chat-main-wrap">
        <div className="chat-row-top">
          <div className="contact-title-group">
            {isGroup && (
              <span className="group-chat-icon" title="Group chat" aria-hidden="true">
                <UsersIcon size={13} />
              </span>
            )}
            <span className="contact-name">{contactName}</span>
            {isRepeated && !chat.isArchived && (
              <RepeatedIndicator collisionInfo={collisionInfo} />
            )}
          </div>
          {chat.lastMessageAt && (
            <span className="chat-time">
              {formatTelegramTime(chat.lastMessageAt)}
            </span>
          )}
        </div>

        <div className="chat-row-bottom">
          <p className="chat-preview">
            {(() => {
              const draftKey = String(chat.externalChatId || chat._id || '');
              const draft = draftStore.get(draftKey);
              if (draft?.text?.trim()) {
                return <><span className="chat-preview-draft">Draft: </span>{draft.text.trim()}</>;
              }
              const raw = String(chat.lastMessagePreview || '');
              const prefix =
                chat.lastMessageDirection === 'out' ? (
                  <span className="chat-preview-prefix">You: </span>
                ) : isGroup && chat.lastMessageSenderName ? (
                  <span className="chat-preview-prefix">{chat.lastMessageSenderName}: </span>
                ) : null;
              const mediaLabel =
                raw === '[Photo]' || raw.startsWith('data:image') ? 'Photo'
                : raw === '[Video]' ? 'Video'
                : raw === '[Voice]' || raw === '[Voice message]' ? 'Voice message'
                : raw === '[Audio]' ? 'Audio'
                : raw === '[GIF]' ? 'GIF'
                : raw === '[Sticker]' ? 'Sticker'
                : raw === '[File]' || raw === '[Document]' ? 'File'
                : raw === '[Media]' ? 'Media'
                : null;
              if (mediaLabel) {
                return <span className="chat-preview-media">{prefix}<PhotoIcon size={13} /> {mediaLabel}</span>;
              }
              return raw ? <>{prefix}{raw}</> : 'No messages yet';
            })()}
          </p>
          <div className="chat-row-badges">
            {isBlocked && (
              <span className="blocked-tag" title="Blocked Contact">
                Blocked
              </span>
            )}
            {scope === 'all' && chat.agentId?.displayName && (
              <span className="agent-tag">{chat.agentId.displayName}</span>
            )}
            {chat.isArchived && (
              <span className="archived-tag" title="Archived">
                <ArchiveIcon size={10} style={{ marginRight: '3px' }} />
                Archived
              </span>
            )}
            {chat.unreadCount > 0 && <span className="unread-count">{chat.unreadCount}</span>}
          </div>
        </div>
      </div>
    </li>
  );
});

type Filter = 'all' | 'unread' | 'mine' | 'repeated' | 'transferred' | 'blocked' | 'archived';
type Props = {
  role: 'agent' | 'owner';
  onAddTelegram?: () => void;
};

const TRANSFERRED_IDS_KEY = 'rd_transferred_ids';

// Parsed once and reused. Reading + JSON-parsing localStorage for every chat on
// every render was a measurable main-thread cost on large inboxes.
let transferredIdsCache: Set<string> | null = null;

function getTransferredIds(): Set<string> {
  if (transferredIdsCache) return transferredIdsCache;
  try {
    const raw = localStorage.getItem(TRANSFERRED_IDS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    transferredIdsCache = new Set(
      Array.isArray(arr) ? arr.map((n: any) => String(n)) : []
    );
  } catch {
    transferredIdsCache = new Set();
  }
  return transferredIdsCache;
}

function markTransferredSticky(id: string | number | undefined | null) {
  if (id === undefined || id === null || id === '') return;
  try {
    const set = getTransferredIds();
    const key = String(id);
    if (set.has(key)) return;
    set.add(key);
    // SQL is the durable store; localStorage mirror removed.
  } catch {}
}

function isEverTransferred(id: string | number | undefined | null): boolean {
  if (id === undefined || id === null || id === '') return false;
  return getTransferredIds().has(String(id));
}

export default function Inbox({ role, onAddTelegram }: Props) {
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  // Chat keys matched by SQLite FTS5 over cached chats + message bodies.
  const [ftsChatIds, setFtsChatIds] = useState<Set<string>>(() => new Set());
  const [chats, setChats] = useState<any[]>(readCachedChats);
  const [loadingChats, setLoadingChats] = useState(() => chats.length === 0);
  const [scope, setScope] = useState<'mine' | 'all'>(role === 'owner' ? 'all' : 'mine');
  const [selectedChatId, setSelectedChatId] = useState<string | null>(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 900) return null;
    const first = chats[0];
    return first ? first._id || first.externalChatId : null;
  });
  const [showNotes, setShowNotes] = useState(false);
  const [templates, setTemplates] = useState<any[]>([]);
  const [showTemplates, setShowTemplates] = useState(false);
  const [newTemplateTitle, setNewTemplateTitle] = useState('');
  const [newTemplateBody, setNewTemplateBody] = useState('');
  const [newTemplateFiles, setNewTemplateFiles] = useState<File[]>([]);
  const [showCreateTemplate, setShowCreateTemplate] = useState(false);
  const [creatingTemplate, setCreatingTemplate] = useState(false);
  const [telegramAccounts, setTelegramAccounts] = useState<any[]>([]);
  const [, setAllOrgAccounts] = useState<any[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Daily stats panel (toggleable) — counts new clients/archived/transferred for today.
  const [dailyStatsOpen, setDailyStatsOpen] = useState(() => {
    try { return localStorage.getItem('rd_daily_stats_open') === '1'; } catch { return false; }
  });
  const [dailyStats, setDailyStats] = useState<Record<'incoming' | 'archived' | 'transferred', DailyStatEntry>>({
    incoming: { count: 0, names: [], ids: [] },
    archived: { count: 0, names: [], ids: [] },
    transferred: { count: 0, names: [], ids: [] },
  });

  const readDailyStat = useCallback((key: string): DailyStatEntry => readDailyStatEntry(key), []);

  const refreshDailyStats = useCallback(() => {
    setDailyStats({
      incoming: readDailyStat(DAILY_INCOMING_KEY),
      archived: readDailyStat(DAILY_ARCHIVED_KEY),
      transferred: readDailyStat(DAILY_TRANSFERRED_KEY),
    });
  }, [readDailyStat]);

  const resetDailyStats = useCallback(() => {
    if (!window.confirm("Reset today's counters?")) return;
    try {
      localStorage.removeItem(DAILY_INCOMING_KEY);
      localStorage.removeItem(DAILY_ARCHIVED_KEY);
      localStorage.removeItem(DAILY_TRANSFERRED_KEY);
    } catch {}
    refreshDailyStats();
  }, [refreshDailyStats]);

  // Adds one distinct entry to a daily counter. The id dedupes so the same
  // client can never inflate a counter twice in one day.
  const bumpDailyStat = useCallback((key: 'incoming' | 'archived' | 'transferred', name: string, id: string) => {
    const statKey =
      key === 'incoming' ? DAILY_INCOMING_KEY : key === 'archived' ? DAILY_ARCHIVED_KEY : DAILY_TRANSFERRED_KEY;
    const current = readDailyStatEntry(statKey);
    if (id && current.ids.includes(id)) return;
    const cleanName = String(name || '').trim();
    writeDailyStatEntry(statKey, {
      count: current.count + 1,
      names: cleanName ? [cleanName, ...current.names.filter((n) => n !== cleanName)].slice(0, 50) : current.names,
      ids: id ? [id, ...current.ids.filter((n) => n !== id)].slice(0, 200) : current.ids,
    });
  }, []);

  // Incoming = brand-new clients only (first time this client is ever seen).
  const countNewClient = useCallback((chat: any) => {
    const id = getClientStatKey(chat);
    if (!id) return;
    if (readDailyStatEntry(DAILY_INCOMING_KEY).ids.includes(id)) return;
    const known = getKnownClientIds();
    if (known.has(id)) return;
    known.add(id);
    scheduleKnownClientIdsFlush();
    bumpDailyStat('incoming', getChatDisplayName(chat), id);
    refreshDailyStats();
  }, [bumpDailyStat, refreshDailyStats]);

  // Archived = only clients that were counted as new/incoming today.
  const countArchived = useCallback((chat: any) => {
    const id = getClientStatKey(chat);
    if (!id) return;
    if (!readDailyStatEntry(DAILY_INCOMING_KEY).ids.includes(id)) return;
    bumpDailyStat('archived', getChatDisplayName(chat), id);
    refreshDailyStats();
  }, [bumpDailyStat, refreshDailyStats]);

  // Transferred = both old and new clients, so there is no incoming gate.
  const countTransferred = useCallback((chat: any) => {
    const id = getClientStatKey(chat);
    if (!id) return;
    bumpDailyStat('transferred', getChatDisplayName(chat), id);
    refreshDailyStats();
  }, [bumpDailyStat, refreshDailyStats]);

  // One-time migration: totals produced by the old logic were unreliable, so
  // reset today's counters once. Known ids are kept and reseeded below.
  useEffect(() => {
    try {
      if (localStorage.getItem(STATS_VERSION_KEY) !== STATS_VERSION) {
        localStorage.removeItem(DAILY_INCOMING_KEY);
        localStorage.removeItem(DAILY_ARCHIVED_KEY);
        localStorage.removeItem(DAILY_TRANSFERRED_KEY);
        localStorage.setItem(STATS_VERSION_KEY, STATS_VERSION);
      }
    } catch {}
    refreshDailyStats();
  }, [refreshDailyStats]);

  // Keep the "known clients" set in sync with the inbox so existing clients are
  // never treated as new when their next message arrives.
  useEffect(() => {
    seedKnownClients(chats);
  }, [chats]);

  const toggleDailyStats = useCallback(() => {
    setDailyStatsOpen((prev) => {
      const next = !prev;
      try { localStorage.setItem('rd_daily_stats_open', next ? '1' : '0'); } catch {}
      if (next) refreshDailyStats();
      return next;
    });
  }, [refreshDailyStats]);
  const [, setAvatarRev] = useState(0);
  const [connectedAccounts, setConnectedAccounts] = useState(0);
  // Aggregate live-socket health across all linked accounts.
  const [liveStatus, setLiveStatus] = useState<LiveStatus>('connecting');
  const [displayLiveStatus, setDisplayLiveStatus] = useState<LiveStatus>('connecting');
  // Per-account health so a single failing account can't hide behind a healthy one.
  const [accountStatuses, setAccountStatuses] = useState<Record<string, LiveStatus>>({});
  // null = not checked yet. false = the CRM server could not be reached.
  const [serverReachable, setServerReachable] = useState<boolean | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [retryingConnection, setRetryingConnection] = useState(false);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);
  const liveStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (liveStatusTimerRef.current) {
      clearTimeout(liveStatusTimerRef.current);
      liveStatusTimerRef.current = null;
    }
    if (liveStatus === 'live') {
      setDisplayLiveStatus('live');
      return;
    }
    // Debounce transient connecting states to avoid UI flap on slow networks.
    // Waiting for OS network is shown immediately.
    const delay = liveStatus === 'waiting' ? 0 : 2500;
    liveStatusTimerRef.current = setTimeout(() => setDisplayLiveStatus(liveStatus), delay);
    return () => {
      if (liveStatusTimerRef.current) clearTimeout(liveStatusTimerRef.current);
    };
  }, [liveStatus]);
  // Guards against fetching the same brand-new chat several times in a burst.
  const unknownChatFetches = useRef<Set<string>>(new Set());
  // Latest chat list for use inside live-update handlers (which are bound once).
  const chatsRef = useRef<any[]>([]);
  // Latest linked accounts for timers created once (mount effect).
  const telegramAccountsRef = useRef<any[]>([]);
  const chatListRef = useRef<HTMLUListElement | null>(null);
  const chatCacheSigRef = useRef('');
  // Currently open conversation, so live messages there never show as unread.
  const selectedChatIdRef = useRef<string | null>(null);
  const windowFocusedRef = useRef<boolean>(true);
  // Chats inserted from a live message before Telegram's dialog list catches up.
  // Kept briefly so a background refresh cannot make them disappear.
  const pendingNewChats = useRef<Map<string, { chat: any; at: number }>>(new Map());

  const [missingSessionAccounts, setMissingSessionAccounts] = useState<any[]>([]);
  const [syncProgress, setSyncProgress] = useState<{ done: number; total: number } | null>(null);
  const [transferScan, setTransferScan] = useState<{ done: number; total: number } | null>(null);
  const transferScanAbortRef = useRef(false);
  const [toast, setToast] = useState<{ message: string; kind: 'error' | 'success' } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  const notify = useCallback((message: string, kind: 'error' | 'success' = 'error') => {
    window.clearTimeout(toastTimer.current);
    setToast({ message, kind });
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  // Keep the live-update handler's view of the chat list current.
  useEffect(() => {
    chatsRef.current = chats;
  }, [chats]);

  useEffect(() => {
    telegramAccountsRef.current = telegramAccounts;
  }, [telegramAccounts]);

  useEffect(() => {
    selectedChatIdRef.current = selectedChatId;
  }, [selectedChatId]);

  useEffect(() => {
    refreshDailyStats();
  }, [refreshDailyStats]);

  useEffect(() => {
    const update = () => {
      windowFocusedRef.current =
        document.visibilityState === 'visible' && document.hasFocus();
    };
    update();
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  // Server-authoritative repeated-client detection
  // These come from /chats/repeated-ids which checks DB-stored chats across accounts in the org.
  const [serverRepeatedIds, setServerRepeatedIds] = useState<Set<string>>(new Set());
  const [serverCollisionMap, setServerCollisionMap] = useState<Map<string, string>>(new Map());
  const [serverRepeatedCount, setServerRepeatedCount] = useState<number>(0);
  const [hasMoreChats, setHasMoreChats] = useState(true);
  const [loadingMoreChats, setLoadingMoreChats] = useState(false);
  // Monotonic counter so a stale repeated-ids response can't overwrite newer data.
  const repeatedFetchSeq = useRef(0);
  const lastRepeatedFetchAtRef = useRef(0);
  // De-duplicate concurrent requests and back off when the server is slow or
  // unreachable, so a weak connection is never hammered with retries.
  const repeatedFetchInFlightRef = useRef<Promise<void> | null>(null);
  const repeatedFetchFailuresRef = useRef(0);
  const repeatedFetchBlockedUntilRef = useRef(0);
  const repeatedServerReceivedRef = useRef(false);

  // Stop applying responses after unmount.
  useEffect(() => () => {
    repeatedFetchSeq.current += 1;
  }, []);

  const fetchRepeatedIds = useCallback(async (force = false) => {
    // Reuse the request already in flight instead of stacking duplicates.
    if (repeatedFetchInFlightRef.current) return repeatedFetchInFlightRef.current;
    const now = Date.now();
    if (now < repeatedFetchBlockedUntilRef.current) return;
    if (!force && now - lastRepeatedFetchAtRef.current < 5000) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    lastRepeatedFetchAtRef.current = now;
    const seq = ++repeatedFetchSeq.current;
    const task = (async () => {
      try {
        const res = await api.listRepeatedChatIds();
        if (seq !== repeatedFetchSeq.current) return; // stale response; a newer fetch is done
        repeatedFetchFailuresRef.current = 0;
        repeatedServerReceivedRef.current = true;
        setServerRepeatedIds(new Set(res.repeatedChatIds));
        setServerCollisionMap(new Map(Object.entries(res.collisionMap)));
        setServerRepeatedCount(typeof res.repeatedCount === 'number' ? res.repeatedCount : 0);
      } catch (err) {
        if (seq !== repeatedFetchSeq.current) return;
        const failures = ++repeatedFetchFailuresRef.current;
        // 4s, 8s, 16s, 32s, 60s cap.
        repeatedFetchBlockedUntilRef.current =
          Date.now() + Math.min(60000, 4000 * 2 ** (failures - 1));
        console.warn('[Inbox] Could not load repeated-ids from server:', err);
      } finally {
        repeatedFetchInFlightRef.current = null;
      }
    })();
    repeatedFetchInFlightRef.current = task;
    return task;
  }, []);

  // Local-first repeated-lead detection: works offline before the server answers.
  // Flush queued offline mutations when connectivity returns.
  const flushSyncQueue = useCallback(async () => {
    try {
      const items = await syncQueueList(50);
      if (!items.length) return;
      const mutations = items.map((item) => {
        let payload: any = {};
        try { payload = JSON.parse(item.payload || '{}'); } catch {}
        return { queueId: item.id, type: item.entityType, id: item.entityKey, payload };
      });

      let doneIds: number[] = [];
      try {
        const res = await api.applyMutations(mutations);
        const failed = new Map<number, string>();
        for (const r of res.results || []) {
          if (r.ok) doneIds.push(Number(r.id));
          else failed.set(Number(r.id), r.error || 'failed');
        }
        // Mark failed items with backoff.
        for (const item of items) {
          if (failed.has(item.id)) {
            const backoff = Math.min(60000, 2000 * 2 ** Math.min(item.attempts, 5));
            await syncQueueMarkFailed(item.id, failed.get(item.id) || 'failed', Date.now() + backoff).catch(() => {});
          }
        }
      } catch {
        // Fallback to per-item calls if batch endpoint is unavailable.
        for (const item of items) {
          try {
            const payload = JSON.parse(item.payload || '{}');
            if (item.entityType === 'transfer') await api.markChatTransferred(item.entityKey, payload.isTransferred !== false);
            else if (item.entityType === 'read') await api.markChatRead(item.entityKey);
            else if (item.entityType === 'archive') await api.toggleArchiveChat(item.entityKey, !!payload.isArchived);
            else if (item.entityType === 'block') await api.toggleBlockChat(item.entityKey, !!payload.isBlocked);
            else if (item.entityType === 'note') await api.addContactNote(item.entityKey, payload.text);
            else if (item.entityType === 'template') {
              if (payload.action === 'delete' || payload.id) await api.deleteTemplate(payload.id || item.entityKey);
              else await api.createTemplate(payload);
            }
            else { doneIds.push(item.id); continue; }
            doneIds.push(item.id);
          } catch (err: any) {
            const backoff = Math.min(60000, 2000 * 2 ** Math.min(item.attempts, 5));
            await syncQueueMarkFailed(item.id, String(err?.message || err), Date.now() + backoff).catch(() => {});
          }
        }
      }

      await syncQueueMarkDone(doneIds).catch(() => {});
      try {
        const dirtyTransfers = await cacheTransferListDirty();
        for (const t of dirtyTransfers) {
          await cacheTransferMarkSynced(t.chatKey, true).catch(() => {});
        }
      } catch {}
    } catch {}
  }, []);

  const applyLocalRepeated = useCallback((chats: any[]) => {
    if (repeatedServerReceivedRef.current) return;
    const groups = new Map<string, any[]>();
    for (const c of chats || []) {
      const key = String(c?.contactId?.phoneNumber || c?.contactId?.telegramUserId || '').trim();
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(c);
    }
    const repeatedIds = new Set<string>();
    for (const [, list] of groups) {
      const accounts = new Set(list.map((c: any) => String(c?.telegramAccountId?._id || c?.telegramAccountId || '')));
      if (list.length > 1 && accounts.size > 1) {
        for (const c of list) {
          const id = String(c?._id || c?.externalChatId || '');
          if (id) repeatedIds.add(id);
        }
        const leadKey = String(list[0]?.contactId?.phoneNumber || list[0]?.contactId?.telegramUserId || '');
        const chatKeys = list.map((c: any) => chatCacheKey(c));
        cacheRepeatedSet(leadKey, chatKeys, list.length, {}, true, 'local').catch(() => {});
      }
    }
    setServerRepeatedIds(repeatedIds);
    setServerRepeatedCount(repeatedIds.size);
  }, []);

  // Debounce search queries
  useEffect(() => {
    if (query !== debouncedQuery) {
      setIsSearching(true);
    }
    const timer = setTimeout(() => {
      setDebouncedQuery(query);
      setIsSearching(false);
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  // Local FTS5 search over the SQLite cache (desktop only). Runs after the
  // debounce so fast typing doesn't hammer the database.
  useEffect(() => {
    const q = debouncedQuery.trim();
    if (q.length < 2) {
      setFtsChatIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    let cancelled = false;
    searchCachedChatIds(q)
      .then((keys) => {
        if (!cancelled) setFtsChatIds(new Set(keys));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, chats.length]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    (window as any).__notifyTest = () => forceTestNotification();
    // Diagnostic: proves the notification code path is reachable.
    (async () => {
      const { isTauri } = await import('@tauri-apps/api/core');
      const tauri = isTauri();
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('debug_log', { message: `Inbox mounted, isTauri=${tauri}` }).catch(() => {});
    })();
    registerNotificationClickHandler((chatId) => {
      if (chatId) setSelectedChatId(chatId);
    }).then((u) => { unlisten = u; });
    // One-shot diagnostic so the user can confirm OS notifications work.
    sendTestNotification().catch(() => {});
    return () => { if (unlisten) unlisten(); };
  }, []);



  // Fetch the signed-in user's own accounts plus the org-wide account directory.
  // Owners can see the whole directory; every user only ever syncs their own
  // accounts, because MTProto sessions live solely in the local keychain.
  const fetchAccounts = async () => {
    try {
      const [ownRes, orgRes] = await Promise.all([
        api.myTelegramAccounts(),
        api.listOrgTelegramAccounts().catch(() => ({ telegramAccounts: [] })),
      ]);
      const accounts = ownRes.telegramAccounts || [];
      const orgAccounts = orgRes.telegramAccounts || [];
      setTelegramAccounts(accounts);
      setAllOrgAccounts(orgAccounts.length > 0 ? orgAccounts : accounts);
      return accounts;
    } catch (err) {
      console.warn('Error fetching telegram accounts:', err);
      return [];
    }
  };

  const handleUnlink = async (id: string, name: string) => {
    if (!window.confirm(`Are you sure you want to disconnect Telegram account "${name}"?`)) return;
    if (unlinkingId) return;
    setUnlinkingId(id);
    try {
      // Drop the local MTProto session too — the account is revoked, so its
      // keychain entry should not linger (the session is only usable on this
      // device anyway).
      await destroyTelegramClient(id);
      await deleteSession(id);
      await api.unlinkTelegramAccount(id);
      await fetchAccounts();
      // Deliberately drop this account's rows: unlike a partial network fetch,
      // unlinking is an explicit removal, so the merge guard must not keep them.
      setChats((prev) =>
        prev.filter((c) => getChatAccountId(c) !== String(id))
      );
      setSelectedChatId((curr) => {
        if (!curr) return curr;
        const stillThere = chatsRef.current.some(
          (c) => getChatAccountId(c) !== String(id) && (c._id === curr || c.externalChatId === curr)
        );
        return stillThere ? curr : null;
      });
      loadChats(false);
      notify(`Disconnected ${name}`, 'success');
    } catch (err: any) {
      notify(err.message || 'Failed to unlink account');
    } finally {
      setUnlinkingId(null);
    }
  };

  const handleToggleArchive = async (chatId: string, currentArchived: boolean) => {
    const nextArchived = !currentArchived;
    // Optimistic: move the chat immediately, roll back if the server rejects it.
    const chat = chatsRef.current.find((c) => c._id === chatId || c.externalChatId === chatId);
    setChats((prev) =>
      prev.map((c) =>
        c._id === chatId || c.externalChatId === chatId
          ? { ...c, isArchived: nextArchived }
          : c
      )
    );
    if (nextArchived && chat) countArchived(chat);
    try {
      if (chat) {
        const key = chatCacheKey(chat);
        cacheChatsMarkDirty(key, true).catch(() => {});
      }
      syncQueueEnqueue('archive', chatId, 'patch', { isArchived: nextArchived }).catch(() => {});
      await api.toggleArchiveChat(chatId, nextArchived);
      // Re-fetch repeated IDs from server since archiving changes collision status
      fetchRepeatedIds();
    } catch (err: any) {
      setChats((prev) =>
        prev.map((c) =>
          c._id === chatId || c.externalChatId === chatId
            ? { ...c, isArchived: currentArchived }
            : c
        )
      );
      notify(err.message || 'Failed to update archive status');
      throw err;
    }
  };

  const markChatAsTransferred = useCallback((chatOrId: any, options?: { count?: boolean }) => {
    const targetId = typeof chatOrId === 'string' ? chatOrId : (chatOrId?._id || chatOrId?.externalChatId);
    if (!targetId) return;
    const chatObj = typeof chatOrId === 'object' && chatOrId ? chatOrId : chatsRef.current.find((c) => c._id === targetId || c.externalChatId === targetId);
    // Historical scans mark chats but must not inflate today's counter.
    if (chatObj && options?.count !== false) countTransferred(chatObj);
    markTransferredSticky(targetId);
    // Durable offline copy + queued sync.
    try {
      const key = chatObj ? chatCacheKey(chatObj) : null;
      if (key) {
        cacheTransferSet(key, true, chatObj?.transferLink || null, null, false).catch(() => {});
        cacheChatsMarkDirty(key, true).catch(() => {});
      }
      syncQueueEnqueue('transfer', String(targetId), 'patch', { isTransferred: true }).catch(() => {});
    } catch {}
    setChats((prev) =>
      prev.map((c) =>
        c._id === targetId || c.externalChatId === targetId
          ? { ...c, isTransferred: true }
          : c
      )
    );
    api.markChatTransferred(String(targetId), true).catch(() => {});
  }, [countTransferred]);

  const startTransferHistoryScan = useCallback(async () => {
    if (transferScan) {
      transferScanAbortRef.current = true;
      return;
    }
    transferScanAbortRef.current = false;
    const candidates = chatsRef.current.filter(
      (c) =>
        !c.isArchived &&
        !c.isTransferred &&
        !containsTmeLink(c.lastMessagePreview) &&
        !isEverTransferred(c._id) &&
        !isEverTransferred(c.externalChatId)
    );
    if (candidates.length === 0) {
      notify('All active chats are already checked.', 'success');
      return;
    }
    setTransferScan({ done: 0, total: candidates.length });
    let found = 0;
    try {
      for (let i = 0; i < candidates.length; i++) {
        if (transferScanAbortRef.current) break;
        const c = candidates[i];
        const accId = getChatAccountId(c);
        const peer = c.entity || c.inputEntity || c.externalChatId || c.contactId?.telegramUserId;
        if (accId && peer) {
          try {
            const cl = await getLiveClient(accId);
            if (cl && cl.connected) {
              const hasLink = await searchChatForTmeLink(cl, peer);
              if (hasLink) {
                found += 1;
                markChatAsTransferred(c, { count: false });
              }
            }
          } catch (err: any) {
            const msg = String(err?.message || err || '');
            if (msg.includes('FLOOD_WAIT') || err?.seconds) {
              notify(`Telegram rate limit reached. Paused scan after finding ${found} transferred chat(s).`, 'error');
              break;
            }
          }
        }
        setTransferScan({ done: i + 1, total: candidates.length });
        await new Promise((r) => setTimeout(r, 400));
      }
      if (!transferScanAbortRef.current) {
        notify(`History scan complete — found ${found} transferred chat(s).`, 'success');
      }
    } finally {
      setTransferScan(null);
      transferScanAbortRef.current = false;
    }
  }, [transferScan, markChatAsTransferred, notify]);

  // Preserves chats that arrived live but are not yet in Telegram's dialog list.
  const mergePendingNewChats = useCallback((list: any[]) => {
    const merged = [...list];
    const now = Date.now();
    for (const [key, entry] of pendingNewChats.current) {
      if (merged.some((c) => getChatKey(c) === key)) {
        pendingNewChats.current.delete(key);
      } else if (now - entry.at > 10 * 60 * 1000) {
        pendingNewChats.current.delete(key);
      } else {
        merged.unshift(entry.chat);
      }
    }
    return merged;
  }, []);

  const loadChatsInFlightRef = useRef(false);
  const loadChatsQueuedRef = useRef(false);
  const lastLoadChatsAtRef = useRef(0);

  // Refreshes the chat list. Each account is resolved to its own local MTProto
  // client, so chats always come from the account that actually owns them.
  const loadChats = useCallback(async (showLoading = false, force = false) => {
    try { performance.mark('loadChats-start'); } catch {}
    const now = Date.now();
    if (loadChatsInFlightRef.current) {
      // Coalesce: remember that another refresh was requested and run one
      // trailing refresh when the current one finishes, instead of dropping it.
      loadChatsQueuedRef.current = true;
      return;
    }
    if (!showLoading && !force && now - lastLoadChatsAtRef.current < 4000) return;
    loadChatsInFlightRef.current = true;
    lastLoadChatsAtRef.current = now;
    if (showLoading) setLoadingChats(true);
    try {
      const accounts = telegramAccounts.length > 0 ? telegramAccounts : await fetchAccounts();

      // Publish whatever we have as each source lands instead of waiting for
      // the slowest one. On a weak connection the list still fills in
      // progressively while the server request is in flight.
      const accumulatedLive: any[] = [];
      let dbChats: any[] = [];
      let published = false;

      const publish = () => {
        const merged = mergePendingNewChats(
          mergeLiveAndDbChats(accumulatedLive, dbChats)
        );
        // Never blank a good list because one source returned empty.
        if (merged.length === 0 && chatsRef.current.length > 0) return;
        // Mark everything already in the inbox as known before live events fire.
        seedKnownClients(merged);
        applyLocalRepeated(merged);
        const pendingKeys = new Set(pendingNewChats.current.keys());
        setChats((prev) =>
          mergeChatLists(prev, merged, selectedChatIdRef.current, pendingKeys)
        );
        setSelectedChatId((curr) => {
          if (
            curr &&
            (merged.some((c) => c._id === curr || c.externalChatId === curr) ||
              chatsRef.current.some((c) => c._id === curr || c.externalChatId === curr))
          ) {
            return curr;
          }
          if (isNarrowViewport()) return null;
          const best = merged[0] || chatsRef.current[0];
          return best ? best._id || best.externalChatId : null;
        });
        if (merged.length > 0) {
          published = true;
          setLoadingChats(false);
          setLastSyncedAt(Date.now());
        }
      };

      const dbPromise = api
        .listChats({
          scope,
          q: debouncedQuery || undefined,
          includeArchived: true,
          limit: isSlowConnection() ? 200 : 1000,
        })
        .then((res) => {
          setServerReachable(true);
          dbChats = res.chats || [];
          publish();
          return dbChats;
        })
        .catch(() => {
          setServerReachable(false);
          return [] as any[];
        });

      const liveFlags = await Promise.all(
        accounts.map(async (acc) => {
          try {
            const accClient = await getLiveClient(acc._id);
            if (accClient && accClient.connected) {
              const dialogs = await fetchLiveTelegramChats(
                accClient,
                acc._id,
                TELEGRAM_DIALOG_LIMIT
              );
              accumulatedLive.push(
                ...dialogs.map((d) => ({
                  ...d,
                  telegramAccountId: acc._id,
                  telegramAccount: acc,
                }))
              );
              publish();
              return true;
            }
          } catch (err) {
            console.warn(`[Inbox] Live fetch note for account ${acc._id}:`, err);
          }
          return false;
        })
      );
      await dbPromise;

      setConnectedAccounts(liveFlags.filter(Boolean).length);
      if (!published && chatsRef.current.length === 0) setLoadingChats(false);
      // Refresh server-authoritative repeated-IDs after chats load
      fetchRepeatedIds();
    } catch (err) {
      console.warn('[Inbox] Error loading chats:', err);
    } finally {
      loadChatsInFlightRef.current = false;
      try { performance.mark('loadChats-end'); } catch {}
      if (showLoading) setLoadingChats(false);
      if (loadChatsQueuedRef.current) {
        loadChatsQueuedRef.current = false;
        setTimeout(() => { loadChats(false, true); }, 250);
      }
    }
  }, [telegramAccounts, scope, debouncedQuery, fetchRepeatedIds, mergePendingNewChats]);

  // Latest loadChats for timers/handlers that are created once (mount effect).
  const loadChatsRef = useRef(loadChats);
  useEffect(() => {
    loadChatsRef.current = loadChats;
  }, [loadChats]);

  const loadMoreChats = useCallback(async () => {
    if (loadingMoreChats || !hasMoreChats) return;
    const last = (chatsRef.current || []).reduce((acc: any, c: any) => {
      const t = c?.lastMessageAt ? new Date(c.lastMessageAt).getTime() : 0;
      return !acc || t < (acc.lastMessageAt ? new Date(acc.lastMessageAt).getTime() : Infinity) ? c : acc;
    }, null);
    const before = last?.lastMessageAt ? new Date(last.lastMessageAt).toISOString() : undefined;
    if (!before) { setHasMoreChats(false); return; }
    setLoadingMoreChats(true);
    try {
      const res = await api.listChats({ scope, includeArchived: true, before, limit: 200 });
      const fetched = res.chats || [];
      if (fetched.length === 0) { setHasMoreChats(false); return; }
      setHasMoreChats(fetched.length >= 200);
      const pendingKeys = new Set(pendingNewChats.current.keys());
      setChats((prev) => {
        const seen = new Set(prev.map(getChatKey));
        const merged = [...prev];
        for (const c of fetched) {
          const key = getChatKey(c);
          if (key && !seen.has(key)) { seen.add(key); merged.push(c); }
        }
        return merged;
      });
      cacheChatsUpsert(fetched).catch(() => {});
    } catch (err) {
      console.warn('[Inbox] loadMoreChats failed:', err);
    } finally {
      setLoadingMoreChats(false);
    }
  }, [loadingMoreChats, hasMoreChats, scope]);

  // Manual "Retry" from the connection banner. Re-opens any account whose
  // socket dropped, then reconciles the chat list once.
  const retryConnection = useCallback(async () => {
    if (retryingConnection) return;
    setRetryingConnection(true);
    try {
      const accounts = telegramAccounts.length > 0 ? telegramAccounts : await fetchAccounts();
      await Promise.all(
        accounts.map((acc) =>
          reconnectTelegramClient(String(acc._id)).catch(() => null)
        )
      );
      await loadChats(false, true);
      fetchRepeatedIds(true);
      flushMirrorQueue();
    } catch (err) {
      console.warn('[Inbox] Manual reconnect failed:', err);
    } finally {
      setRetryingConnection(false);
    }
  }, [retryingConnection, telegramAccounts, loadChats, fetchRepeatedIds]);

  // When the window regains focus or the network comes back, reconcile with
  // Telegram. OS sleep can leave a socket "connected" while updates stopped,
  // so this closes the gap without waiting for the next message.
  useEffect(() => {
    const refresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      // Avoid a full inbox reload on every quick alt-tab; only reconcile if stale.
      if (now - lastLoadChatsAtRef.current > 30000) {
        loadChats(false);
      }
      fetchRepeatedIds();
      flushSyncQueue();
    };
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [loadChats, fetchRepeatedIds, flushSyncQueue]);

  // Initial mount: load accounts, connect every account's local client, bulk-sync
  // dialog metadata to the DB, and subscribe to live updates per account.
  useEffect(() => {
    try { performance.mark('inbox-mount-start'); } catch {}
    const cleanups: Array<() => void> = [];
    let isCancelled = false;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    // Never leave the list stuck on skeletons just because Telegram is slow to
    // answer. After a short grace period the shell shows whatever we have (the
    // local cache or an honest empty/connecting state); rows still stream in.
    slowTimer = setTimeout(() => {
      if (!isCancelled) setLoadingChats(false);
    }, 8000);

    // Low-connection resilience: if the first pass produced nothing (both the
    // server and MTProto timed out), retry with exponential backoff instead of
    // waiting for a manual refresh. `waitForChats = false` also keeps retrying
    // while the linked-account lookup itself failed, so the app can't get stuck
    // offline on cached chats alone.
    let retryDelay = 5000;
    let retryAttempts = 0;
    const MAX_RETRY_ATTEMPTS = 6;
    const stillNeedsWork = (waitForChats: boolean) =>
      chatsRef.current.length === 0 ||
      (!waitForChats && telegramAccountsRef.current.length === 0);
    const scheduleRetry = (waitForChats = true) => {
      if (isCancelled) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(async () => {
        if (isCancelled) return;
        if (!stillNeedsWork(waitForChats)) return;
        retryAttempts += 1;
        if (retryAttempts > MAX_RETRY_ATTEMPTS) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          retryDelay = Math.min(retryDelay * 2, 60000);
          scheduleRetry(waitForChats);
          return;
        }
        await loadChatsRef.current(false, true).catch(() => {});
        if (!isCancelled && stillNeedsWork(waitForChats) && retryAttempts < MAX_RETRY_ATTEMPTS) {
          retryDelay = Math.min(retryDelay * 2, 60000);
          scheduleRetry(waitForChats);
        }
      }, retryDelay);
    };

    // Immediately fetch whatever is already in the DB (fast, no Telegram session needed)
    fetchRepeatedIds();

    // Poll every 30 s so the badge stays current across all agents in the org
    pollTimer = setInterval(() => {
      if (isCancelled) return;
      // Don't burn bandwidth while the app is minimised/hidden or offline.
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      fetchRepeatedIds();
      // Owner view is pull-based: the server is served via Vercel, which has
      // no long-lived connections, so refresh the org-wide chat list on a
      // poll instead of using a WebSocket.
      if (role === 'owner') {
        api
          .listChats({
            scope,
            includeArchived: true,
            limit: isSlowConnection() ? 200 : 500,
          })
          .then((res) => {
            const fetched = mergePendingNewChats(res.chats || []);
            seedKnownClients(fetched);
            const pendingKeys = new Set(pendingNewChats.current.keys());
            setChats((prev) => mergeChatLists(prev, fetched, selectedChatIdRef.current, pendingKeys));
          })
          .catch(() => {});
      }
    }, 30_000);

    (async () => {
      // Local-first: start every independent piece of work at once so the inbox
      // paints from cache immediately and Telegram connects without waiting for
      // the server round-trip.
      const accountsPromise = fetchAccounts();
      const cachedPromise = loadCachedChats().catch(() => [] as any[]);
      const dbPromise = (async () => {
        const lastSync = await kvGet('last_chats_sync_at').catch(() => null);
        const res = await api.listChats({
          scope,
          includeArchived: true,
          updatedSince: lastSync || undefined,
          limit: isSlowConnection() ? 200 : 500,
        });
        if (!isCancelled) setServerReachable(true);
        if (res.serverTime) await kvSet('last_chats_sync_at', res.serverTime).catch(() => {});
        return (res.chats || []) as any[];
      })().catch(() => {
        if (!isCancelled) setServerReachable(false);
        return [] as any[];
      });

      // 1. Paint cached chats first (local cache, no network needed).
      const cachedChats = await cachedPromise;
      if (isCancelled) return;
      if (cachedChats.length > 0) {
        seedKnownClients(cachedChats);
        applyLocalRepeated(cachedChats);
        // Hydrate durable transfer flags from SQL into the fast in-memory set.
        cacheTransferList()
          .then((rows) => {
            const set = getTransferredIds();
            let changed = false;
            for (const r of rows || []) {
              if (r.isTransferred && !set.has(r.chatKey)) {
                set.add(r.chatKey);
                changed = true;
              }
            }
            if (changed) {
              transferredIdsCache = set;
              try { localStorage.setItem(TRANSFERRED_IDS_KEY, JSON.stringify(Array.from(set))); } catch {}
            }
          })
          .catch(() => {});
        setChats((prev) => (prev.length > 0 ? prev : mergePendingNewChats(cachedChats)));
        setSelectedChatId((curr) => {
          if (curr) return curr;
          if (isNarrowViewport()) return null;
          return cachedChats[0]._id || cachedChats[0].externalChatId || null;
        });
        setLoadingChats(false);
        try { performance.mark('inbox-cached-paint'); } catch {}
      }

      const accounts = await accountsPromise;
      if (isCancelled) return;
      if (accounts.length === 0) {
        setLiveStatus(navigator.onLine === false ? 'waiting' : 'offline');
        if (cachedChats.length === 0) setLoadingChats(false);
        // Account lookup may itself have failed on a weak link. Keep trying to
        // recover it in the background instead of staying "offline" forever.
        scheduleRetry(false);
        return;
      }

      if (chatsRef.current.length === 0) setLoadingChats(true);

      // 2. Server chats are merged the moment they land, without blocking the
      // Telegram connects below.
      let dbChats: any[] = [];
      dbPromise
        .then((chats) => {
          if (isCancelled || chats.length === 0) return;
          dbChats = chats;
          seedKnownClients(chats);
          const initialChats = mergePendingNewChats(chats);
          const pendingKeys = new Set(pendingNewChats.current.keys());
          setChats((prev) => mergeDeltaChatLists(prev, initialChats, selectedChatIdRef.current));
          setSelectedChatId((curr) => {
            if (curr && initialChats.some((c: any) => c._id === curr || c.externalChatId === curr)) return curr;
            if (isNarrowViewport()) return null;
            return initialChats[0]._id || initialChats[0].externalChatId;
          });
          setLoadingChats(false);
        })
        .catch(() => {});

      try {
        // 3. Connect each Telegram account in parallel. Chats appear
        // progressively as each account responds.
        const statuses = new Map<string, LiveStatus>();
        const publishStatus = () => {
          const values = [...statuses.values()];
          const liveCount = values.filter((s) => s === 'live').length;
          setConnectedAccounts(liveCount);
          setAccountStatuses(Object.fromEntries(statuses));
          const online = navigator.onLine !== false;
          if (!online) setLiveStatus('waiting');
          else if (statuses.size > 0 && liveCount === statuses.size) setLiveStatus('live');
          else if (values.includes('connecting')) setLiveStatus('connecting');
          else if (values.includes('waiting')) setLiveStatus('waiting');
          else setLiveStatus(liveCount > 0 ? 'connecting' : 'offline');
        };

        const accumulatedLive: any[] = [];
        const liveResults: Array<{ acc: any; dialogs: any[]; cl: TelegramClient | null }> = [];

        const accountTasks = accounts.map(async (acc) => {
          if (isCancelled) return { acc, dialogs: [] as any[], cl: null as TelegramClient | null, cleanup: () => {} };
          const accountId = String(acc._id);
          statuses.set(accountId, 'connecting');
          publishStatus();

          let cl: TelegramClient | null = null;
          let dialogs: any[] = [];
          try {
            cl = await getLiveClient(acc._id);
            if (cl && cl.connected) {
              statuses.set(accountId, 'live');
              publishStatus();
              dialogs = await fetchLiveTelegramChats(cl, acc._id, TELEGRAM_DIALOG_LIMIT);
              const accountChats = dialogs.map((d) => ({
                ...d,
                telegramAccountId: acc._id,
                telegramAccount: acc,
              }));
              accumulatedLive.push(...accountChats);
              if (!isCancelled) {
                const merged = mergePendingNewChats(mergeLiveAndDbChats(accumulatedLive, dbChats));
                const pendingKeys = new Set(pendingNewChats.current.keys());
                setChats((prev) => mergeChatLists(prev, merged, selectedChatIdRef.current, pendingKeys));
                setLoadingChats(false);
                setSelectedChatId((curr) => {
                  if (curr && merged.some((c) => c._id === curr || c.externalChatId === curr)) return curr;
                  if (isNarrowViewport()) return null;
                  return merged.length > 0 ? merged[0]._id || merged[0].externalChatId : null;
                });
              }
            } else {
              statuses.set(accountId, navigator.onLine === false ? 'waiting' : 'connecting');
              publishStatus();
            }
          } catch (err) {
            statuses.set(accountId, navigator.onLine === false ? 'waiting' : 'connecting');
            publishStatus();
            console.warn(`[Inbox] Live fetch note for account ${acc._id}:`, err);
          }

          const cleanup = subscribeLiveTelegramUpdates(
            cl,
            (msg, _peerId, peerIds) => {
              const text = msg.message || (msg.media ? '[Photo]' : '');
              const sentAt = msg.date
                ? new Date(msg.date * 1000).toISOString()
                : new Date().toISOString();
              const isOut = Boolean(msg.out);
              const { senderId, senderName } = extractMessageSender(msg);
              const liveMsg: LiveMessage = {
                _id: String(msg.id),
                telegramMessageId: String(msg.id),
                direction: isOut ? 'out' : 'in',
                senderType: isOut ? 'agent' : 'contact',
                senderId,
                senderName,
                text: msg.message || '',
                sentAt,
                rawMedia: msg.media,
              };

              const target = chatsRef.current.find((c) => {
                const cAcc = getChatAccountId(c);
                if (cAcc && cAcc !== accountId) return false;
                return chatMatchesPeer(c, peerIds);
              });

              if (target) {
                // Keep the list live and persist the message so the server
                // (and the owner's poll-based view) stays in sync.
                const isOpen =
                  selectedChatIdRef.current === target._id ||
                  selectedChatIdRef.current === target.externalChatId;
                const targetIsGroup = isGroupChat(target);
                mirrorLiveChatToCRM(accountId, target, [liveMsg]).catch(() => {});

                if (!isOut && targetIsGroup && !senderName) {
                  void resolveMessageSenderName(cl, msg).then((resolvedName) => {
                    if (!resolvedName) return;
                    setChats((prev) =>
                      prev.map((c) => {
                        const cAcc = getChatAccountId(c);
                        if (cAcc && cAcc !== accountId) return c;
                        if (!chatMatchesPeer(c, peerIds)) return c;
                        if (c.lastMessageAt !== sentAt) return c;
                        return { ...c, lastMessageSenderName: resolvedName };
                      })
                    );
                  });
                }

                // Desktop push notification for new incoming messages when the
                // conversation isn't actively being viewed (or the window is
                // hidden to the tray).
                if (!isOut) {
                  const windowFocused = windowFocusedRef.current;
                  countNewClient(target);
                  if (!isOpen || !windowFocused) {
                    const chatName = getChatDisplayName(target);
                    const rawBody = text || (msg.media ? 'Photo' : 'New message');
                    notifyNewMessage({
                      title: chatName,
                      body: targetIsGroup && senderName ? `${senderName}: ${rawBody}` : rawBody,
                      chatId: String(target._id || target.externalChatId || ''),
                    }).catch(() => {});
                  }
                }

                if (isOpen && !isOut && target._id) {
                  syncQueueEnqueue('read', target._id, 'patch', {}).catch(() => {});
                  api.markChatRead(target._id).catch(() => {});
                }
                setChats((prev) => {
                  const idx = prev.findIndex((c) => {
                    const cAcc = getChatAccountId(c);
                    if (cAcc && cAcc !== accountId) return false;
                    return chatMatchesPeer(c, peerIds);
                  });
                  if (idx < 0) return prev;
                  const current = prev[idx];
                  const isTrans = Boolean(
                    current.isTransferred ||
                      containsTmeLink(text) ||
                      isEverTransferred(current._id) ||
                      isEverTransferred(current.externalChatId)
                  );
                  if (isTrans && !current.isTransferred && current._id) {
                    if (!isEverTransferred(current._id) && !isEverTransferred(current.externalChatId)) {
                      countTransferred(current);
                    }
                    markTransferredSticky(current._id);
                    try {
                      cacheTransferSet(chatCacheKey(current), true, (current as any)?.transferLink || null, null, false).catch(() => {});
                      cacheChatsMarkDirty(chatCacheKey(current), true).catch(() => {});
                      syncQueueEnqueue('transfer', String(current._id), 'patch', { isTransferred: true }).catch(() => {});
                    } catch {}
                    api.markChatTransferred(current._id, true).catch(() => {});
                  }
                  const updated = {
                    ...current,
                    lastMessagePreview: text,
                    lastMessageAt: sentAt,
                    lastMessageDirection: isOut ? 'out' : 'in',
                    lastMessageSenderName: !isOut && isGroupChat(current) ? senderName : undefined,
                    isTransferred: isTrans,
                    unreadCount: isOut || isOpen ? 0 : (current.unreadCount || 0) + 1,
                  };
                  const rest = prev.filter((_, i) => i !== idx);
                  return [updated, ...rest];
                });
                return;
              }

              // Brand-new conversation: insert it immediately instead of
              // waiting for a full dialog refresh, then reconcile in background.
              const fetchKey = `${accountId}:${peerIds.join('|')}`;
              if (unknownChatFetches.current.has(fetchKey)) return;
              unknownChatFetches.current.add(fetchKey);
              (async () => {
                try {
                  const peer = msg.peerId || msg.chatId || msg.senderId;
                  const liveClient = cl && cl.connected ? cl : await getLiveClient(accountId);
                  const newChat = liveClient
                    ? await buildLiveChatFromPeer(liveClient, accountId, peer, msg)
                    : null;
                  if (newChat) {
                    if (!isOut) {
                      countNewClient(newChat);
                    }
                    pendingNewChats.current.set(`${accountId}_${newChat.externalChatId}`, {
                      chat: newChat,
                      at: Date.now(),
                    });
                    setChats((prev) => {
                      const exists = prev.some(
                        (c) =>
                          getChatAccountId(c) === accountId &&
                          chatMatchesPeer(c, [newChat.externalChatId])
                      );
                      if (exists) return prev;
                      return [newChat, ...prev];
                    });
                    mirrorLiveChatToCRM(accountId, newChat, [liveMsg])
                      .catch(() => {})
                      .finally(() => { fetchRepeatedIds(true).catch(() => {}); });
                  }
                } catch (err) {
                  console.warn('[Inbox] Could not load new chat:', err);
                } finally {
                  // Always reconcile with the dialog list for authoritative ids.
                  loadChats(false, true);
                 flushMirrorQueue();
                  setTimeout(() => unknownChatFetches.current.delete(fetchKey), 15_000);
                }
              })();
            },
            {
              accountId,
              onStatus: (status) => {
                statuses.set(accountId, status);
                publishStatus();
                if (status === 'live') {
                  setMissingSessionAccounts((prev) =>
                    prev.filter((a: any) => String(a._id) !== accountId)
                  );
                }
              },
              onReconnect: () => {
                // Catch up on anything missed while the socket was down.
                // Avoid forced full reload storms when multiple accounts flap.
                const stale = Date.now() - lastLoadChatsAtRef.current > 15000;
                loadChats(false, stale);
              },
              onReadHistory: (peerIds, stillUnreadCount, _maxId, _isOutbox) => {
                setChats((prev) => {
                  let changed = false;
                  const next = prev.map((c) => {
                    if (!chatMatchesPeer(c, peerIds)) return c;
                    const newUnread =
                      typeof stillUnreadCount === 'number' ? stillUnreadCount : 0;
                    if ((c.unreadCount || 0) === newUnread) return c;
                    changed = true;
                    // Mirror the read state to the CRM server so the org-wide
                    // view (and other agents) stay consistent.
                    if (newUnread === 0 && c._id) {
                      syncQueueEnqueue('read', c._id, 'patch', {}).catch(() => {});
                      api.markChatRead(c._id).catch(() => {});
                    }
                    return { ...c, unreadCount: newUnread };
                  });
                  return changed ? next : prev;
                });
              },
            }
          );

          return { acc, dialogs, cl, cleanup };
        });

        const settledResults = await Promise.allSettled(accountTasks);
        for (const settled of settledResults) {
          if (settled.status === 'fulfilled') {
            const { acc, dialogs, cl, cleanup } = settled.value;
            liveResults.push({ acc, dialogs, cl });
            cleanups.push(cleanup);
          }
        }

        if (isCancelled) return;

        const disconnected = liveResults.filter((r) => !r.cl || !r.cl.connected);
        const missingChecks = await Promise.all(
          disconnected.map(async (r) => ({
            acc: r.acc,
            hasSession: Boolean(await loadSession(String(r.acc._id)).catch(() => null)),
          }))
        );
        const missing = missingChecks.filter((r) => !r.hasSession).map((r) => r.acc);
        const unreachable = missingChecks.filter((r) => r.hasSession).map((r) => r.acc);
        setMissingSessionAccounts(missing);
        if (missing.length > 0) {
          notify(
            `Telegram session missing for ${missing
              .map((a: any) => a.displayName || a.phoneMasked || a._id)
              .join(', ')}. Please re-link the account.`,
            'error'
          );
        }
        if (unreachable.length > 0) {
          notify(
            `Could not reach Telegram for ${unreachable
              .map((a: any) => a.displayName || a.phoneMasked || a._id)
              .join(', ')}. Check your network; RealtyDesk will retry automatically.`,
            'error'
          );
        }

        const liveChats = liveResults.flatMap(({ acc, dialogs }) =>
          dialogs.map((d) => ({ ...d, telegramAccountId: acc._id, telegramAccount: acc }))
        );

        // ── BULK STARTUP SYNC ─────────────────────────────────────────────────────
        // Push all live dialog metadata (contact info + archive flag, NO messages)
        // to the server DB in one batched request per account.
        // This ensures every contact exists in MongoDB so the server's
        // /chats/repeated-ids can correctly detect cross-account collisions
        // even on a fresh install or for agents who've never opened a chat.
        // Runs in the background — does NOT block the UI from rendering.
        (async () => {
          const totalChats = liveResults.reduce((n, r) => n + (r.dialogs?.length || 0), 0);
          if (totalChats > 0) setSyncProgress({ done: 0, total: totalChats });
          for (const { acc, dialogs } of liveResults) {
            if (isCancelled || dialogs.length === 0) continue;
            try {
              // CRM sync only. Do NOT auto-add to Telegram address book during
              // historical startup sync (ban/FLOOD_WAIT risk). Live incoming
              // messages are queued separately with human-like delay + daily cap.
              const items = dialogs.map((d) => ({
                chatExternalId: d.externalChatId,
                contact: {
                  telegramUserId: d.contactId?.telegramUserId,
                  username: d.contactId?.username,
                  phoneNumber: d.contactId?.phoneNumber,
                  avatarUrl: d.contactId?.avatarUrl,
                  displayName: d.contactId?.displayName,
                  savedName: d.contactId?.savedName,
                  firstName: d.contactId?.firstName,
                  lastName: d.contactId?.lastName,
                  isBlocked: d.isBlocked,
                },
                isArchived: d.isArchived,
                isTransferred: containsTmeLink(d.lastMessagePreview),
                lastMessagePreview: d.lastMessagePreview,
                messages: [], // contact+chat upsert only; no message payload needed
              }));
              // Send in small chunks so each request stays short on a weak
              // connection, and progress advances as each chunk lands.
              const CHUNK = 40;
              for (let offset = 0; offset < items.length; offset += CHUNK) {
                if (isCancelled) return;
                const chunk = items.slice(offset, offset + CHUNK);
                try {
                  await api.syncBatchMessages({ telegramAccountId: acc._id, items: chunk });
                  if (!isCancelled) {
                    setSyncProgress((p) =>
                      p ? { done: p.done + chunk.length, total: p.total } : null
                    );
                  }
                } catch (chunkErr: any) {
                  console.warn(
                    `[Inbox] Bulk sync chunk note for ${acc.phoneMasked || acc._id}:`,
                    chunkErr.message
                  );
                }
              }
            } catch (syncErr: any) {
              console.warn(`[Inbox] Bulk sync note for ${acc.phoneMasked || acc._id}:`, syncErr.message);
            }
          }
          // After all accounts are synced, re-fetch repeated IDs — now they are
          // accurate. Force it so the 5s throttle can't keep a stale set.
          if (!isCancelled) {
            setSyncProgress(null);
            setLastSyncedAt(Date.now());
            fetchRepeatedIds(true);
          }
        })();
        // ── END BULK STARTUP SYNC ─────────────────────────────────────────────────

        const finalDbChats = await dbPromise;
        if (isCancelled) return;
        const finalChats = mergePendingNewChats(mergeLiveAndDbChats(liveChats, finalDbChats));
        const pendingKeys = new Set(pendingNewChats.current.keys());
        setChats((prev) => mergeChatLists(prev, finalChats, selectedChatIdRef.current, pendingKeys));
        setSelectedChatId((curr) => {
          if (curr && finalChats.some((c) => c._id === curr || c.externalChatId === curr)) return curr;
          if (isNarrowViewport()) return null;
          return finalChats.length > 0 ? finalChats[0]._id || finalChats[0].externalChatId : null;
        });
        setLastSyncedAt(Date.now());
      } catch (err) {
        console.warn('[Inbox] Real-time setup note:', err);
        const res = await api.listChats({ scope, includeArchived: true }).catch(() => ({ chats: [] }));
        if (!isCancelled) {
          const fetched = mergePendingNewChats(res.chats || []);
          seedKnownClients(fetched);
          const pendingKeys = new Set(pendingNewChats.current.keys());
          setChats((prev) => mergeChatLists(prev, fetched, selectedChatIdRef.current, pendingKeys));
        }
      } finally {
        if (!isCancelled) {
          setLoadingChats(false);
          if (slowTimer) clearTimeout(slowTimer);
          // If we ended up with nothing, keep retrying quietly in the
          // background (the timer exits immediately once a chat arrives).
          if (chatsRef.current.length === 0) scheduleRetry();
        }
      }
    })();

    return () => {
      isCancelled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (slowTimer) clearTimeout(slowTimer);
      if (retryTimer) clearTimeout(retryTimer);
      for (const cleanup of cleanups) cleanup();
      flushKnownClientIds();
    };
  }, [role, scope]);

  // Server-authoritative repeated detection: use serverRepeatedIds (fetched from /chats/repeated-ids)
  // The in-memory useMemo is removed — all duplicate detection is DB-driven from the server.
  const repeatedChatIds = serverRepeatedIds;
  const collisionMap = serverCollisionMap;

  // ── One source of truth for scoping, filtering and counts ──────────────
  // The tab badges, the header counters and the actual rows all run through
  // these same predicates, so a badge can never disagree with the list it
  // opens. Every predicate is archived-aware and respects the account tab.
  const matchesAccountScope = useCallback((c: any) => {
    if (!selectedAccountId) return true;
    const cAccId = String(c.telegramAccountId?._id || c.telegramAccountId || '');
    return !cAccId || cAccId === String(selectedAccountId);
  }, [selectedAccountId]);

  const isRepeatedChat = useCallback((c: any) => {
    if (c.isArchived) return false;
    return (
      repeatedChatIds.has(String(c._id || '')) ||
      repeatedChatIds.has(String(c.externalChatId || ''))
    );
  }, [repeatedChatIds]);

  // Reads the sticky (ever-transferred) set too, so a chat marked transferred
  // earlier still counts even if the server flag never came back.
  const isTransferredChat = useCallback((c: any) => {
    if (c.isArchived) return false;
    return Boolean(
      c.isTransferred ||
        containsTmeLink(c.lastMessagePreview) ||
        isEverTransferred(c._id) ||
        isEverTransferred(c.externalChatId)
    );
  }, [chats]);

  const isUnreadChat = useCallback(
    (c: any) => !c.isArchived && Number(c.unreadCount || 0) > 0,
    []
  );
  const isBlockedChat = useCallback(
    (c: any) => !c.isArchived && Boolean(c.isBlocked || c.contactId?.isBlocked),
    []
  );

  // Counts for the current account scope. `chatCounts.repeated` is exactly the
  // number of rows the Repeated tab shows, and likewise for every other tab.
  const chatCounts = useMemo(() => {
    const scoped = chats.filter(matchesAccountScope);
    const active = scoped.filter((c) => !c.isArchived);
    const myAccIds = new Set(telegramAccounts.map((a: any) => String(a._id)));
    return {
      all: active.length,
      unread: active.filter(isUnreadChat).length,
      mine: active.filter((c) =>
        myAccIds.has(String(c.telegramAccountId?._id || c.telegramAccountId || ''))
      ).length,
      repeated: active.filter(isRepeatedChat).length,
      transferred: active.filter(isTransferredChat).length,
      blocked: active.filter(isBlockedChat).length,
      archived: scoped.filter((c) => Boolean(c.isArchived)).length,
    };
  }, [
    chats,
    matchesAccountScope,
    telegramAccounts,
    isUnreadChat,
    isRepeatedChat,
    isTransferredChat,
    isBlockedChat,
  ]);

  const repeatedClientCount = chatCounts.repeated;
  const unreadCount = chatCounts.unread;

  // Filter & Search — purely local; server always returns all chats (includeArchived=true)
  const filteredChats = useMemo(() => {
    const myAccIds = filter === 'mine' ? new Set(telegramAccounts.map((a: any) => String(a._id))) : null;
    const q = debouncedQuery.trim().toLowerCase();
    return chats.filter((c) => {
      if (!matchesAccountScope(c)) return false;

      // Archived visibility: only show archived in archived filter; hide everywhere else
      if (filter === 'archived' && !c.isArchived) return false;
      if (filter !== 'archived' && c.isArchived) return false;

      if (filter === 'unread' && !isUnreadChat(c)) return false;
      if (filter === 'blocked' && !isBlockedChat(c)) return false;
      if (filter === 'repeated' && !isRepeatedChat(c)) return false;
      if (filter === 'transferred' && !isTransferredChat(c)) return false;

      // Mine: show only chats belonging to my telegram accounts
      if (filter === 'mine' && myAccIds) {
        const chatAccId = String(c.telegramAccountId?._id || c.telegramAccountId || '');
        if (!myAccIds.has(chatAccId)) return false;
      }

      if (q) {
        const name = getChatDisplayName(c).toLowerCase();
        const prev = (c.lastMessagePreview || '').toLowerCase();
        const user = (c.contactId?.username || '').toLowerCase();
        const phone = (c.contactId?.phoneNumber || '');
        const inMemory =
          name.includes(q) || prev.includes(q) || user.includes(q) || phone.includes(q);
        // Fall back to the SQLite FTS5 index so matches inside older cached
        // message bodies still surface without loading every thread.
        const inFts =
          ftsChatIds.has(chatCacheKey(c)) ||
          ftsChatIds.has(String(c._id || '')) ||
          ftsChatIds.has(String(c.externalChatId || ''));
        if (!inMemory && !inFts) {
          return false;
        }
      }
      return true;
    });
  }, [
    chats,
    matchesAccountScope,
    filter,
    isUnreadChat,
    isBlockedChat,
    isRepeatedChat,
    isTransferredChat,
    telegramAccounts,
    debouncedQuery,
    ftsChatIds,
  ]);

  // Only mount chat rows near the viewport. 68px matches .chat-item's row height.
  const {
    start: virtualStart,
    end: virtualEnd,
    paddingTop: virtualPaddingTop,
    paddingBottom: virtualPaddingBottom,
  } = useVirtualRows(chatListRef, filteredChats.length, 68, 6);

  // Persist a light local-first copy so the next launch paints instantly.
  // localStorage gives the synchronous first paint; SQLite is the durable
  // cache and the FTS5 search index. A cheap signature skips writes when the
  // list merely re-rendered with the same content.
  useEffect(() => {
    const sig = chats
      .map(
        (c) =>
          `${chatCacheKey(c)}|${c.lastMessageAt || ''}|${c.unreadCount || 0}|${
            c.isArchived ? 1 : 0
          }|${String(c.lastMessagePreview || '').slice(0, 40)}`
      )
      .join('\n');
    if (sig === chatCacheSigRef.current) return;
    let idleHandle: number | undefined;
    const timer = setTimeout(() => {
      const run = () => {
        chatCacheSigRef.current = sig;
        writeCachedChats(chats);
        cacheChatsUpsert(chats).catch(() => {});
      };
      if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
        idleHandle = (window as any).requestIdleCallback(run, { timeout: 2500 });
      } else {
        run();
      }
    }, 6000);
    return () => {
      clearTimeout(timer);
      if (
        idleHandle !== undefined &&
        typeof window !== 'undefined' &&
        'cancelIdleCallback' in window
      ) {
        (window as any).cancelIdleCallback(idleHandle);
      }
    };
  }, [chats]);

  // A new filter/query is a new list; start it at the top.
  useEffect(() => {
    if (chatListRef.current) chatListRef.current.scrollTop = 0;
  }, [filter, debouncedQuery, selectedAccountId]);

  const handleSelectChat = useCallback((id: string) => {
    setSelectedChatId(id);
    setChats((prev) =>
      prev.map((c) => (c._id === id || c.externalChatId === id ? { ...c, unreadCount: 0 } : c))
    );
    const target = chatsRef.current.find((c) => c._id === id || c.externalChatId === id);
    if (target?._id) {
      syncQueueEnqueue('read', target._id, 'patch', {}).catch(() => {});
      api.markChatRead(target._id).catch(() => {});
      // Reflect read state on Telegram too.
      const client = (target as any)?.telegramAccount?._id
        ? null
        : null;
      void client;
    }
  }, []);

  // Load templates
  useEffect(() => {
    api
      .listTemplates()
      .then((res) => setTemplates(res.templates))
      .catch(() => { });
  }, []);

  const selectedChat = chats.find((c) => c._id === selectedChatId || c.externalChatId === selectedChatId);

  async function handleCreateTemplate(e: React.FormEvent) {
    e.preventDefault();
    const title = newTemplateTitle.trim();
    const body = newTemplateBody.trim();
    if (!title || (!body && newTemplateFiles.length === 0)) return;
    setCreatingTemplate(true);
    try {
      const bytesToBase64 = (bytes: any) => {
        if (!bytes) return undefined;
        const arr = bytes instanceof Uint8Array ? bytes : Array.isArray(bytes) ? new Uint8Array(bytes) : bytes?.data ? new Uint8Array(bytes.data) : null;
        if (!arr) return undefined;
        let bin = '';
        for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
        return btoa(bin);
      };
      const toDataUrl = (file: File) => new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
        reader.readAsDataURL(file);
      });

      const media: any[] = [];
      let savedMessageIds: number[] = [];
      if (newTemplateFiles.length > 0) {
        const accountId = String(telegramAccounts?.[0]?._id || telegramAccounts?.[0]?.id || '');
        const client = accountId ? await getActiveTelegramClient(accountId) : null;
        if (!client || !client.connected) {
          throw new Error('Connect a Telegram account to upload template media');
        }

        const files = newTemplateFiles.slice(0, 10);
        const sentMsgs = await sendTelegramFilesRaw(client, 'me', files, { caption: body || undefined, forceDocument: false });
        for (let i = 0; i < files.length; i++) {
          const m = sentMsgs[i] || sentMsgs[0];
          const photo = m?.photo || m?.media?.photo;
          const doc = m?.document || m?.media?.document;
          const dataUrl = await toDataUrl(files[i]).catch(() => undefined);
          if (photo && (photo.id !== undefined || photo.id !== null)) {
            media.push({
              kind: 'photo',
              id: String(photo.id),
              accessHash: photo.accessHash !== undefined ? String(photo.accessHash) : undefined,
              fileReference: bytesToBase64(photo.fileReference),
              dcId: photo.dcId,
              mimeType: files[i]?.type || 'image/jpeg',
              fileName: files[i]?.name,
              size: files[i]?.size,
              dataUrl,
            });
          } else if (doc && (doc.id !== undefined || doc.id !== null)) {
            media.push({
              kind: 'document',
              id: String(doc.id),
              accessHash: doc.accessHash !== undefined ? String(doc.accessHash) : undefined,
              fileReference: bytesToBase64(doc.fileReference),
              dcId: doc.dcId,
              mimeType: doc.mimeType || files[i]?.type,
              fileName: files[i]?.name,
              size: files[i]?.size,
              dataUrl,
            });
          } else if (dataUrl) {
            media.push({ kind: 'photo', dataUrl, mimeType: files[i]?.type, fileName: files[i]?.name, size: files[i]?.size });
          }
        }
        savedMessageIds = sentMsgs.map((m: any) => Number(m?.id)).filter((n: number) => Number.isFinite(n) && n > 0);
      }

      const res = await api.createTemplate({ title, body, media, savedMessageIds });
      setTemplates((prev) => [res.template, ...prev]);
      setNewTemplateTitle('');
      setNewTemplateBody('');
      setNewTemplateFiles([]);
      setShowCreateTemplate(false);
      notify('Template created!', 'success');
    } catch (err: any) {
      syncQueueEnqueue('template', 'new', 'create', { title, body }).catch(() => {});
      notify(err.message || 'Failed to create template');
    } finally {
      setCreatingTemplate(false);
    }
  }

  // Derived connection state for the header pill and the persistent banner.
  const totalAccounts = telegramAccounts.length;
  const onlineNow = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
  const allAccountsLive = totalAccounts > 0 && connectedAccounts >= totalAccounts;
  let connKind: 'live' | 'partial' | 'offline' | 'server' | 'reconnecting';
  if (!onlineNow) connKind = 'offline';
  else if (allAccountsLive) connKind = 'live';
  else if (connectedAccounts > 0) connKind = 'partial';
  else if (serverReachable === false) connKind = 'server';
  else if (totalAccounts === 0) connKind = 'offline';
  else connKind = 'reconnecting';

  const connLabel =
    connKind === 'live'
      ? 'Live'
      : connKind === 'partial'
        ? `${connectedAccounts}/${totalAccounts} live`
        : connKind === 'offline'
          ? onlineNow
            ? 'Offline'
            : 'Waiting'
          : connKind === 'server'
            ? 'Server offline'
            : loadingChats
              ? 'Starting…'
              : 'Connecting';

  const connDetail =
    connKind === 'partial'
      ? `${connectedAccounts} of ${totalAccounts} accounts connected. Retrying the rest automatically.`
      : connKind === 'offline'
        ? onlineNow
          ? 'Telegram is not connected — showing saved chats. Sending resumes automatically.'
          : "You're offline — showing saved chats. Sending resumes automatically."
        : connKind === 'server'
          ? "Can't reach the RealtyDesk server. Telegram may still be live."
          : loadingChats
            ? 'Loading saved conversations…'
            : 'Connecting to Telegram…';

  return (
    <div className={`inbox-container ${selectedChatId ? 'has-active-chat' : ''} ${dailyStatsOpen ? 'has-daily-stats' : ''}`}>
      {/* Telegram Slide-out Navigation Drawer */}
      {drawerOpen && (
        <div className="tg-drawer-backdrop" onClick={() => setDrawerOpen(false)} />
      )}
      <div className={`tg-drawer ${drawerOpen ? 'open' : ''}`}>
        <div className="tg-drawer-header">
          <div className="tg-drawer-user-info">
            <Avatar
              name={telegramAccounts[0]?.displayName || (role === 'owner' ? 'Owner' : 'Agent')}
              id={telegramAccounts[0]?.telegramUserId}
              photoUrl={getCachedAvatar(telegramAccounts[0]?.telegramUserId || telegramAccounts[0]?._id)}
              size={48}
            />
            <div className="tg-drawer-user-meta">
              <div className="tg-drawer-name">
                {telegramAccounts[0]?.displayName || (role === 'owner' ? 'Brokerage Owner' : 'Sales Agent')}
              </div>
              {telegramAccounts[0]?.phoneMasked && (
                <div className="tg-drawer-sub">{telegramAccounts[0].phoneMasked}</div>
              )}
              <span className={`role-badge ${role}`}>{role === 'owner' ? 'Owner' : 'Agent'}</span>
            </div>
          </div>
          <button className="tg-drawer-close" onClick={() => setDrawerOpen(false)} title="Close menu" aria-label="Close navigation menu">
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="tg-drawer-content">
          <div className="tg-drawer-section">
            <div className="tg-drawer-section-title">
              <PhoneIcon size={14} />
              <span>Connected accounts ({telegramAccounts.length})</span>
            </div>
            {telegramAccounts.length === 0 ? (
              <p className="tg-drawer-empty">No Telegram accounts connected.</p>
            ) : (
              <div className="tg-drawer-accounts">
                {telegramAccounts.map((acc) => (
                  <div
                    key={acc._id}
                    className={`tg-drawer-account-item ${selectedAccountId === acc._id ? 'selected' : ''}`}
                    role="button"
                    tabIndex={0}
                    aria-label={`Select ${acc.displayName || acc.phoneMasked || acc.telegramUserId}`}
                    onClick={() => {
                      setSelectedAccountId(acc._id);
                      setDrawerOpen(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedAccountId(acc._id);
                        setDrawerOpen(false);
                      }
                    }}
                  >
                    <div className="tg-drawer-account-left">
                      <Avatar
                        name={acc.displayName || acc.phoneMasked || acc.telegramUserId}
                        id={acc.telegramUserId}
                        photoUrl={getCachedAvatar(acc.telegramUserId || acc._id)}
                        size={34}
                      />
                      <div className="tg-acc-meta">
                        <div className="tg-acc-name">{acc.displayName || `Account ${acc.phoneMasked || ''}`}</div>
                        <div className="tg-acc-sub">
                          {acc.phoneMasked || 'Telegram'}
                          <span className="tg-acc-id">ID {acc.telegramUserId}</span>
                        </div>
                      </div>
                    </div>
                    {(() => {
                      const st = accountStatuses[String(acc._id)] || 'connecting';
                      return (
                        <span
                          className={`tg-acc-status ${
                            st === 'live' ? 'live' : st === 'waiting' ? 'waiting' : 'offline'
                          }`}
                          title={
                            st === 'live'
                              ? 'Live connection active'
                              : st === 'waiting'
                                ? 'Waiting for network'
                                : 'Connecting to Telegram'
                          }
                        >
                          <span
                            className={
                              st === 'live'
                                ? 'live-pulse-dot'
                                : st === 'waiting'
                                  ? 'waiting-dot'
                                  : 'offline-dot'
                            }
                          />
                          {st === 'live' ? 'Live' : st === 'waiting' ? 'Waiting' : 'Connecting'}
                        </span>
                      );
                    })()}
                    <button
                      className="tg-unlink-btn"
                      title="Disconnect account"
                      disabled={unlinkingId === acc._id}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleUnlink(acc._id, acc.displayName || acc.phoneMasked || acc.telegramUserId);
                      }}
                    >
                      {unlinkingId === acc._id ? (
                        <span className="inline-btn-spinner dark" />
                      ) : (
                        <TrashIcon size={14} />
                      )}
                    </button>
                  </div>
                ))}
              </div>
            )}


            <div className="tg-drawer-section">
              <div className="tg-drawer-section-title">
                <span>Translation</span>
              </div>
              <select
                className="tg-search-input"
                style={{ width: '100%' }}
                defaultValue={(() => { try { return localStorage.getItem('rd_translation_lang') || ''; } catch { return ''; } })()}
                onChange={(e) => {
                  const v = e.target.value;
                  try {
                    if (v) localStorage.setItem('rd_translation_lang', v);
                    else localStorage.removeItem('rd_translation_lang');
                    Object.keys(localStorage).filter((k) => k.startsWith('rd_tr_')).forEach((k) => localStorage.removeItem(k));
                  } catch {}
                }}
              >
                <option value="">Auto (device language)</option>
                <option value="en">English</option>
                <option value="zh">Chinese (Simplified)</option>
                <option value="ru">Russian</option>
                <option value="es">Spanish</option>
                <option value="fr">French</option>
                <option value="de">German</option>
                <option value="ar">Arabic</option>
                <option value="tr">Turkish</option>
                <option value="hi">Hindi</option>
                <option value="ja">Japanese</option>
                <option value="ko">Korean</option>
                <option value="pt">Portuguese</option>
                <option value="it">Italian</option>
              </select>
              <p style={{ fontSize: 12, opacity: 0.7, marginTop: 6 }}>
                Incoming messages are translated automatically. Unlimited, no quota.
              </p>
            </div>

            <div className="tg-drawer-section">
              <div className="tg-drawer-section-title">
                <span>Daily stats panel</span>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 13, cursor: 'pointer' }}>
                <span>Show right-side daily counters</span>
                <input
                  type="checkbox"
                  checked={dailyStatsOpen}
                  onChange={() => toggleDailyStats()}
                />
              </label>
              <p style={{ fontSize: 12, opacity: 0.7, marginTop: 6 }}>
                Counts new clients, archived new clients, and transferred clients for today.
              </p>
            </div>

            {onAddTelegram && (
              <button
                className="secondary-btn small-btn full-width drawer-add-account"
                onClick={() => { setDrawerOpen(false); onAddTelegram(); }}
              >
                Add another account
              </button>
            )}
          </div>

          <div className="tg-drawer-section">
            <div className="tg-drawer-section-title">
              <span>Telegram connection</span>
            </div>
            <div className={`tg-drawer-status-card ${connKind === 'live' ? '' : connKind === 'offline' ? 'is-offline' : 'is-waiting'}`}>
              <div className="tg-drawer-status-row">
                <span className={connKind === 'live' ? 'live-pulse-dot' : connKind === 'offline' ? 'offline-dot' : 'waiting-dot'} />
                <span className="tg-drawer-status-label">
                  {connKind === 'live'
                    ? `Live · ${connectedAccounts} account${connectedAccounts === 1 ? '' : 's'} connected`
                    : connKind === 'partial'
                      ? `${connectedAccounts} of ${totalAccounts} accounts connected`
                      : connKind === 'offline'
                        ? onlineNow
                          ? 'Telegram offline'
                          : 'Waiting for network…'
                        : connKind === 'server'
                          ? 'Server unreachable'
                          : 'Reconnecting…'}
                </span>
              </div>
              <p>{connDetail}</p>
              {connKind !== 'live' && (
                <button
                  type="button"
                  className="secondary-btn small-btn drawer-retry-btn"
                  onClick={retryConnection}
                  disabled={retryingConnection}
                >
                  {retryingConnection ? 'Retrying…' : 'Retry now'}
                </button>
              )}
            </div>
          </div>

          {role === 'owner' && (
            <div className="tg-drawer-section">
              <div className="tg-drawer-section-title">
                <BuildingIcon size={14} />
                <span>Chat visibility</span>
              </div>
              <div className="scope-toggle">
                <button className={scope === 'all' ? 'active' : ''} onClick={() => setScope('all')}>
                  Org-Wide
                </button>
                <button className={scope === 'mine' ? 'active' : ''} onClick={() => setScope('mine')}>
                  My Chats
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {missingSessionAccounts.length > 0 && (
        <div className="error-box session-warning-banner" role="alert">
          <span>
            Could not connect to Telegram for{' '}
            {missingSessionAccounts
              .map((a: any) => a.displayName || a.phoneMasked || a.telegramUserId)
              .join(', ')}
            . The local Telegram session is missing. Please re-link the account.
          </span>
          {onAddTelegram && (
            <button className="secondary-btn small-btn" onClick={onAddTelegram}>
              Re-link
            </button>
          )}
        </div>
      )}
      <aside className="chat-list-panel">
        {/* Always-visible health dots: green = connected, yellow = checking,
            red = offline. No banner, no labels. */}
        <div className='conn-status-strip' role='status' aria-live='polite'>
            <span
              className={'conn-status-pill ' + (totalAccounts === 0 ? 'neutral' : connectedAccounts >= totalAccounts ? 'green' : connectedAccounts > 0 ? 'yellow' : 'red')}
              title={`Telegram: ${connectedAccounts}/${totalAccounts} connected`}
            >
              <span className='conn-status-dot' />
            </span>
            <span
              className={`conn-status-pill ${serverReachable === null ? 'yellow' : serverReachable ? 'green' : 'red'}`}
              title={serverReachable === null ? 'Server: checking...' : serverReachable ? 'Server: connected' : 'Server: unreachable'}
            >
              <span className='conn-status-dot' />
            </span>
            {connKind !== 'live' && (
              <button type='button' className='conn-strip-retry' onClick={retryConnection} disabled={retryingConnection} title='Retry'>
                {retryingConnection ? <span className='inline-btn-spinner dark' /> : <RefreshIcon size={14} />}
              </button>
            )}
        </div>
        <div className="chat-list-header">
          <div className="list-title-row">
            <button
              className="tg-hamburger-btn"
              onClick={() => setDrawerOpen(true)}
              title="Open navigation menu"
              aria-label="Open navigation menu"
            >
              <MenuIcon size={18} />
            </button>
            <h1 className="list-title">Inbox</h1>
            <button
              type="button"
              className={`icon-btn${loadingChats ? ' is-loading' : ''}`}
              onClick={() => { loadChats(true); fetchRepeatedIds(true); }}
              title="Refresh conversations"
              aria-label="Refresh conversations"
              disabled={loadingChats}
            >
              <RefreshIcon size={16} />
            </button>
            <span className="list-count">
              {filteredChats.length} {filteredChats.length === 1 ? 'chat' : 'chats'}
            </span>
            {lastSyncedAt && (
              <span className="list-synced" title="Last successful sync">
                Updated {formatAgo(lastSyncedAt)}
              </span>
            )}
          </div>

          <div className="tg-search-row">
            <div className="tg-search-input-wrap">
              <SearchIcon size={16} className="tg-search-icon" />
              <input
                className="tg-search-input"
                placeholder="Search conversations"
                aria-label="Search conversations"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {isSearching ? (
                <span className="inline-btn-spinner dark tg-search-spinner" />
              ) : query ? (
                <button className="tg-search-clear" onClick={() => setQuery('')} aria-label="Clear search">
                  <CloseIcon size={13} />
                </button>
              ) : null}
            </div>
          </div>

          {/* Top Banner Counter: Shows how many clients are repeated */}
          {repeatedClientCount > 0 && (
            <div
              className={`repeated-top-counter-bar ${filter === 'repeated' ? 'is-active-filter' : ''}`}
              onClick={() => setFilter(filter === 'repeated' ? 'all' : 'repeated')}
              title={filter === 'repeated' ? 'Click to show all chats' : 'Click to view all repeated chats'}
            >
              <div className="repeated-counter-left">
                <RepeatIcon size={14} className="repeated-counter-icon" />
                <span>
                  <strong>
                    {repeatedClientCount} repeated {repeatedClientCount === 1 ? 'chat' : 'chats'}
                  </strong>{' '}
                  across accounts
                </span>
              </div>
              <span className="repeated-counter-action">
                {filter === 'repeated' ? 'Show all' : 'View all'}
              </span>
            </div>
          )}

          {/* Multi-account switcher tabs to toggle or view all connected accounts */}
          {telegramAccounts.length > 1 && (
            <div className="tg-account-tabs">
              <button
                className={`tg-account-pill ${!selectedAccountId ? 'active' : ''}`}
                onClick={() => setSelectedAccountId(null)}
              >
                All Accounts
              </button>
              {telegramAccounts.map((acc) => (
                <button
                  key={acc._id}
                  className={`tg-account-pill ${selectedAccountId === acc._id ? 'active' : ''}`}
                  onClick={() => setSelectedAccountId(acc._id)}
                >
                  {acc.displayName || acc.phoneMasked || 'Account'}
                </button>
              ))}
            </div>
          )}

          <div className="filter-tabs tg-filter-tabs">
            {([
              { key: 'all', label: 'All' },
              { key: 'unread', label: 'Unread' },
              { key: 'mine', label: 'Mine' },
              { key: 'repeated', label: 'Repeated' },
              { key: 'transferred', label: 'Transferred' },
              { key: 'blocked', label: 'Blocked' },
              { key: 'archived', label: 'Archived' },
            ] as Array<{ key: Filter; label: string }>).map(({ key, label }) => {
              // Same numbers the tab will show — see chatCounts above.
              const count = chatCounts[key];
              return (
                <button
                  key={key}
                  className={filter === key ? 'active' : ''}
                  onClick={() => setFilter(key)}
                >
                  {label}
                  {count > 0 && (
                    <span
                      className={`filter-pill-badge-count${key === 'repeated' ? ' red' : ''}`}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {filter === 'transferred' && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                {transferScan
                  ? `Scanning older chats… ${transferScan.done}/${transferScan.total}`
                  : 'Chats containing t.me/ links'}
              </span>
              <button
                type="button"
                className="secondary-btn small-btn"
                onClick={startTransferHistoryScan}
              >
                {transferScan ? 'Stop scan' : 'Scan older chats'}
              </button>
            </div>
          )}
        </div>

        {syncProgress && syncProgress.total > 0 && (
          <div className="sync-progress-bar" role="status" aria-live="polite">
            <span className="sync-progress-text">
              Re-syncing with Telegram… {syncProgress.done}/{syncProgress.total} chats
            </span>
            <div className="sync-progress-track">
              <div
                className="sync-progress-fill"
                style={{ transform: `scaleX(${Math.min(1, syncProgress.done / syncProgress.total)})` }}
              />
            </div>
          </div>
        )}

        <ul className="chat-items" ref={chatListRef}>
          {loadingChats && chats.length === 0 ? (
            // Only replace the list with skeletons on a truly cold start.
            // A manual refresh keeps the existing rows visible.
            <ChatSkeletons count={8} />
          ) : filteredChats.length === 0 ? (
            <li className="no-chats-msg">
              <p>
                {query.trim()
                  ? `No conversations match “${query.trim()}”.`
                  : filter === 'all'
                    ? connKind === 'live'
                      ? 'No conversations yet.'
                      : 'Connecting… your saved conversations will appear here.'
                    : 'Nothing in this view.'}
              </p>
            </li>
          ) : (
            <>
              {virtualPaddingTop > 0 && (
                <li aria-hidden="true" style={{ height: `${virtualPaddingTop}px` }} />
              )}
              {filteredChats.slice(virtualStart, virtualEnd).map((chat) => {
                const chatId = chat._id || chat.externalChatId;
                return (
                  <ChatItem
                    key={chatId}
                    chat={chat}
                    isSelected={chat._id === selectedChatId || chat.externalChatId === selectedChatId}
                    isRepeated={repeatedChatIds.has(chatId)}
                    collisionInfo={collisionMap.get(chatId)}
                    scope={scope}
                    onSelect={handleSelectChat}
                  />
                );
              })}
              {virtualPaddingBottom > 0 && (
                <li aria-hidden="true" style={{ height: `${virtualPaddingBottom}px` }} />
              )}
            </>
          )}
          {hasMoreChats && !loadingChats && (
            <li className="load-more-row">
              <button className="secondary-btn small-btn" onClick={loadMoreChats} disabled={loadingMoreChats}>
                {loadingMoreChats ? 'Loading…' : 'Load more'}
              </button>
            </li>
          )}
        </ul>
      </aside>

      <main className="thread-view-panel">
        {selectedChatId && selectedChat ? (
          <ChatThread
            key={selectedChatId}
            chat={selectedChat}
            telegramAccounts={telegramAccounts}
            serverRepeatedIds={serverRepeatedIds}
            serverCollisionMap={serverCollisionMap}
            totalRepeatedCount={repeatedClientCount}
            role={role}
            templates={templates}
            showTemplates={showTemplates}
            setShowTemplates={setShowTemplates}
            setShowCreateTemplate={setShowCreateTemplate}
            onDeleteTemplate={async (id) => {
              try {
                syncQueueEnqueue('template', id, 'delete', { action: 'delete', id }).catch(() => {});
                await api.deleteTemplate(id);
                setTemplates((prev) => prev.filter((t) => t._id !== id));
              } catch (err: any) {
                notify(err?.message || 'Failed to delete template');
              }
            }}
            onDeleteAllTemplates={async () => {
              if (!templates.length) return;
              if (!window.confirm('Delete all templates?')) return;
              try {
                await Promise.all(templates.map((t) => api.deleteTemplate(t._id)));
                setTemplates([]);
              } catch (err: any) {
                notify(err?.message || 'Failed to delete templates');
              }
            }}
            toggleNotes={() => setShowNotes(!showNotes)}
            onToggleArchive={() => handleToggleArchive(selectedChat._id, Boolean(selectedChat.isArchived))}
            onChatTransferred={(options) => markChatAsTransferred(selectedChat, options)}
            onMessageSent={(preview, direction, at) => {
              // The optimistic row update (plus the live outgoing update) is
              // enough; a full dialog refresh after every send was hammering
              // slow connections. Let the normal refresh cadence reconcile.
              if (preview) {
                setChats((prev) => prev.map((c) => (c._id === selectedChat._id || c.externalChatId === selectedChat.externalChatId)
                  ? {
                      ...c,
                      lastMessagePreview: preview,
                      lastMessageDirection: direction || c.lastMessageDirection,
                      lastMessageSenderName: direction === 'out' ? undefined : c.lastMessageSenderName,
                      lastMessageAt: at || c.lastMessageAt,
                    }
                  : c));
              }
            }}
            notify={notify}
            onBack={() => setSelectedChatId(null)}
          />
        ) : (
          <div className="thread-empty-wrapper">
            <div className="thread-empty-card">
              <div className="thread-empty-emblem-wrap">
                <div className="thread-empty-emblem">
                  <BrandMark size={26} />
                </div>
              </div>

              <div className={`thread-empty-status-pill ${connectedAccounts > 0 ? '' : 'offline'}`}>
                <span className={connectedAccounts > 0 ? 'live-pulse-dot' : 'offline-dot'} />
                <span>{connectedAccounts > 0 ? 'Live Telegram sync' : 'Viewing saved history'}</span>
              </div>

              <h2 className="thread-empty-title">Select a conversation</h2>
              <p className="thread-empty-subtitle">
                Pick a client or lead to read the thread, answer property requests, and keep the
                dossier up to date.
              </p>

              <div className="thread-empty-hints">
                <div className="thread-empty-hint-chip">
                  <strong>{chatCounts.all}</strong>
                  <span>conversations</span>
                </div>
                <div className="thread-empty-hint-chip">
                  <strong>{unreadCount}</strong>
                  <span>unread</span>
                </div>
                <div className="thread-empty-hint-chip">
                  <strong>{repeatedClientCount}</strong>
                  <span>repeated chats</span>
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {showNotes && selectedChat && (
        <ContactNotesDrawer
          contactId={selectedChat.contactId?._id}
          contactInfo={selectedChat.contactId}
          onClose={() => setShowNotes(false)}
          notify={notify}
        />
      )}

      {showCreateTemplate && (
        <div className="modal-overlay">
          <div className="modal-card">
            <h3>Create Shared Quick-Reply Template</h3>
            <form onSubmit={handleCreateTemplate}>
              <label>
                Template Title
                <input
                  placeholder="e.g. Property photos"
                  value={newTemplateTitle}
                  onChange={(e) => setNewTemplateTitle(e.target.value)}
                  required
                />
              </label>
              <label>
                Caption / Message
                <textarea
                  rows={3}
                  placeholder="Optional caption..."
                  value={newTemplateBody}
                  onChange={(e) => setNewTemplateBody(e.target.value)}
                  required={newTemplateFiles.length === 0}
                />
              </label>
              <label>
                Group Photos (optional)
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  onChange={(e) => {
                    const files = Array.from(e.target.files || []).slice(0, 10);
                    setNewTemplateFiles(files);
                  }}
                />
              </label>
              {newTemplateFiles.length > 0 && (
                <div className="template-media-preview">
                  {newTemplateFiles.map((f, i) => (
                    <div key={`${f.name}-${i}`} className="template-media-chip">
                      <span>{f.name}</span>
                      <button type="button" aria-label="Remove image" onClick={() => setNewTemplateFiles((prev) => prev.filter((_, idx) => idx !== i))}>
                        <CloseIcon size={12} />
                      </button>
                    </div>
                  ))}
                  <div className="template-media-hint">Images will be uploaded to Telegram Saved Messages and stored for one-click send.</div>
                </div>
              )}
              <div className="button-group">
                <button type="submit" className="primary-btn" disabled={creatingTemplate}>
                  {creatingTemplate ? 'Saving…' : 'Save Template'}
                </button>
                <button type="button" className="secondary-btn" onClick={() => { setShowCreateTemplate(false); setNewTemplateFiles([]); }} disabled={creatingTemplate}>
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {dailyStatsOpen && (
        <aside className="daily-stats-panel" aria-label="Daily stats">
          <div className="daily-stats-header">
            <strong>Today</strong>
            <div className="daily-stats-header-actions">
              <button
                type="button"
                className="icon-btn daily-stats-refresh"
                onClick={() => { refreshDailyStats(); }}
                title="Refresh counters"
                aria-label="Refresh counters"
              >
                <RefreshIcon size={15} />
              </button>
              <button
                type="button"
                className="icon-btn daily-stats-refresh"
                onClick={resetDailyStats}
                title="Reset today's counters"
                aria-label="Reset today's counters"
              >
                <ResetIcon size={15} />
              </button>
            </div>
          </div>
          <div className="daily-stats-grid">
            {([
              { key: 'incoming', label: 'New clients', stat: dailyStats.incoming },
              { key: 'archived', label: 'Archived', stat: dailyStats.archived },
              { key: 'transferred', label: 'Transferred', stat: dailyStats.transferred },
            ] as const).map(({ key, label, stat }) => (
              <div key={key} className="daily-stat-card">
                <div className="daily-stat-value-wrap" tabIndex={0} aria-label={`${label}: ${stat.count}`}>
                  <span className="daily-stats-value">{stat.count}</span>
                  <div className="daily-stat-tooltip" role="tooltip">
                    <div className="daily-stat-tooltip-title">{label} today</div>
                    {stat.names.length > 0 ? (
                      <ul className="daily-stat-tooltip-list">
                        {stat.names.map((name, i) => (
                          <li key={`${name}-${i}`} title={name}>{name}</li>
                        ))}
                      </ul>
                    ) : (
                      <div className="daily-stat-tooltip-empty">No clients recorded yet</div>
                    )}
                  </div>
                </div>
                <span className="daily-stats-label">{label}</span>
              </div>
            ))}
          </div>
          <p className="daily-stats-note">Resets at midnight</p>
        </aside>
      )}

      {toast && (
        <div className={`app-toast ${toast.kind}`} role="status">
          <span className="app-toast-icon">
            {toast.kind === 'success' ? <CheckCheckIcon size={15} /> : <AlertTriangleIcon size={15} />}
          </span>
          <span className="app-toast-message">{toast.message}</span>
          <button className="app-toast-close" onClick={() => setToast(null)} aria-label="Dismiss">
            <CloseIcon size={13} />
          </button>
        </div>
      )}
    </div>
  );
}

function ChatThread({
  chat,
  telegramAccounts = [],
  serverRepeatedIds = new Set<string>(),
  serverCollisionMap = new Map<string, string>(),
  totalRepeatedCount,
  role,
  templates,
  showTemplates,
  setShowTemplates,
  setShowCreateTemplate,
  onDeleteTemplate,
  onDeleteAllTemplates,
  toggleNotes,
  onToggleArchive,
  onChatTransferred,
  onMessageSent,
  notify,
  onBack,
}: {
  chat: any;
  telegramAccounts?: any[];
  serverRepeatedIds?: Set<string>;
  serverCollisionMap?: Map<string, string>;
  totalRepeatedCount?: number;
  role: 'agent' | 'owner';
  templates: any[];
  showTemplates: boolean;
  setShowTemplates: (val: boolean) => void;
  setShowCreateTemplate: (val: boolean) => void;
  onDeleteTemplate: (id: string) => Promise<void> | void;
  onDeleteAllTemplates: () => Promise<void> | void;
  toggleNotes: () => void;
  onToggleArchive: () => void | Promise<void>;
  onChatTransferred: (options?: { count?: boolean }) => void;
  onMessageSent: (preview?: string, direction?: 'in' | 'out', at?: string) => void;
  notify: (message: string, kind?: 'error' | 'success') => void;
  onBack: () => void;
}) {
  const draftKey = String(chat.externalChatId || chat._id || '');
  const cacheKey = `${String(chat.telegramAccountId?._id || chat.telegramAccountId || '')}:${draftKey}`;
  const sqliteKey = chatCacheKey(chat);
  const cachedThread = threadMessageCache.get(cacheKey);
  const [messages, setMessages] = useState<any[]>(() => cachedThread?.messages ?? []);
  const { msgById, groupedItems } = useMemo(() => {
    const byId = new Map<string, any>();
    for (const m of messages) {
      const mid = String(m.telegramMessageId || m._id || '');
      if (mid) byId.set(mid, m);
    }
    const items: Array<{ kind: 'single'; msg: any } | { kind: 'album'; key: string; items: any[] }> = [];
    for (const m of messages) {
      const gid = m.groupedId ? String(m.groupedId) : '';
      const prev = items[items.length - 1];
      if (
        gid &&
        prev &&
        prev.kind === 'album' &&
        prev.items[0]?.groupedId === gid &&
        prev.items[0]?.direction === m.direction
      ) {
        prev.items.push(m);
      } else if (gid) {
        items.push({ kind: 'album', key: `album-${gid}-${m._id || m.telegramMessageId}`, items: [m] });
      } else {
        items.push({ kind: 'single', msg: m });
      }
    }
    return { msgById: byId, groupedItems: items };
  }, [messages]);
  const [translations, setTranslations] = useState<Record<string, string>>({});
  const [loadingMessages, setLoadingMessages] = useState(() => !cachedThread?.messages?.length);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadingAll, setLoadingAll] = useState(false);
  const [hasMore, setHasMore] = useState(() => cachedThread?.hasMore ?? false);
  const [totalCount, setTotalCount] = useState<number | undefined>(() => cachedThread?.total);
  const [oldestId, setOldestId] = useState<number | undefined>(() => cachedThread?.oldestId);
  const [draft, setDraftState] = useState(() => draftStore.get(draftKey)?.text ?? '');
  const [sending, setSending] = useState(false);
  const [blockPending, setBlockPending] = useState(false);
  const [archivePending, setArchivePending] = useState(false);
  const [refreshingThread, setRefreshingThread] = useState(false);
  const [pendingOutgoing, setPendingOutgoing] = useState<Array<{ id: string; text: string; at: string; failed?: boolean }>>([]);
  const [previewMedia, setPreviewMedia] = useState<{ url: string; items: string[]; index: number } | null>(null);
  const [replyingTo, setReplyingTo] = useState<any | null>(null);
  useEffect(() => {
    if (!previewMedia) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewMedia(null);
      if (e.key === 'ArrowRight' && previewMedia.items.length > 1) {
        setPreviewMedia((p) => p ? ({ ...p, index: (p.index + 1) % p.items.length, url: p.items[(p.index + 1) % p.items.length] }) : p);
      }
      if (e.key === 'ArrowLeft' && previewMedia.items.length > 1) {
        setPreviewMedia((p) => p ? ({ ...p, index: (p.index - 1 + p.items.length) % p.items.length, url: p.items[(p.index - 1 + p.items.length) % p.items.length] }) : p);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewMedia]);
  const [attachments, setAttachmentsState] = useState<DraftAttachment[]>(
    () => {
      const entry = draftStore.get(draftKey) as any;
      if (Array.isArray(entry?.attachments)) return entry.attachments;
      if (entry?.attachment) return [entry.attachment];
      return [];
    }
  );
  const [sendTranslateEnabled, setSendTranslateEnabled] = useState<boolean>(() => {
    try { return localStorage.getItem('rd_send_translate') === '1'; } catch { return false; }
  });
  const [sendTranslateLang, setSendTranslateLang] = useState<string>(() => {
    try { return localStorage.getItem('rd_send_translate_lang') || 'en'; } catch { return 'en'; }
  });
  const [translatedPreview, setTranslatedPreview] = useState<{ src: string; text: string } | null>(null);
  const [translatingPreview, setTranslatingPreview] = useState(false);

  // Windowed rendering: only a bounded slice of the message list stays in the
  // DOM. Older messages are revealed progressively as the user scrolls up,
  // keeping long threads responsive without breaking load-older/reply-jump.
  const MESSAGE_WINDOW = 120;
  const MESSAGE_PAGE = 80;
  const [renderStart, setRenderStart] = useState(0);

  // Reset the window when the thread is replaced (new chat / fresh fetch).
  useLayoutEffect(() => {
    const len = groupedItems.length;
    if (len === 0) {
      setRenderStart(0);
      return;
    }
    setRenderStart((prev) => (prev === 0 || prev > len ? Math.max(0, len - MESSAGE_WINDOW) : prev));
  }, [groupedItems.length]);

  // Prune the top of the window while the user is parked near the bottom.
  useEffect(() => {
    const len = groupedItems.length;
    if (len - renderStart <= MESSAGE_WINDOW + MESSAGE_PAGE) return;
    const area = messagesAreaRef.current;
    const nearBottom = !area || area.scrollTop + area.clientHeight >= area.scrollHeight - 240;
    if (!nearBottom) return;
    setRenderStart(len - MESSAGE_WINDOW);
    requestAnimationFrame(() => {
      if (messagesAreaRef.current) messagesAreaRef.current.scrollTop = messagesAreaRef.current.scrollHeight;
    });
  }, [groupedItems.length, renderStart]);

  // Cold-start hydration from SQLite: when the in-memory thread cache is empty
  // (e.g. after a relaunch) show the last synced messages immediately.
  useEffect(() => {
    if (cachedThread?.messages?.length) return;
    let cancelled = false;
    loadCachedMessages(sqliteKey)
      .then((rows) => {
        if (cancelled || rows.length === 0) return;
        setMessages((prev) => (prev.length > 0 ? prev : rows));
        setLoadingMessages(false);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sqliteKey]);

  // Debounced incremental write-through so the thread survives relaunch/offline
  // open without rewriting the whole thread on every new message.
  useEffect(() => {
    if (messages.length === 0) return;
    const timer = setTimeout(() => {
      cacheMessagesToDb(sqliteKey, messages, false).catch(() => {});
    }, 3000);
    return () => clearTimeout(timer);
  }, [messages, sqliteKey]);

  // Write-through so an unsent draft survives switching to another conversation.
  const setDraft = (text: string) => {
    setDraftState(text);
    const atts = ((draftStore.get(draftKey) as any)?.attachments ?? []) as DraftAttachment[];
    if (!text && atts.length === 0) draftStore.delete(draftKey);
    else draftStore.set(draftKey, { text, attachments: atts });
  };
  const setAttachments = (atts: DraftAttachment[]) => {
    setAttachmentsState(atts);
    const text = draftStore.get(draftKey)?.text ?? '';
    if (!text && atts.length === 0) draftStore.delete(draftKey);
    else draftStore.set(draftKey, { text, attachments: atts });
  };

  const fileInputRef = useRef<HTMLInputElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesAreaRef = useRef<HTMLDivElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const shouldScrollToBottomRef = useRef(true);
  const initialScrollDoneRef = useRef(false);

  const jumpToMessage = async (targetIdRaw: string | number) => {
    const targetId = String(targetIdRaw);
    const findIndex = () =>
      groupedItems.findIndex((e) => {
        const first = e.kind === 'album' ? e.items[0] : e.msg;
        return String(first.telegramMessageId || first._id || '') === targetId;
      });

    let idx = findIndex();
    let tries = 0;
    while (idx < 0 && hasMore && tries < 6) {
      await loadOlderMessagesRef.current();
      await new Promise((r) => setTimeout(r, 120));
      idx = findIndex();
      tries += 1;
    }
    if (idx >= 0 && idx < renderStart) {
      setRenderStart(Math.max(0, idx - 5));
    }
    let attempts = 0;
    const attempt = () => {
      const el = messagesAreaRef.current?.querySelector(`[data-msg-id="${targetId}"]`) as HTMLElement | null;
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('is-reply-highlight');
        setTimeout(() => el.classList.remove('is-reply-highlight'), 1400);
      } else if (attempts < 30) {
        attempts += 1;
        requestAnimationFrame(attempt);
      }
    };
    requestAnimationFrame(() => requestAnimationFrame(attempt));
  };

  // Each conversation must be read/sent through the MTProto client that owns it.
  const chatAccountId = String(chat.telegramAccountId?._id || chat.telegramAccountId || '');
  const [chatClient, setChatClient] = useState<TelegramClient | null>(null);
  const [resolvingClient, setResolvingClient] = useState<boolean>(() => Boolean(chatAccountId));

  const translationsRef = useRef(translations);
  useEffect(() => {
    translationsRef.current = translations;
  }, [translations]);

  // Auto-translate recent messages into the agent's target language.
  // Only the newest window is translated, with a small concurrency pool, so a
  // 500-message thread never floods the network/UI on open. Work pauses while
  // the window is hidden and is abandoned when the chat switches.
  useEffect(() => {
    try { if (localStorage.getItem('rd_auto_translate') === '0') return; } catch {}
    const target = getTargetLanguage();
    const pending = [...messages]
      .reverse()
      .filter((m) => {
        if (!m.text || m.text.startsWith('[')) return false;
        const id = String(m._id || m.telegramMessageId || '');
        return id && translationsRef.current[id] === undefined;
      })
      .slice(0, 12);
    if (pending.length === 0) return;

    let cancelled = false;
    let cursor = 0;
    const updates: Record<string, string> = {};
    let sinceFlush = 0;

    const flush = () => {
      if (cancelled) return;
      const batch = { ...updates };
      setTranslations((prev) => ({ ...prev, ...batch }));
    };

    const worker = async (): Promise<void> => {
      while (!cancelled) {
        if (typeof document !== 'undefined' && document.hidden) {
          // Wait for visibility instead of burning network while backgrounded.
          await new Promise((resolve) => setTimeout(resolve, 1500));
          continue;
        }
        const idx = cursor;
        if (idx >= pending.length) return;
        cursor += 1;
        const m = pending[idx];
        const id = String(m._id || m.telegramMessageId || '');
        try {
          const tr = await translateText(m.text, target);
          if (cancelled) return;
          updates[id] = tr && tr !== m.text ? tr : '';
        } catch {
          if (cancelled) return;
          updates[id] = '';
        }
        sinceFlush += 1;
        if (sinceFlush >= 4) {
          sinceFlush = 0;
          flush();
        }
      }
    };

    const concurrency = Math.min(3, pending.length);
    Promise.all(Array.from({ length: concurrency }, () => worker())).then(flush);

    return () => { cancelled = true; };
  }, [messages]);

  // Outgoing messages belong to the viewer only when this chat's account is one
  // of their own linked accounts. Otherwise they were sent by the account owner.
  const isOwnAccount = telegramAccounts.some((a: any) => String(a._id) === chatAccountId);
  const outgoingSenderType: 'agent' | 'owner' =
    role === 'owner' && isOwnAccount ? 'owner' : 'agent';

  useEffect(() => {
    let cancelled = false;
    setChatClient(null);
    if (!chatAccountId) {
      setResolvingClient(false);
      return;
    }
    setResolvingClient(true);
    getLiveClient(chatAccountId)
      .then((client) => {
        if (!cancelled) {
          setChatClient(client && client.connected ? client : null);
          setResolvingClient(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setChatClient(null);
          setResolvingClient(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [chatAccountId]);

  // Repeated detection is server-authoritative: GET /chats/repeated-ids scans
  // DB chats across accounts and returns a set of repeated chat ids (both _id
  // and externalChatId) plus per-chat collision labels. Reading the server data
  // directly avoids a client-side O(n) scan of every chat per thread.
  const collisionTargets = useMemo(() => {
    if (chat.isArchived) return [];
    const id = String(chat._id || '');
    const info =
      serverCollisionMap.get(id) ??
      (chat.externalChatId ? serverCollisionMap.get(String(chat.externalChatId)) : undefined);
    if (!info) return [];
    return info.split(' & ').map((s) => s.trim()).filter(Boolean);
  }, [serverCollisionMap, chat]);

  // A chat thread shows the repeated-lead banner when the server flags the chat
  // (its contact or chat id appears in 2+ distinct Telegram accounts).
  const isRepeatedLead = Boolean(!chat.isArchived && serverRepeatedIds.has(String(chat._id || chat.externalChatId || '')));

  // Mark this conversation as read on Telegram too, so the phone/other clients
  // reflect the read state (CRM -> Telegram sync).
  useEffect(() => {
    if (!chatClient || messages.length === 0) return;
    const entity = chat.inputEntity || chat.entity;
    if (!entity) return;
    chatClient.markAsRead(entity).catch(() => {});
  }, [chatClient, messages.length, chat.inputEntity, chat.entity]);

  const applyResolvedSenders = (resolvedBySenderId: Record<string, string>) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.senderName || !m.senderId) return m;
        const name = resolvedBySenderId[String(m.senderId)];
        return name ? { ...m, senderName: name } : m;
      })
    );
  };

  const fetchMessages = async (isInitial = false, merge = false) => {
    try {
      const hasCached = Boolean(threadMessageCache.get(cacheKey)?.messages?.length);
      if (isInitial && !hasCached) {
        setLoadingMessages(true);
        shouldScrollToBottomRef.current = true;
        initialScrollDoneRef.current = false;
      } else if (isInitial && hasCached) {
        setRefreshingThread(true);
      }
      let msgs: any[] = [];
      let nextHasMore = false;
      let nextTotal: number | undefined = undefined;
      let nextOldestId: number | undefined = undefined;
      const peer =
        chat.entity ||
        chat.inputEntity ||
        chat.contactId?.username ||
        chat.externalChatId ||
        chat.contactId?.telegramUserId;

      const peerIsZero = typeof peer === 'number' ? peer === 0 : String(peer).trim() === '0';
      if (chatClient && chatClient.connected && peer && !peerIsZero) {
        const res = await fetchLiveTelegramMessages(
          chatClient,
          peer,
          { limit: 100, onSendersResolved: applyResolvedSenders },
          (msgId, dataUrl) => {
            setMessages((prev) =>
              prev.map((m) => (m.telegramMessageId === msgId ? { ...m, mediaRef: dataUrl } : m))
            );
            const mediaKey = `msg_${sqliteKey}_${msgId}`;
            storeMediaDataUrl(mediaKey, dataUrl)
              .then((url) => {
                if (!url) return;
                setMessages((prev) =>
                  prev.map((m) => (m.telegramMessageId === msgId ? { ...m, mediaRef: url } : m))
                );
              })
              .catch(() => {});
          }
        );
        const readOutboxMaxId = Number((chat as any)?.readOutboxMaxId || 0);
        msgs = res.messages.map((m: any) => {
          const base = m.direction === 'out' ? { ...m, senderType: outgoingSenderType } : m;
          if (base.direction === 'out' && readOutboxMaxId > 0) {
            const idNum = Number(base.telegramMessageId || base._id);
            if (Number.isFinite(idNum) && idNum <= readOutboxMaxId) base._read = true;
          }
          return base;
        });
        nextHasMore = res.hasMore;
        nextTotal = res.total;
        nextOldestId = res.oldestId;
        setHasMore(nextHasMore);
        setTotalCount(nextTotal);
        setOldestId(nextOldestId);
      }

      if (!msgs || msgs.length === 0) {
        const res = await api.chatMessages(chat._id).catch(() => ({ messages: [] }));
        msgs = res.messages || [];
        nextHasMore = msgs.length >= 100;
        nextOldestId = msgs.length > 0 ? new Date(msgs[0].sentAt).getTime() : undefined;
        setHasMore(nextHasMore);
        if (nextOldestId !== undefined) setOldestId(nextOldestId);
      }

      if (msgs.length > 0 || !resolvingClient) {
        if (merge && msgs.length > 0) {
          setMessages((prev) => {
            const ids = new Set(prev.map((m: any) => String(m.telegramMessageId || m._id)));
            const merged = [...prev];
            for (const m of msgs) {
              const id = String(m.telegramMessageId || m._id);
              if (!ids.has(id)) { merged.push(m); ids.add(id); }
            }
            merged.sort((a: any, b: any) => {
              const ta = new Date(a.sentAt || 0).getTime();
              const tb = new Date(b.sentAt || 0).getTime();
              if (ta !== tb) return ta - tb;
              return String(a.telegramMessageId || a._id).localeCompare(String(b.telegramMessageId || b._id));
            });
            return merged;
          });
        } else {
          setMessages(msgs);
        }
        if (!chat.isArchived && !chat.isTransferred && !isEverTransferred(chat._id) && !isEverTransferred(chat.externalChatId) && msgs.some((m) => containsTmeLink(m.text))) {
          // Historical detection: flag the chat, but never inflate today's counter.
          onChatTransferred({ count: false });
        }
        if (msgs.length > 0) {
          threadMessageCache.set(cacheKey, {
            messages: msgs,
            hasMore: nextHasMore,
            oldestId: nextOldestId,
            total: nextTotal,
          });
        }
      }
      syncQueueEnqueue('read', chat._id, 'patch', {}).catch(() => {});
      api.markChatRead(chat._id).catch(() => { });
    } catch (err) {
      console.warn('Error loading messages:', err);
      try {
        const res = await api.chatMessages(chat._id).catch(() => ({ messages: [] }));
        const dbMsgs = res.messages || [];
        if (dbMsgs.length > 0 || !resolvingClient) {
          setMessages(dbMsgs);
        }
      } catch { }
    } finally {
      // Keep showing skeletons while the MTProto client is still connecting
      // and we don't have messages yet, so we don't flash "No messages yet".
      setRefreshingThread(false);
      if (isInitial && !resolvingClient) {
        setLoadingMessages(false);
      } else if (!isInitial) {
        setLoadingMessages(false);
      }
    }
  };

  const loadOlderMessages = async () => {
    if (loadingMore || !hasMore || !oldestId) return;
    const peer = chat.entity || chat.inputEntity || chat.externalChatId;

    setLoadingMore(true);
    shouldScrollToBottomRef.current = false;
    const prevScrollHeight = messagesAreaRef.current?.scrollHeight || 0;
    const prevScrollTop = messagesAreaRef.current?.scrollTop || 0;

    try {
      // Live Telegram path
      const peerIsZero = typeof peer === 'number' ? peer === 0 : String(peer).trim() === '0';
      if (chatClient && chatClient.connected && peer && !peerIsZero) {
        const res = await fetchLiveTelegramMessages(
          chatClient,
          peer,
          { limit: 100, offsetId: oldestId, onSendersResolved: applyResolvedSenders },
          (msgId, dataUrl) => {
            setMessages((prev) =>
              prev.map((m) => (m.telegramMessageId === msgId ? { ...m, mediaRef: dataUrl } : m))
            );
            const mediaKey = `msg_${sqliteKey}_${msgId}`;
            storeMediaDataUrl(mediaKey, dataUrl)
              .then((url) => {
                if (!url) return;
                setMessages((prev) =>
                  prev.map((m) => (m.telegramMessageId === msgId ? { ...m, mediaRef: url } : m))
                );
              })
              .catch(() => {});
          }
        );

        if (res.messages && res.messages.length > 0) {
          const olderMessages = res.messages.map((m: any) =>
            m.direction === 'out' ? { ...m, senderType: outgoingSenderType } : m
          );
          setMessages((prev) => {
            const existingIds = new Set(prev.map((m) => m.telegramMessageId || m._id));
            const newUnique = olderMessages.filter((m) => !existingIds.has(m.telegramMessageId || m._id));
            return [...newUnique, ...prev];
          });
          if (!chat.isArchived && !chat.isTransferred && !isEverTransferred(chat._id) && !isEverTransferred(chat.externalChatId) && olderMessages.some((m) => containsTmeLink(m.text))) {
            // Older pages are historical; mark only, never count as today's.
            onChatTransferred({ count: false });
          }
          setHasMore(res.hasMore);
          if (res.oldestId) setOldestId(res.oldestId);
          if (res.total) setTotalCount(res.total);

          requestAnimationFrame(() => {
            if (messagesAreaRef.current) {
              const newScrollHeight = messagesAreaRef.current.scrollHeight;
              messagesAreaRef.current.scrollTop = newScrollHeight - prevScrollHeight + prevScrollTop;
            }
          });
        } else {
          setHasMore(false);
        }
        return;
      }

      // Server DB path (no live session): paginate by sentAt timestamp
      const res = await api.chatMessages(chat._id, oldestId, 100).catch(() => ({ messages: [] }));
      const older = res.messages || [];
      if (older.length > 0) {
        setMessages((prev) => {
          const existingIds = new Set(prev.map((m) => m.telegramMessageId || m._id));
          const newUnique = older.filter((m) => !existingIds.has(m.telegramMessageId || m._id));
          return [...newUnique, ...prev];
        });
        setHasMore(older.length >= 100);
        if (older.length > 0) setOldestId(new Date(older[0].sentAt).getTime());

        requestAnimationFrame(() => {
          if (messagesAreaRef.current) {
            const newScrollHeight = messagesAreaRef.current.scrollHeight;
            messagesAreaRef.current.scrollTop = newScrollHeight - prevScrollHeight + prevScrollTop;
          }
        });
      } else {
        setHasMore(false);
      }
    } catch (err) {
      console.warn('Error loading older messages:', err);
    } finally {
      setLoadingMore(false);
    }
  };

  const loadEntireHistory = async () => {
    if (loadingAll || !hasMore) return;
    setLoadingAll(true);
    shouldScrollToBottomRef.current = false;
    let currentOldestId = oldestId;
    let keepGoing = true;
    const peer = chat.entity || chat.inputEntity || chat.externalChatId;

    while (keepGoing && currentOldestId && chatClient && chatClient.connected && peer) {
      try {
        const res = await fetchLiveTelegramMessages(
          chatClient,
          peer,
          { limit: 100, offsetId: currentOldestId, onSendersResolved: applyResolvedSenders },
          (msgId, dataUrl) => {
            setMessages((prev) =>
              prev.map((m) => (m.telegramMessageId === msgId ? { ...m, mediaRef: dataUrl } : m))
            );
            const mediaKey = `msg_${sqliteKey}_${msgId}`;
            storeMediaDataUrl(mediaKey, dataUrl)
              .then((url) => {
                if (!url) return;
                setMessages((prev) =>
                  prev.map((m) => (m.telegramMessageId === msgId ? { ...m, mediaRef: url } : m))
                );
              })
              .catch(() => {});
          }
        );

        if (res.messages && res.messages.length > 0) {
          const olderMessages = res.messages.map((m: any) =>
            m.direction === 'out' ? { ...m, senderType: outgoingSenderType } : m
          );
          setMessages((prev) => {
            const existingIds = new Set(prev.map((m) => m.telegramMessageId || m._id));
            const newUnique = olderMessages.filter((m) => !existingIds.has(m.telegramMessageId || m._id));
            return [...newUnique, ...prev];
          });
          if (!chat.isArchived && !chat.isTransferred && !isEverTransferred(chat._id) && !isEverTransferred(chat.externalChatId) && olderMessages.some((m) => containsTmeLink(m.text))) {
            // Older pages are historical; mark only, never count as today's.
            onChatTransferred({ count: false });
          }
          currentOldestId = res.oldestId;
          keepGoing = res.hasMore;
          if (res.oldestId) setOldestId(res.oldestId);
        } else {
          keepGoing = false;
        }
      } catch {
        keepGoing = false;
      }
    }
    setHasMore(false);
    setLoadingAll(false);
  };

  useEffect(() => {
    fetchMessages(true);

    // Live real-time incoming messages directly appended to this thread.
    // The subscription is self-healing, so a dropped socket resumes here too.
    let cleanup: (() => void) | undefined;
    if (chatAccountId) {
      cleanup = subscribeLiveTelegramUpdates(
        chatClient,
        (msg, _peerId, peerIds) => {
          if (!chatMatchesPeer(chat, peerIds)) return;
          const msgId = String(msg.id);
          const { senderId, senderName } = extractMessageSender(msg);
          const liveMsg: LiveMessage = {
            _id: msgId,
            telegramMessageId: msgId,
            direction: msg.out ? 'out' : 'in',
            senderType: msg.out ? outgoingSenderType : 'contact',
            senderId,
            senderName,
            text: msg.message || (msg.media ? '[Photo]' : ''),
            sentAt: new Date((msg.date || Date.now() / 1000) * 1000).toISOString(),
            rawMedia: msg.media,
            replyToMsgId: msg.replyTo?.replyToMsgId ? String(msg.replyTo.replyToMsgId) : undefined,
            replyQuoteText: msg.replyTo?.quoteText || undefined,
            groupedId: msg.groupedId ? String(msg.groupedId) : undefined,
          };
          setMessages((prev) => {
            // The optimistic copy appended after sending arrives here too.
            if (prev.some((m) => String(m.telegramMessageId) === msgId)) return prev;
            const area = messagesAreaRef.current;
            const nearBottom = !area || area.scrollTop + area.clientHeight >= area.scrollHeight - 160;
            if (nearBottom) shouldScrollToBottomRef.current = true;
            return [...prev, liveMsg];
          });
          // Mirror to the server so the owner's poll-based view sees it too.
          mirrorLiveChatToCRM(chatAccountId, chat, [liveMsg]).catch(() => {});

          if (!msg.out && isGroup && !senderName) {
            void resolveMessageSenderName(chatClient, msg).then((resolvedName) => {
              if (!resolvedName) return;
              setMessages((prev) =>
                prev.map((m) =>
                  String(m.telegramMessageId) === msgId && !m.senderName
                    ? { ...m, senderName: resolvedName }
                    : m
                )
              );
              mirrorLiveChatToCRM(chatAccountId, chat, [{ ...liveMsg, senderName: resolvedName }]).catch(() => {});
            });
          }


          // Fetch attached photos in the background so they appear instantly.
          if (msg.media && chatClient) {
            Promise.race([
              chatClient.downloadMedia(msg, {}),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
            ])
              .then((buf: any) => {
                if (!buf || !buf.length) return;
                const dataUrl = bufferToDataUrl(buf);
                if (!dataUrl) return;
                setMessages((prev) =>
                  prev.map((m) =>
                    String(m.telegramMessageId) === msgId ? { ...m, mediaRef: dataUrl } : m
                  )
                );
              })
              .catch(() => {});
          }
        },
        {
          accountId: chatAccountId,
          onReadHistory: (peerIds, _stillUnread, maxId, isOutbox) => {
            if (!isOutbox || !maxId) return;
            if (!chatMatchesPeer(chat, peerIds)) return;
            setMessages((prev) =>
              prev.map((m) => {
                if (m.direction !== 'out') return m;
                const idNum = Number(m.telegramMessageId || m._id);
                if (Number.isFinite(idNum) && idNum <= maxId) return { ...m, _read: true };
                return m;
              })
            );
          },
          onReconnect: () => {
            // Pull anything that arrived while the socket was down, merging
            // into the existing history instead of replacing it.
            fetchMessages(false, true);
          },
        }
      );
    }

    return () => {
      if (cleanup) cleanup();
    };
  }, [chat._id, chat.externalChatId, chat.entity, chat.inputEntity, chatClient, resolvingClient, outgoingSenderType, chatAccountId]);

  const loadOlderMessagesRef = useRef(loadOlderMessages);
  loadOlderMessagesRef.current = loadOlderMessages;

  // Lazy-load older messages when the top sentinel scrolls into view.
  useEffect(() => {
    const sentinel = topSentinelRef.current;
    const area = messagesAreaRef.current;
    if (!sentinel || !area) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (!initialScrollDoneRef.current) return;
        if (area.scrollTop > 250) return;
        if (entries.some((e) => e.isIntersecting)) {
          loadOlderMessagesRef.current();
        }
      },
      { root: area, rootMargin: '200px 0px 0px 0px', threshold: 0 }
    );
    obs.observe(sentinel);
    return () => obs.disconnect();
  }, [hasMore, messages.length, loadingMore]);

  useLayoutEffect(() => {
    if (shouldScrollToBottomRef.current && !loadingMessages && messages.length > 0) {
      const area = messagesAreaRef.current;
      if (!initialScrollDoneRef.current && area) {
        // Instant jump on initial load so topSentinelRef is never triggered at scrollTop=0.
        area.scrollTop = area.scrollHeight;
        initialScrollDoneRef.current = true;
      } else {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
      }
    }
  }, [messages.length, loadingMessages, renderStart]);

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    files.forEach((file) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          setAttachmentsState((prev) => {
            const next = [...prev, { file, dataUrl: reader.result as string }];
            const text = draftStore.get(draftKey)?.text ?? '';
            if (!text && next.length === 0) draftStore.delete(draftKey);
            else draftStore.set(draftKey, { text, attachments: next });
            return next;
          });
        }
      };
      reader.readAsDataURL(file);
    });
    e.target.value = '';
  }

  useEffect(() => {
    if (!sendTranslateEnabled || !draft.trim()) {
      setTranslatedPreview(null);
      setTranslatingPreview(false);
      return;
    }
    const src = draft.trim();
    let cancelled = false;
    setTranslatingPreview(true);
    const timer = setTimeout(async () => {
      try {
        const out = await translateText(src, sendTranslateLang);
        if (!cancelled) {
          setTranslatedPreview({ src, text: out || src });
        }
      } finally {
        if (!cancelled) setTranslatingPreview(false);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [draft, sendTranslateEnabled, sendTranslateLang]);

  async function handleSend() {
    if ((!draft.trim() && attachments.length === 0) || sending) return;
    const rawText = draft.trim();
    const filesToSend = attachments.map((a) => a.file);
    const previewUrl = attachments[0]?.dataUrl;
    let pendingId: string | null = null;
    setSending(true);

    try {
      let textToSend = rawText;
      if (sendTranslateEnabled && rawText) {
        if (translatedPreview && translatedPreview.src === rawText) {
          textToSend = translatedPreview.text;
        } else {
          textToSend = await translateText(rawText, sendTranslateLang);
        }
      }
      const peer = chat.entity || chat.inputEntity || chat.externalChatId;
      const replyTo = replyingTo?.telegramMessageId ? Number(replyingTo.telegramMessageId) : undefined;

      // If Telegram is down, try one fast reconnect before giving up, so a
      // message is never silently dropped and recovery is immediate.
      let liveClient = chatClient;
      if ((!liveClient || !liveClient.connected) && chatAccountId) {
        try {
          liveClient = await reconnectTelegramClient(chatAccountId);
        } catch {
          liveClient = chatClient;
        }
      }

      if (liveClient && liveClient.connected && peer && (textToSend || filesToSend.length > 0)) {
        pendingId = `pending-${Date.now()}`;
        const pendingText = textToSend || (filesToSend.length > 0 ? '[Photo]' : '');
        setMessages((prev) => [
          ...prev,
          {
            _id: pendingId,
            telegramMessageId: pendingId,
            direction: 'out',
            senderType: outgoingSenderType,
            text: pendingText,
            sentAt: new Date().toISOString(),
            mediaRef: filesToSend.length > 0 ? previewUrl : undefined,
            _pending: true,
            _failed: false,
          },
        ]);
        const sent = await sendLiveTelegramMessage(liveClient, peer, {
          text: filesToSend.length > 0 ? undefined : textToSend,
          caption: filesToSend.length > 0 ? textToSend : undefined,
          files: filesToSend.length > 0 ? filesToSend : undefined,
          replyTo,
        });
        if (!chat.isArchived && containsTmeLink(textToSend)) {
          onChatTransferred();
        }
        const outgoing: LiveMessage[] = sent.map((s, idx) => ({
          ...s,
          senderType: outgoingSenderType,
          text: s.text || (idx === 0 ? textToSend : ''),
          mediaRef: filesToSend.length > 0 ? (idx === 0 ? previewUrl : '[Photo]') : s.mediaRef,
          replyToMsgId: s.replyToMsgId || (replyTo ? String(replyTo) : undefined),
        }));
        setMessages((prev) => {
          const withoutPending = prev.filter(
            (m) => String(m._id) !== pendingId && String(m.telegramMessageId) !== pendingId
          );
          const existing = new Set(withoutPending.map((m) => String(m.telegramMessageId)));
          const fresh = outgoing.filter((m) => !existing.has(String(m.telegramMessageId)));
          return fresh.length ? [...withoutPending, ...fresh] : withoutPending;
        });
        mirrorLiveChatToCRM(chatAccountId, chat, outgoing).catch(() => { });
        setReplyingTo(null);
      } else if (role === 'owner') {
        const msgId = String(Date.now());
        await api.recordOwnerReply(chat._id, textToSend || (filesToSend.length ? '[Photo]' : ''), msgId, previewUrl);
        await fetchMessages();
      } else {
        const msgId = String(Date.now());
        await api.syncMessages({
          telegramAccountId: chatAccountId,
          chatExternalId: chat.externalChatId,
          contact: {
            telegramUserId: chat.contactId?.telegramUserId,
            username: chat.contactId?.username,
            phoneNumber: chat.contactId?.phoneNumber,
          },
          messages: [
            {
              telegramMessageId: msgId,
              direction: 'out',
              senderType: 'agent',
              text: textToSend,
              mediaRef: previewUrl,
              sentAt: new Date().toISOString(),
            },
          ],
        });
        await fetchMessages();
      }

      setDraft('');
      setAttachments([]);
      setReplyingTo(null);
      const preview = filesToSend.length > 0 ? (textToSend || '[Photo]') : (textToSend || '');
      onMessageSent(preview, 'out', new Date().toISOString());
    } catch (err: any) {
      if (pendingId) {
        setMessages((prev) =>
          prev.map((m) =>
            String(m._id) === pendingId || String(m.telegramMessageId) === pendingId
              ? { ...m, _pending: false, _failed: true }
              : m
          )
        );
      }
      const errMsg = err?.message || String(err);
      if (errMsg.includes('USER_IS_BLOCKED') || errMsg.includes('YOU_BLOCKED_USER')) {
        notify('This contact has blocked you (or is blocked). The chat is now flagged.');
        chat.isBlocked = true;
        api.toggleBlockChat(chat._id, true).catch(() => { });
        onMessageSent();
      } else {
        notify(err.message || 'Failed to send message');
      }
    } finally {
      setSending(false);
    }
  }

  async function handleSendTemplate(tpl: any) {
    if (sending) return;
    const hasMedia = Array.isArray(tpl?.media) && tpl.media.length > 0;
    const text = String(tpl?.body || '').trim();
    if (!text && !hasMedia) return;

    if (!hasMedia) {
      setDraft(text);
      setShowTemplates(false);
      return;
    }

    if (!chatClient || !chatClient.connected) {
      notify('Telegram is not connected. Reconnect to send media templates.', 'error');
      return;
    }

    setSending(true);
    try {
      const peer = chat.entity || chat.inputEntity || chat.externalChatId;
      const replyTo = replyingTo?.telegramMessageId ? Number(replyingTo.telegramMessageId) : undefined;
      const sent = await sendLiveTelegramTemplate(chatClient, peer, tpl, replyTo);
      const outgoing: LiveMessage[] = sent.map((s, idx) => ({
        ...s,
        senderType: outgoingSenderType,
        text: s.text || (idx === 0 ? text : ''),
        mediaRef: hasMedia ? (idx === 0 ? (tpl.media?.[0]?.dataUrl || '[Photo]') : '[Photo]') : s.mediaRef,
        replyToMsgId: s.replyToMsgId || (replyTo ? String(replyTo) : undefined),
      }));
      setMessages((prev) => {
        const existing = new Set(prev.map((m) => String(m.telegramMessageId)));
        const fresh = outgoing.filter((m) => !existing.has(String(m.telegramMessageId)));
        return fresh.length ? [...prev, ...fresh] : prev;
      });
      mirrorLiveChatToCRM(chatAccountId, chat, outgoing).catch(() => { });
      setReplyingTo(null);
      setShowTemplates(false);
      onMessageSent(text || '[Photo]', 'out', new Date().toISOString());
      notify('Template sent', 'success');
    } catch (err: any) {
      notify(err?.message || 'Failed to send template', 'error');
    } finally {
      setSending(false);
    }
  }

  const contactName = getChatDisplayName(chat);
  const isGroup = isGroupChat(chat);
  const isBlocked = Boolean(chat.isBlocked || chat.contactId?.isBlocked);

  return (
    <div className={`chat-thread-wrapper ${isBlocked ? 'is-blocked-thread' : ''}`}>
      <div className="thread-header">
        <button
          type="button"
          className="thread-back-btn"
          onClick={onBack}
          title="Back to conversations"
          aria-label="Back to conversations"
        >
          <ChevronLeftIcon size={20} />
        </button>
        <div className="thread-contact-info">
          <Avatar
            name={contactName}
            id={chat.externalChatId || chat.contactId?.telegramUserId}
            photoUrl={chat.contactId?.avatarUrl || getCachedAvatar(chat.externalChatId || chat.contactId?.telegramUserId)}
            size={42}
          />
          <div className="thread-contact-meta">
            <div className="thread-title-row">
              <h3 className="thread-contact-title">{contactName}</h3>
              {isRepeatedLead && (
                <RepeatedIndicator collisionInfo={collisionTargets.join(' & ')} size="md" />
              )}
              {isBlocked && (
                <span className="blocked-badge" title="Blocked Contact">
                  Blocked
                </span>
              )}
              {chat.isArchived && (
                <span className="archived-badge">
                  <ArchiveIcon size={11} style={{ marginRight: '3px' }} />
                  Archived
                </span>
              )}
            </div>
            <div className="thread-contact-sub">
              {isGroup && (
                <span className="group-badge">
                  <UsersIcon size={11} />
                  {chat.entity?.participantsCount
                    ? `Group · ${chat.entity.participantsCount} members`
                    : 'Group'}
                </span>
              )}
              {chat.agentId?.displayName && (
                <span className="agent-badge">Assigned: {chat.agentId.displayName}</span>
              )}
              {chat.contactId?.username && (
                <span className="thread-username-sub">@{chat.contactId.username.replace(/^@/, '')}</span>
              )}
              {chat.contactId?.phoneNumber && (
                <span className="thread-phone-sub">{chat.contactId.phoneNumber}</span>
              )}
            </div>
          </div>
        </div>
        <div className="thread-header-actions">
          <button
            className="secondary-btn small-btn"
            onClick={async () => {
              if (refreshingThread) return;
              setRefreshingThread(true);
              try {
                await fetchMessages(true);
              } finally {
                setRefreshingThread(false);
              }
            }}
            title="Refresh messages"
            disabled={refreshingThread}
          >
            {refreshingThread ? <span className="inline-btn-spinner dark" /> : 'Refresh'}
          </button>
          <button
            className={`secondary-btn small-btn ${isBlocked ? 'unblock-action-btn' : 'block-action-btn'}`}
            disabled={blockPending}
            onClick={async () => {
              if (blockPending) return;
              if (!isBlocked) {
                const ok = window.confirm(
                  `Block ${contactName}? They will not be able to message you, and this chat will be flagged.`
                );
                if (!ok) return;
              }
              setBlockPending(true);
              try {
                const key = chatCacheKey(chat);
                cacheChatsMarkDirty(key, true).catch(() => {});
                syncQueueEnqueue('block', chat._id, 'patch', { isBlocked: !isBlocked }).catch(() => {});
                await api.toggleBlockChat(chat._id, !isBlocked);
                chat.isBlocked = !isBlocked;
                notify(isBlocked ? 'Contact unblocked' : 'Contact blocked', 'success');
                onMessageSent();
              } catch (err: any) {
                notify(err.message || 'Failed to toggle block');
              } finally {
                setBlockPending(false);
              }
            }}
          >
            {blockPending ? (
              <span className="inline-btn-spinner dark" />
            ) : isBlocked ? (
              'Unblock'
            ) : (
              'Block'
            )}
          </button>
          <button
            className="secondary-btn small-btn"
            onClick={async () => {
              if (archivePending) return;
              setArchivePending(true);
              try {
                await onToggleArchive();
              } finally {
                setArchivePending(false);
              }
            }}
            title={chat.isArchived ? 'Move to active chats' : 'Archive this conversation'}
            disabled={archivePending}
          >
            {archivePending ? (
              <span className="inline-btn-spinner dark" />
            ) : chat.isArchived ? (
              <UnarchiveIcon size={13} />
            ) : (
              <ArchiveIcon size={13} />
            )}
            <span className="btn-label">{chat.isArchived ? 'Unarchive' : 'Archive'}</span>
          </button>
          <button className="secondary-btn small-btn" onClick={toggleNotes} title="Open lead notes">
            <NotesIcon size={13} />
            <span className="btn-label">Notes</span>
          </button>
        </div>
      </div>

      {isBlocked && (
        <div className="blocked-chat-alert-banner">
          <span className="blocked-alert-icon">
            <AlertTriangleIcon size={16} />
          </span>
          <div className="blocked-alert-content">
            <strong>Blocked Contact</strong>
            <span>Messages cannot be exchanged while blocked. Click "Unblock" above if you wish to resume chatting.</span>
          </div>
        </div>
      )}

      {isRepeatedLead && (
        <div className="repeated-thread-bar">
          <div className="repeated-thread-bar-content">
            <RepeatIcon size={14} className="repeated-bar-icon" />
            <span className="repeated-bar-text">
              <strong>Repeated Lead:</strong> Also active in{' '}
              <span className="repeated-bar-targets">
                {collisionTargets.join(' • ')}
              </span>
            </span>
          </div>
          <span className="repeated-bar-hint">Coordinate replies internally</span>
        </div>
      )}

      {previewMedia && (
        <div className="media-preview-overlay" onClick={() => setPreviewMedia(null)}>
          <div className="media-preview-dialog" onClick={(e) => e.stopPropagation()}>
            <button className="media-preview-close" onClick={() => setPreviewMedia(null)} aria-label="Close media preview">
              <CloseIcon size={20} />
            </button>
            {previewMedia.items.length > 1 && (
              <>
                <button
                  className="media-preview-nav prev"
                  onClick={() => setPreviewMedia((p) => p && ({ ...p, index: (p.index - 1 + p.items.length) % p.items.length, url: p.items[(p.index - 1 + p.items.length) % p.items.length] }))}
                  aria-label="Previous image"
                ><ChevronLeftIcon size={22} /></button>
                <button
                  className="media-preview-nav next"
                  onClick={() => setPreviewMedia((p) => p && ({ ...p, index: (p.index + 1) % p.items.length, url: p.items[(p.index + 1) % p.items.length] }))}
                  aria-label="Next image"
                ><ChevronRightIcon size={22} /></button>
                <div className="media-preview-count">{previewMedia.index + 1} / {previewMedia.items.length}</div>
              </>
            )}
            <img src={previewMedia.url} alt="Preview" decoding="async" className="media-preview-img-full" />
          </div>
        </div>
      )}

      <div
        className="messages-area"
        ref={messagesAreaRef}
        aria-live="polite"
        aria-atomic="false"
        onScroll={(e) => {
          if (!initialScrollDoneRef.current) return;
          if (e.currentTarget.scrollTop <= 150) {
            loadOlderMessagesRef.current();
          }
          if (e.currentTarget.scrollTop <= 400 && renderStart > 0) {
            setRenderStart((s) => Math.max(0, s - MESSAGE_PAGE));
          }
        }}
      >
        {refreshingThread && (
          <div className="thread-refresh-bar">
            <span className="inline-btn-spinner dark" />
            <span>Refreshing from Telegram…</span>
          </div>
        )}
        {hasMore && <div ref={topSentinelRef} className="lazy-sentinel" aria-hidden="true" />}
        {hasMore && (
          <div className="load-older-banner">
            <button
              type="button"
              className="load-older-btn"
              onClick={loadOlderMessages}
              disabled={loadingMore || loadingAll}
            >
              {loadingMore ? (
                <>
                  <span className="inline-btn-spinner" /> Loading earlier messages…
                </>
              ) : (
                `Load earlier messages (${totalCount ? `${messages.length} of ${totalCount}` : `${messages.length} loaded`})`
              )}
            </button>
            <button
              type="button"
              className="load-all-btn"
              onClick={loadEntireHistory}
              disabled={loadingMore || loadingAll}
              title="Load complete conversation history from the very beginning"
            >
              {loadingAll ? 'Loading entire chat…' : 'Load entire chat'}
            </button>
          </div>
        )}

        {!hasMore && messages.length > 0 && (
          <div className="chat-beginning-indicator">
            <span>Beginning of conversation ({messages.length} messages)</span>
          </div>
        )}

        {renderStart > 0 && (
          <div
            aria-hidden="true"
            style={{ height: `${renderStart * 72}px`, flexShrink: 0 }}
          />
        )}
        {loadingMessages ? (
          <MessageSkeletons />
        ) : messages.length === 0 && resolvingClient ? (
          <div className="no-messages-placeholder">
            <span className="inline-btn-spinner dark" style={{ marginRight: 6 }} />
            Connecting to Telegram…
            <button
              type="button"
              className="secondary-btn small-btn"
              style={{ marginLeft: 10 }}
              onClick={async () => {
                if (!chatClient) return;
                try {
                  await chatClient.connect();
                  fetchMessages(true);
                } catch {}
              }}
            >
              Retry
            </button>
          </div>
        ) : messages.length === 0 ? (
          <div className="no-messages-placeholder">No messages in this chat yet. Start the conversation below.</div>
        ) : (() => {

          const isMediaPlaceholderText = (t?: string) =>
            !t || t === '[Media]' || t === '[Photo]' || t.startsWith('[Photo');

          const renderGroupSender = (msg: any, prevMsg: any) => {
            if (!isGroup || msg.direction !== 'in') return null;
            if (!msg.senderName && !msg.senderId) return null;
            const sameSenderAsPrev =
              prevMsg &&
              prevMsg.direction === 'in' &&
              (prevMsg.senderId && msg.senderId
                ? String(prevMsg.senderId) === String(msg.senderId)
                : Boolean(prevMsg.senderName && msg.senderName && prevMsg.senderName === msg.senderName));
            if (sameSenderAsPrev) return null;
            const label = getMessageSenderLabel(msg, chat);
            const colorIdx = getSenderColorIndex(String(msg.senderId || label));
            return (
              <div className={`bubble-sender-name sender-color-${colorIdx}`}>
                {label}
              </div>
            );
          };

          const renderReplyQuote = (msg: any) => {
            if (!msg.replyToMsgId) return null;
            const target = msgById.get(String(msg.replyToMsgId));
            const senderLabel = target
              ? getMessageSenderLabel(target, chat)
              : 'Replied message';
            const snippet =
              msg.replyQuoteText ||
              (target
                ? !isMediaPlaceholderText(target.text)
                  ? target.text
                  : target.mediaRef || target.rawMedia
                    ? 'Photo'
                    : 'Message'
                : `Message #${msg.replyToMsgId}`);
            return (
              <div
                className="bubble-reply-quote"
                role="button"
                tabIndex={0}
                onClick={() => { void jumpToMessage(String(msg.replyToMsgId)); }}
              >
                <span className="bubble-reply-sender">{senderLabel}</span>
                <span className="bubble-reply-snippet">{snippet}</span>
              </div>
            );
          };

          const renderTranslation = (msg: any) => {
            const id = String(msg._id || msg.telegramMessageId || '');
            const tr = id ? translations[id] : undefined;
            if (tr === undefined) {
              if (!msg.text || msg.text.startsWith('[')) return null;
              return (
                <button
                  type="button"
                  className="translate-btn"
                  onClick={async () => {
                    const t = await translateText(msg.text, getTargetLanguage());
                    setTranslations((prev) => ({ ...prev, [id]: t && t !== msg.text ? t : '' }));
                  }}
                >
                  Translate
                </button>
              );
            }
            if (!tr) return null;
            return <p className="bubble-text bubble-translation">{tr}</p>;
          };

          const visibleEntries = groupedItems.slice(renderStart);
          return visibleEntries.map((entry, entryIdx) => {
            const prevEntry = entryIdx > 0 ? visibleEntries[entryIdx - 1] : null;
            const prevMsg = prevEntry
              ? prevEntry.kind === 'album'
                ? prevEntry.items[0]
                : prevEntry.msg
              : null;

            if (entry.kind === 'album') {
              const first = entry.items[0];
              const last = entry.items[entry.items.length - 1];
              const captionMsg = entry.items.find((item) => !isMediaPlaceholderText(item.text));
              const count = entry.items.length;
              return (
                <div
                  key={entry.key}
                  data-msg-id={String(first.telegramMessageId || first._id || '')}
                  className={`message-bubble ${first.direction} is-album`}
                >
                  {renderGroupSender(first, prevMsg)}
                  {renderReplyQuote(first)}
                  <div className={`bubble-media-grid count-${Math.min(count, 4)}`}>
                    {entry.items.map((item, idx) =>
                      item.mediaRef ? (
                        <div
                          key={item._id || item.telegramMessageId || idx}
                          className="bubble-media-grid-item"
                          onClick={() => {
                            const items = entry.items.map((x: any) => x.mediaRef).filter(Boolean);
                            const index = Math.max(0, items.indexOf(item.mediaRef));
                            setPreviewMedia({ url: item.mediaRef, items, index });
                          }}
                        >
                          <img
                            src={item.mediaRef}
                            alt={`Photo ${idx + 1}`}
                            className="bubble-media-grid-img"
                            loading="lazy"
                            decoding="async"
                            onError={(e) => {
                              (e.target as HTMLElement).style.display = 'none';
                            }}
                          />
                        </div>
                      ) : (
                        <div
                          key={item._id || item.telegramMessageId || idx}
                          className="bubble-media-placeholder compact"
                        >
                          <PhotoIcon size={18} className="placeholder-icon" />
                        </div>
                      )
                    )}
                  </div>
                  {captionMsg && (
                    <>
                      <p className="bubble-text">{captionMsg.text}</p>
                      {renderTranslation(captionMsg)}
                    </>
                  )}
                  <div className="bubble-footer">
                    <button type="button" className="bubble-action-btn" onClick={() => setReplyingTo(first)} title="Reply">Reply</button>
                    <span className="msg-time">
                      {new Date(last.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </span>
                    {first.direction === 'out' && (
                      first._read ? <CheckCheckIcon size={14} className="msg-check read" /> : <span className="msg-check single" title="Sent">✓</span>
                    )}
                  </div>
                </div>
              );
            }

            const m = entry.msg;
            return (
              <div
                key={m._id || m.telegramMessageId}
                data-msg-id={String(m.telegramMessageId || m._id || '')}
                className={`message-bubble ${m.direction}`}
              >
                {renderGroupSender(m, prevMsg)}
                {renderReplyQuote(m)}
                {m.mediaRef ? (
                  <div className="bubble-media-wrapper" onClick={() => setPreviewMedia({ url: m.mediaRef, items: [m.mediaRef], index: 0 })}>
                    <img
                      src={m.mediaRef}
                      alt="Photo"
                      className="bubble-media-img"
                      loading="lazy"
                      decoding="async"
                      onError={(e) => {
                        (e.target as HTMLElement).style.display = 'none';
                      }}
                    />
                  </div>
                ) : (m.text === '[Media]' || m.text === '[Photo]' || m.text?.startsWith('[Photo')) ? (
                  <div className="bubble-media-placeholder">
                    <div className="placeholder-icon-wrap">
                      <PhotoIcon size={20} className="placeholder-icon" />
                    </div>
                    <span>Photo</span>
                  </div>
                ) : null}
                {!isMediaPlaceholderText(m.text) && (
                  <p className="bubble-text">{m.text}</p>
                )}
                {renderTranslation(m)}
                <div className="bubble-footer">
                  <button type="button" className="bubble-action-btn" onClick={() => setReplyingTo(m)} title="Reply">Reply</button>
                  <span className="msg-time">
                    {new Date(m.sentAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                  {m._pending && !m._failed && <span className="msg-pending" title="Sending…">Sending…</span>}
                  {m._failed && (
                    <button
                      type="button"
                      className="msg-retry"
                      onClick={() => {
                        setMessages((prev) => prev.filter((x) => String(x._id) !== String(m._id)));
                        setDraft(m.text || '');
                        setTimeout(() => handleSend(), 0);
                      }}
                    >
                      Failed — tap to retry
                    </button>
                  )}
                  {m.direction === 'out' && !m._pending && !m._failed && (
                    m._read ? (
                      <CheckCheckIcon size={14} className="msg-check read" />
                    ) : (
                      <span className="msg-check single" title="Sent">✓</span>
                    )
                  )}
                </div>
              </div>
            );
          });
        })()}
        <div ref={messagesEndRef} />
      </div>

      <div className="composer-wrapper">
        {replyingTo && (
          <div className="composer-reply-bar">
            <div className="composer-reply-info">
              <span className="composer-reply-title">Replying to {getMessageSenderLabel(replyingTo, chat)}</span>
              <span className="composer-reply-snippet">
                {replyingTo.text && !String(replyingTo.text).startsWith('[') ? replyingTo.text : (replyingTo.mediaRef ? 'Photo' : 'Message')}
              </span>
            </div>
            <button type="button" className="composer-reply-cancel" onClick={() => setReplyingTo(null)} title="Cancel reply">
              <CloseIcon size={14} />
            </button>
          </div>
        )}
        {attachments.length > 0 && (
          <div className="composer-attachment-preview" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {attachments.map((att, idx) => (
              <div key={`${att.file.name}-${idx}`} style={{ position: 'relative' }}>
                <img src={att.dataUrl} decoding="async" className="composer-attachment-thumb" alt={att.file.name} />
                <button
                  type="button"
                  className="composer-attachment-remove"
                  onClick={() => setAttachments(attachments.filter((_, i) => i !== idx))}
                  title="Remove attachment"
                  style={{ position: 'absolute', top: -6, right: -6 }}
                >
                  <CloseIcon size={12} />
                </button>
              </div>
            ))}
            <div className="composer-attachment-info">
              <span style={{ fontSize: '11px', color: '#64748b' }}>
                {attachments.length} photo{attachments.length > 1 ? 's' : ''} ready to send{attachments.length > 1 ? ' (album)' : ''}
              </span>
            </div>
          </div>
        )}

        {showTemplates && (
          <div className="templates-popup">
            <div className="templates-popup-header">
              <span>Quick Replies</span>
              <div className="templates-popup-actions">
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => { void onDeleteAllTemplates(); }}
                  disabled={templates.length === 0}
                >
                  Delete all
                </button>
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => {
                    setShowTemplates(false);
                    setShowCreateTemplate(true);
                  }}
                >
                  + New
                </button>
              </div>
            </div>
            <div className="templates-list">
              {templates.length === 0 ? (
                <p className="empty-templates-hint">No saved templates yet.</p>
              ) : (
                templates.map((tpl) => (
                  <div key={tpl._id} className="template-item-row">
                    <button
                      type="button"
                      className="template-item-btn"
                      onClick={() => { void handleSendTemplate(tpl); }}
                    >
                      <strong>{tpl.title}</strong>
                      <span>
                        {Array.isArray(tpl.media) && tpl.media.length > 0 ? (
                          <>
                            <PhotoIcon size={12} className="tpl-media-icon" />
                            {`${tpl.media.length} photo${tpl.media.length > 1 ? 's' : ''}${tpl.body ? ` · ${tpl.body.slice(0, 40)}` : ''}`}
                          </>
                        ) : (
                          `${(tpl.body || '').slice(0, 50)}…`
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="template-delete-btn"
                      title="Delete template"
                      onClick={(e) => { e.stopPropagation(); void onDeleteTemplate(tpl._id); }}
                    >
                      <CloseIcon size={14} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {sendTranslateEnabled && (draft.trim() || translatingPreview) && (
          <div className="composer-translate-preview" role="status" aria-live="polite">
            <span className="composer-translate-badge">
              Send as {sendTranslateLang.toUpperCase()}
            </span>
            <span className="composer-translate-text">
              {translatingPreview
                ? 'Translating…'
                : translatedPreview?.text || draft.trim()}
            </span>
          </div>
        )}

        <div className="composer-translate-bar">
          <button
            type="button"
            className={`composer-translate-toggle ${sendTranslateEnabled ? 'active' : ''}`}
            onClick={() => {
              const next = !sendTranslateEnabled;
              setSendTranslateEnabled(next);
              try { localStorage.setItem('rd_send_translate', next ? '1' : '0'); } catch {}
            }}
            title="Automatically translate your outgoing message before sending"
          >
            {sendTranslateEnabled ? 'Auto-send translate: ON' : 'Auto-send translate: OFF'}
          </button>
          {sendTranslateEnabled && (
            <select
              className="composer-translate-select"
              aria-label="Outgoing translation language"
              value={sendTranslateLang}
              onChange={(e) => {
                const v = e.target.value;
                setSendTranslateLang(v);
                try { localStorage.setItem('rd_send_translate_lang', v); } catch {}
              }}
            >
              <option value="en">English (EN)</option>
              <option value="zh">Chinese (ZH)</option>
              <option value="ru">Russian (RU)</option>
              <option value="es">Spanish (ES)</option>
              <option value="fr">French (FR)</option>
              <option value="de">German (DE)</option>
              <option value="ar">Arabic (AR)</option>
              <option value="tr">Turkish (TR)</option>
              <option value="hi">Hindi (HI)</option>
              <option value="ja">Japanese (JA)</option>
              <option value="ko">Korean (KO)</option>
              <option value="pt">Portuguese (PT)</option>
              <option value="it">Italian (IT)</option>
              <option value="id">Indonesian (ID)</option>
              <option value="vi">Vietnamese (VI)</option>
              <option value="th">Thai (TH)</option>
            </select>
          )}
        </div>

        <div className="composer-row">
          <input
            type="file"
            ref={fileInputRef}
            accept="image/*"
            multiple
            style={{ display: 'none' }}
            onChange={handleFileSelect}
          />
          <button
            type="button"
            className="composer-attach-btn"
            title="Attach photo"
            onClick={() => fileInputRef.current?.click()}
          >
            <PaperclipIcon size={18} />
          </button>
          <button
            type="button"
            className="secondary-btn template-toggle-btn"
            title="Insert quick reply template"
            onClick={() => setShowTemplates(!showTemplates)}
          >
            <LightningIcon size={14} style={{ marginRight: '4px' }} />
            Template
          </button>
          <input
            className="message-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && handleSend()}
            aria-label="Type a message"
            placeholder={role === 'owner' ? "Reply as Owner (stepped in)…" : "Type a message…"}
            disabled={sending}
          />
          <button
            type="button"
            className="primary-btn send-btn"
            onClick={handleSend}
            disabled={sending || (!draft.trim() && attachments.length === 0)}
          >
            {sending ? (
              <span className="inline-btn-spinner" />
            ) : (
              <SendIcon size={15} />
            )}
            {sending ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>
    </div>
  );
}
