// Plain-words copy for the capture and identify sheets. Pure, so jest can check it.

export const QUIET_HINT = "Quiet so far. Many thermometers stay silent until they're paired, and that's fine.";
export const QUIET_RESULT =
  'This thermometer stayed quiet, which is normal for models that wait for pairing. We still got the details we need.';
export const EARLY_DISCONNECT_NOTE = 'The thermometer disconnected early, but BBQlaw already saved what it needs.';

/** Maps an upload error to one of three plain messages. */
export function uploadErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes('Too many')) return 'Too many uploads right now. Try again in an hour, or share the file.';
  if (text.includes('HTTP') || text.includes('reference code')) {
    return "Upload didn't go through. Try again, or share the file instead.";
  }
  return "Couldn't reach BBQlaw. Check your connection and try again.";
}

/** The "no match" card of the identify sheet. `tried` is how many known types were checked. */
export function noMatchCopy(tried: number): { title: string; body: string } {
  return tried === 0
    ? { title: 'This is a new model for BBQlaw', body: 'Record its details and send them to us so we can add support.' }
    : { title: `Checked ${tried} known ${tried === 1 ? 'type' : 'types'}. None matched.`, body: 'Record its details so we can add support.' };
}
