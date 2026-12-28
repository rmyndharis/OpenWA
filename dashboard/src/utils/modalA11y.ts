/**
 * Accessibility wiring for the shared Modal dialog. Extracted from the component so the behavior
 * (Escape to close, focus trap, initial focus, focus restore, background scroll lock) is unit-testable
 * without a DOM renderer — the React effect in Modal.tsx is a thin wrapper around this binder.
 *
 * The binder is typed against the real DOM (`Document`/`HTMLElement`); tests pass minimal fakes.
 */

import { isComposingKey } from './composition.ts';

// What the Tab key can reach. A control with tabindex="-1" is out of the Tab order, so it is no end of the trap: the
// unselected tab of a row that moves focus with the arrow keys would otherwise count as the first control.
const FOCUSABLE = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]',
]
  .map(selector => `${selector}:not([tabindex="-1"])`)
  .join(', ');

// Node.compareDocumentPosition bits, spelled out because the binder also runs where there is no Node global.
const DOCUMENT_POSITION_PRECEDING = 2;
const DOCUMENT_POSITION_FOLLOWING = 4;

// Stack of currently-open dialogs, most recently opened last. Every binder listens for keydown on
// the same document in the capture phase, and stopPropagation() does NOT stop same-target
// listeners — so without this stack, Escape inside a nested dialog also closes the parent and
// loses its form input. Only the topmost entry owns Escape.
const modalStack: object[] = [];

// The page's own overflow, saved when the first dialog opens and restored when the last one closes.
// Per-dialog save/restore breaks when a parent's cleanup runs before its nested dialog's (React
// unmounts a deleted subtree parent-first): the nested one would restore the 'hidden' it saw.
let lockedOverflow = '';

function visibleFocusables(card: HTMLElement): HTMLElement[] {
  return Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(el => el.offsetParent !== null);
}

/**
 * Wires one open dialog: locks background scroll, moves focus into the dialog, traps Tab inside it,
 * closes on Escape, and returns a cleanup that restores scroll and focus to the element that was
 * focused when the dialog opened (the trigger). `initialFocus` names the element focus starts on,
 * usually the first field; without one, or when it finds none, that is the first focusable.
 */
