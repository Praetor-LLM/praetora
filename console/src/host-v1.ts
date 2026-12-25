import './styles.css';
// Create one client per authority. Dispose it before switching the mounted App.
import { AdminClient } from './api/admin';
export { App } from './App';
export { AdminClient };

export function organizationConsole(organizationId: string, transport: typeof fetch = fetch) {
  const client = new AdminClient(transport, organizationId);
  return { client, dispose: () => client.dispose() };
}
