// Kept apart from the recorder (which needs the browser) so the wording can be tested in Node.

/** What the clinician reads when the upload gives up: the server's reason when it gave one, else the status. */
export function recordingFailureText(status: number, reason: string): string {
  // A 403 may also be a refused origin or session: only the consent refusal gets its own sentence.
  if (status === 403 && (!reason || /grabación/i.test(reason))) return 'La grabación de audio no está autorizada para esta evaluación.';
  // The generic 500 text says nothing useful here; a proxy may answer with HTML (no reason at all).
  const why =
    reason && !reason.startsWith('No se pudo completar la operación')
      ? `: ${reason.replace(/\.$/, '')}`
      : status
        ? ` (error ${status} del servidor)`
        : ' (sin conexión con el servidor)';
  return `No se pudo guardar la grabación del audio${why}. La sesión continúa, pero la grabación quedará incompleta.`;
}
