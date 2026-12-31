/** Decides what to do with each song. No browser APIs. */

/** A version of a song in Drive. `rev` changes with every upload, `at` is the song's own `updatedAt`. */
export interface Version {
  rev: string;
  at: string;
}

export interface Known extends Version {
  /** An upload that was started. If Drive turns out to have it, it arrived although no answer did. */
  next?: Version;
}

export type Step =
  | 'nothing'
  /** Both sides hold the same thing already. Only make a note of it. */
  | 'note'
  | 'upload' | 'download' | 'both'
  /** Deleted on the other device. */
  | 'removeHere'
  /** Deleted on this device. */
  | 'removeThere';

export interface Facts {
  /** The song's `updatedAt` on this device. */
  here: string | null;
  /** What Drive holds, or that it was deleted by the app. null if Drive has never had it, or lost it. */
  there: (Version & { deleted: boolean }) | null;
  /** What both sides held after the last sync. */
  known: Known | null;
  /** The version that was deleted on this device. */
  gone: string | null;
}

/** When in doubt this keeps a song: nothing is removed unless someone deleted it and it has not changed since. */
export function decide({ here, there, known, gone }: Facts): Step {
  const base = known?.next && there?.rev === known.next.rev ? known.next : known;
  if (here === null) {
    if (!there || there.deleted) return 'nothing';
    return gone === there.rev ? 'removeThere' : 'download';
  }
  if (!there) return 'upload';
  if (there.deleted) return base && base.at === here ? 'removeHere' : 'upload';
  if (there.at === here) return base?.rev === there.rev && base === known ? 'nothing' : 'note';
  if (!base) return 'both';
  const changedHere = here !== base.at;
  const changedThere = there.rev !== base.rev;
  if (changedHere && changedThere) return 'both';
  return changedHere ? 'upload' : changedThere ? 'download' : 'note';
}
