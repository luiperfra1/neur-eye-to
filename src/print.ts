/**
 * A closed <details> prints as its summary alone, whatever the print styles say. While printing, every closed
 * block of the page (the data behind the clinical report, the speech sources, the protocol details…) is opened,
 * and closed again afterwards so the screen looks as the clinician left it.
 */
export function openDetailsWhilePrinting(target: Window = window) {
  let opened: HTMLDetailsElement[] = [];
  const before = () => {
    opened = [...target.document.querySelectorAll<HTMLDetailsElement>('details:not([open])')];
    for (const d of opened) d.open = true;
  };
  const after = () => {
    for (const d of opened) d.open = false;
    opened = [];
  };
  target.addEventListener('beforeprint', before);
  target.addEventListener('afterprint', after);
  return () => {
    target.removeEventListener('beforeprint', before);
    target.removeEventListener('afterprint', after);
  };
}
