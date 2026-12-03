// Global feedback belongs to the active modal's accessible/focusable subtree.
const dialogs: HTMLElement[] = [];
const listeners = new Set<() => void>();
export const activeFeedbackHost = () => dialogs.at(-1) ?? document.body;
export function subscribeFeedbackHost(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function registerFeedbackHost(dialog: HTMLElement) {
  dialogs.push(dialog);
  listeners.forEach((listener) => listener());
  return () => {
    const index = dialogs.indexOf(dialog);
    if (index >= 0) dialogs.splice(index, 1);
    listeners.forEach((listener) => listener());
  };
}
