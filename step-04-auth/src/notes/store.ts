import { Note, NoteSummary } from "./schemas";

const PREVIEW_LENGTH = 120;
// A filtered list may need more than one KV page. This bounds the work per call.
const MAX_PAGES_PER_CALL = 5;

type NoteMetadata = Omit<NoteSummary, "id">;

export interface NewNote {
  account: string;
  text: string;
  tags: string[];
  followUpOn?: string;
}

export type NotePage = {
  notes: NoteSummary[];
  nextCursor: string | null;
}

/** Who the notes belong to. Both IDs come from the verified token, never from tool input. */
export interface NotesOwner {
  orgId: string;
  userId: string;
}

/**
 * All KV access for notes goes through this class, so the key format lives in
 * one place. Every key starts with the company and the user, so one user can
 * never read, list or delete another user's notes, even with a correct note ID.
 */
export class NotesStore {
  private readonly prefix: string;

  constructor(
    private readonly kv: KVNamespace,
    owner: NotesOwner,
  ) {
    this.prefix = notesPrefix(owner);
  }

  private key(id: string): string {
    return `${this.prefix}${id}`;
  }

  async create(input: NewNote): Promise<Note> {
    const note: Note = {
      id: crypto.randomUUID(),
      account: input.account,
      text: input.text,
      tags: [...new Set(input.tags)],
      followUpOn: input.followUpOn ?? null,
      createdAt: new Date().toISOString(),
    };
    // The summary goes in KV metadata, so list() can show notes without reading each one.
    const metadata: NoteMetadata = {
      account: note.account,
      preview: preview(note.text),
      tags: note.tags,
      followUpOn: note.followUpOn,
      createdAt: note.createdAt,
    };
    await this.kv.put(this.key(note.id), JSON.stringify(note), { metadata });
    return note;
  }

  /** Returns the note, or null if there is none with this ID. */
  async get(id: string): Promise<Note | null> {
    const raw = await this.kv.get(this.key(id), "json");
    if (raw === null) return null;
    // Data read back from storage is checked too, so a bad record cannot reach the model.
    const parsed = Note.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  /** Returns true if a note was deleted, false if it did not exist. */
  async delete(id: string): Promise<boolean> {
    const key = this.key(id);
    // KV delete succeeds for missing keys, so check first to give the model an honest answer.
    const existing = await this.kv.get(key);
    if (existing === null) return false;
    await this.kv.delete(key);
    return true;
  }

  async list(options: { account?: string; tag?: string; limit: number; cursor?: string }): Promise<NotePage> {
    const wanted = options.account?.toLowerCase();
    const notes: NoteSummary[] = [];
    let cursor = options.cursor;

    for (let page = 0; page < MAX_PAGES_PER_CALL; page++) {
      const result = await this.kv.list<NoteMetadata>({
        prefix: this.prefix,
        // Ask only for what is still missing, so no match is skipped when the page ends.
        limit: options.limit - notes.length,
        cursor,
      });
      for (const { name, metadata } of result.keys) {
        if (!metadata) continue;
        if (wanted && metadata.account.toLowerCase() !== wanted) continue;
        // Guard against metadata written without tags, so one odd record cannot break a list.
        const tags = metadata.tags ?? [];
        if (options.tag && !tags.includes(options.tag)) continue;
        notes.push({ id: name.slice(this.prefix.length), ...metadata, tags });
      }
      cursor = result.list_complete ? undefined : result.cursor;
      if (!cursor || notes.length >= options.limit) break;
    }

    notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { notes, nextCursor: cursor ?? null };
  }

  /** Up to `max` recent notes across pages, used by resources/list, which has no paging here. */
  async listRecent(max: number): Promise<NoteSummary[]> {
    const all: NoteSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.list({ limit: Math.min(50, max - all.length), cursor });
      all.push(...page.notes);
      cursor = page.nextCursor ?? undefined;
    } while (cursor && all.length < max);
    return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}

/** The KV key prefix for one user's notes: org:<orgId>:user:<userId>:note: */
export function notesPrefix(owner: NotesOwner): string {
  if (!owner.orgId || !owner.userId || /[:\s]/.test(owner.orgId + owner.userId)) {
    // IDs come from our own database, so this only fires on a bug. Failing closed
    // is safer than building a key that could overlap another user's prefix.
    throw new Error("Invalid notes owner");
  }
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

function preview(text: string): string {
  return text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH - 3)}...`;
}
