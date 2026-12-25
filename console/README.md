# Organization consoles

## Standalone

Start the normal API and console. An installation operator with both `admins:manage` and
`tenants:manage` can open **Organizations** to create a permanent organization ID,
change access, set the model list and daily request cap, configure funding and retrieval,
or set a monthly reporting budget. A budget is informational. An organization hold blocks
new work until an operator reactivates it.

Create a **member** account in **Users**. Copy its account ID, select the organization
in **Organizations** and give the member an organization role. Installation roles apply
across the deployment. Never assign an installation role to delegate a single organization.

After sign-in, a member can use **Organization** in the sidebar to select an eligible
organization. **Account home** retains access to independent product grants and pending
invitations. A switch cancels outstanding requests, clears the previous console and opens
the selected home. Reloads start without a selected organization. The switcher stays hidden
for accounts without memberships.

- **Team** is available to organization admins and owners. Enter an existing member account
  ID to add that member or reserve a seat through an invitation. Owners can promote
  another member to owner before stepping down. Review direct product grants separately
  on removal.
- **Reports** displays usage, costs, forecasts and audit events. Apply the desired filters
  before exporting the matching usage events as versioned JSON. The period uses inclusive
  calendar dates in the specified IANA time zone. Event times display in the browser's
  local time zone.

## Embedded console

Use the console and API from the same release. The host supplies React and React DOM
19.3.1 or compatible 19.x versions and React Router 8.5.1 or compatible 8.x versions.
Mount on a dedicated page outside another router. Serve the API at the same origin under
`/v1`. The console owns the URL fragment. For example, `/ai-console/#/platform/reports`
opens **Reports** and `/ai-console/#/p/<encoded-product-id>` requests a product console.
The host chooses the organization independently from the URL.

```tsx
import { createRoot } from 'react-dom/client';
import { App, AdminClient, organizationConsole } from '@praetora/console';
import '@praetora/console/style.css';

// Once the session is active, use new AdminClient().memberships() for the outer switcher.
function mount(element: HTMLElement, organizationId: string, signIn: () => void) {
  const scoped = organizationConsole(organizationId);
  const root = createRoot(element);
  root.render(<App key={organizationId} adminClient={scoped.client} onSessionExpired={signIn} />);
  return () => {
    root.unmount();
    scoped.dispose();
  };
}
```

Call the returned cleanup before changing identity or organization, even when the next
selection might fail validation. The host owns sign-in, renewal and the switcher. After
reauthentication, obtain current memberships and mount a fresh client. Do not persist
the session token, permissions or selected product. A rejected selection shows an access
error. A foreign product link must go through server authorization even after browser
history navigation.
