import { z } from "zod";

/**
 * One Zod schema per shape. Each gives the TypeScript type, the runtime check
 * and the JSON Schema the model reads, so the three can never disagree.
 */

export const NoteId = z
  .uuid()
  .describe("The note's ID, exactly as returned by list_notes or create_note.");

const Account = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe('The customer account the note is about, for example "Karachi Foods".');

const NoteText = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .describe('What happened or what to do, for example "Called Ali, wants the new price list by Friday."');

export const Tag = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,29}$/, "Use lowercase letters, digits and hyphens, up to 30 characters.")
  .describe('A short label such as "pricing", "follow-up" or "complaint".');

const FollowUpOn = z
  .iso.date()
  .describe("Optional follow-up date in YYYY-MM-DD format, for example 2026-12-18.");

/** A stored note, as returned by get_note and create_note. */
export const Note = z.object({
  id: z.uuid(),
  account: z.string(),
  text: z.string(),
  tags: z.array(z.string()),
  followUpOn: z.string().nullable(),
  createdAt: z.string(),
});
export type Note = z.infer<typeof Note>;

/** The short form used by list_notes, read from KV metadata. */
export const NoteSummary = z.object({
  id: z.uuid(),
  account: z.string(),
  preview: z.string(),
  tags: z.array(z.string()),
  followUpOn: z.string().nullable(),
  createdAt: z.string(),
});
export type NoteSummary = z.infer<typeof NoteSummary>;

export const ListNotesInput = z.object({
  account: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Only return notes for this customer account. Matching ignores upper and lower case."),
  tag: Tag.optional().describe('Only return notes with this tag, for example "pricing".'),
  limit: z
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("How many notes to return, from 1 to 50. Defaults to 10."),
  cursor: z
    .string()
    .max(1000)
    .optional()
    .describe("Pass the nextCursor from a previous list_notes result to get the next page."),
});

export const ListNotesOutput = z.object({
  notes: z.array(NoteSummary),
  nextCursor: z.string().nullable(),
});

export const GetNoteInput = z.object({ id: NoteId });

export const CreateNoteInput = z.object({
  account: Account,
  text: NoteText,
  tags: z
    .array(Tag)
    .max(5)
    .default([])
    .describe('Up to 5 short labels for the note, for example ["pricing", "follow-up"].'),
  followUpOn: FollowUpOn.optional(),
});

export const DeleteNoteInput = z.object({ id: NoteId });

export const DeleteNoteOutput = z.object({ deleted: z.boolean(), id: z.uuid() });
