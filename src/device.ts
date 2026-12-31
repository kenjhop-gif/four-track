/** What to call this device in messages. */
export const DEVICE = typeof navigator !== 'undefined' && /Android|iPhone|iPad|Mobile/.test(navigator.userAgent) ? 'phone' : 'computer';
