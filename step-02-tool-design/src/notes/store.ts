import { Note, NoteSummary } from "./schemas";

const KEY_PREFIX = "note:";
const PREVIEW_LENGTH = 120;
// A filtered list may need more than one KV page. This bounds the work per call.
const MAX_PAGES_PER_CALL = 5;

type NoteMetadata = Omit<NoteSummary, "id">;

export interface NewNote {
  account: string;
  text: string;
  followUpOn?: string;
}

export type NotePage = {
  notes: NoteSummary[];
  nextCursor: string | null;
}

/**
 * All KV access for notes goes through this class, so the key format lives in
 * one place. In step 4 the key gains the company and user in front of it.
 */
export class NotesStore {
  constructor(private readonly kv: KVNamespace) {}

  private key(id: string): string {
    return `${KEY_PREFIX}${id}`;
  }

  async create(input: NewNote): Promise<Note> {
    const note: Note = {
      id: crypto.randomUUID(),
      account: input.account,
      text: input.text,
      followUpOn: input.followUpOn ?? null,
      createdAt: new Date().toISOString(),
    };
    // The summary goes in KV metadata, so list() can show notes without reading each one.
    const metadata: NoteMetadata = {
      account: note.account,
      preview: preview(note.text),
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

  async list(options: { account?: string; limit: number; cursor?: string }): Promise<NotePage> {
    const wanted = options.account?.toLowerCase();
    const notes: NoteSummary[] = [];
    let cursor = options.cursor;

    for (let page = 0; page < MAX_PAGES_PER_CALL; page++) {
      const result = await this.kv.list<NoteMetadata>({
        prefix: KEY_PREFIX,
        // Ask only for what is still missing, so no match is skipped when the page ends.
        limit: options.limit - notes.length,
        cursor,
      });
      for (const { name, metadata } of result.keys) {
        if (!metadata) continue;
        if (wanted && metadata.account.toLowerCase() !== wanted) continue;
        notes.push({ id: name.slice(KEY_PREFIX.length), ...metadata });
      }
      cursor = result.list_complete ? undefined : result.cursor;
      if (!cursor || notes.length >= options.limit) break;
    }

    notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { notes, nextCursor: cursor ?? null };
  }
}

function preview(text: string): string {
  return text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH - 3)}...`;
}
