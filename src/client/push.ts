function b64ToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

export async function enablePush(): Promise<string> {
  if (!pushSupported()) return 'Push is not supported here (install the app / use HTTPS).';
  if ((await Notification.requestPermission()) !== 'granted') return 'Notification permission denied.';
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await (await fetch('/api/push/key')).json();
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: b64ToBytes(publicKey),
  }));
  const r = await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(sub),
  });
  return r.ok ? 'Reminders enabled.' : 'Server rejected the subscription.';
}

export async function sendTestPush(): Promise<string> {
  const r = await (await fetch('/api/push/test', { method: 'POST' })).json();
  return `Sent to ${r.sent} device(s).`;
}

/** Dismiss the reminder once the day's goal is met. */
export async function clearReminder() {
  if (!('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration();
  (await reg?.getNotifications({ tag: 'reminder' }))?.forEach((n) => n.close());
}
