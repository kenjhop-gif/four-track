/** Set when the keyboard is being used to move between controls. */
let tabbing = false;
document.addEventListener('pointerdown', () => (tabbing = false), true);

/**
 * Presses the button on screen that is marked with this key, so a shortcut does exactly what the
 * button does, and nothing when the button is off.
 */
export function shortcut(e: KeyboardEvent): void {
  if (e.key === 'Tab') tabbing = true;
  if (e.repeat || e.altKey || e.shiftKey || document.querySelector('dialog[open]')) return;
  const at = e.target as Element;
  if (at.matches?.('select, input:not([type=range])')) return;
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) !== (key === 'z')) return;
  // Someone who has tabbed to a button expects Space to press that button.
  if (key === ' ' && tabbing && at.matches?.('button')) return;
  const button = document.querySelector<HTMLButtonElement>(`button[data-key="${CSS.escape(key)}"]`);
  if (!button) return;
  e.preventDefault();
  // As a click would, so a panel beside the mixer knows the change came from outside it.
  tabbing = false;
  button.focus({ preventScroll: true });
  button.click();
}