export function bindModalA11y(
  doc: Document,
  card: HTMLElement,
  onClose: () => void,
  initialFocus?: () => HTMLElement | null,
): () => void {
  if (modalStack.length === 0) lockedOverflow = doc.body.style.overflow;
  doc.body.style.overflow = 'hidden';

  // Capture before moving focus into the dialog — this is the trigger focus returns to on close.
  // Guarded structurally (not instanceof) so the binder also runs under non-DOM test doubles.
  const active = doc.activeElement;
  let previouslyFocused =
    active && typeof (active as HTMLElement).focus === 'function' ? (active as HTMLElement) : null;
  let around = surroundingsOf(previouslyFocused);

  const stackEntry = {};
  modalStack.push(stackEntry);

  const onKeyDown = (event: KeyboardEvent) => {
    if (modalStack[modalStack.length - 1] !== stackEntry) return;
    // An input method takes Escape to cancel the text it is composing; closing on it would drop the form.
    if (event.key === 'Escape' && !isComposingKey(event)) {
      // Capture phase: nested widgets (selects, menus) may also listen for Escape — the dialog
      // owns dismissal while it is open.
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'Tab') {
      const focusables = visibleFocusables(card);
      if (focusables.length === 0) {
        event.preventDefault();
        card.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      // A control outside the Tab order can still hold focus: the tab a row of tabs moved off of when another was
      // selected without taking focus, as an assistive technology does. Tab moves on from where it sits in the page,
      // so one before the first stop or after the last would leave the dialog.
      const beyond = (edge: HTMLElement, side: number): boolean =>
        !focusables.includes(doc.activeElement as HTMLElement) &&
        typeof edge.compareDocumentPosition === 'function' &&
        (edge.compareDocumentPosition(doc.activeElement as Node) & side) !== 0;
      if (!card.contains(doc.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (
        event.shiftKey &&
        (doc.activeElement === first || doc.activeElement === card || beyond(first, DOCUMENT_POSITION_PRECEDING))
      ) {
        // The card is focusable itself (a click on dialog text lands there), and Shift+Tab from it would leave.
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (doc.activeElement === last || beyond(last, DOCUMENT_POSITION_FOLLOWING))) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  doc.addEventListener('keydown', onKeyDown, true);

  // Initial focus: the element the dialog names, else the first visible focusable in it, else the card itself.
  // The opener was recorded above, so focus a field here and not with autoFocus: React focuses an autoFocus
  // input during the commit, before this runs, and it would be recorded as the opener and lost on close.
  const focusInitial = () => (initialFocus?.() ?? visibleFocusables(card)[0] ?? card).focus();
  focusInitial();
  // A dialog can open before the navigation drawer releases the page's inert state.
  const inertAncestor = card.closest?.('[inert]');
  const inertObserver = inertAncestor
    ? new MutationObserver(() => {
        if (card.closest('[inert]')) return;
        inertObserver?.disconnect();
        if (modalStack[modalStack.length - 1] === stackEntry) {
          const opener = doc.activeElement as HTMLElement | null;
          if (opener && !card.contains(opener) && !opener.closest('[inert]')) {
            previouslyFocused = opener;
            around = surroundingsOf(opener);
          }
          focusInitial();
        }
      })
    : null;
  if (inertAncestor) inertObserver?.observe(inertAncestor, { attributes: true, attributeFilter: ['inert'] });

  return () => {
    inertObserver?.disconnect();
    const stackIndex = modalStack.indexOf(stackEntry);
    if (stackIndex !== -1) modalStack.splice(stackIndex, 1);
    doc.removeEventListener('keydown', onKeyDown, true);
    if (modalStack.length === 0) doc.body.style.overflow = lockedOverflow;
    // Restore focus to the trigger — unless it left the document while the dialog was open
    // (e.g. the row that opened it was deleted), in which case focus() would throw/no-op.
    if (!previouslyFocused) return;
    if (doc.contains(previouslyFocused)) previouslyFocused.focus();
    if (around) keepFocusNear(doc, previouslyFocused, around);
  };
}

interface Surroundings {
  /** The dialog the control is in, or else the page: the focus stays inside it. */
  area: HTMLElement;
  /** What the control is in, from the inside out, up to that area. */
  ancestors: HTMLElement[];
  /** The other controls there, from the next one on, then the ones before it from the nearest. */
  nearest: HTMLElement[];
}

/** Taken while the dialog opens: by the time it closes, the control can be gone and the ones around it disabled. */
function surroundingsOf(control: HTMLElement | null): Surroundings | null {
  const area = control?.closest?.<HTMLElement>('[role="dialog"], main');
  if (!control || !area) return null;
  const controls = visibleFocusables(area);
  const at = controls.indexOf(control);
  const ancestors: HTMLElement[] = [];
  for (let up = control.parentElement; up && area.contains(up); up = up.parentElement) ancestors.push(up);
  return { area, ancestors, nearest: [...controls.slice(at + 1), ...controls.slice(0, at).reverse()] };
}

/**
 * The trigger of a dialog that deletes a row is a button of that row, which leaves the page once the list is read again
 * and drops the focus on the document. Unless something else has it by then, the focus goes to the same button of the
 * next row, or of the one before: that one asks first as well, where the nearest control can act at once.
 */
function keepFocusNear(doc: Document, trigger: HTMLElement, { area, ancestors, nearest }: Surroundings): void {
  let returned = doc.activeElement === trigger;
  const check = () => {
    const active = doc.activeElement;
    if (active === trigger) {
      returned = true;
      return;
    }
    // A dialog that followed on this one, such as the one with a new secret, has the focus until it closes.
    const dialog = active?.closest('[role="dialog"]');
    if (dialog && !dialog.contains(area)) return;
    const lost = active === null || active === doc.body;
    if (lost && trigger.isConnected && !returned) {
      // A page that disables the button while its request runs enables it a moment after the dialog has closed. It can
      // have been scrolled by then, and stays where it is.
      trigger.focus({ preventScroll: true });
      returned = doc.activeElement === trigger;
      return;
    }
    observer.disconnect();
    if (!lost || trigger.isConnected) return;
    const same = nearest.filter(
      control =>
        control.tagName === trigger.tagName &&
        control.className === trigger.className &&
        control.title === trigger.title &&
        control.textContent === trigger.textContent,
    );
    // The row is gone once what is left around the button holds that of another row. Else it was the button alone that
    // was taken away, or the block it is in, and the focus stays in the row: with what is left around the button, from
    // the inside out.
    const left = ancestors.filter(element => element.isConnected);
    const rowGone = same.some(control => left[0]?.contains(control));
    const around = left.flatMap(element => nearest.filter(control => element.contains(control)));
    for (const control of rowGone ? [...same, ...nearest] : around) {
      // The row is gone from under a pointer as well, and the page stays where it is for it.
      control.focus({ preventScroll: true });
      if (doc.activeElement === control) return;
    }
  };
  const observer = new MutationObserver(check);
  observer.observe(area, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
  // The button can have been enabled or removed in the very update that closed the dialog.
  queueMicrotask(check);
}
