# Develop against FiiO Host

Run `npm ci` once in `webapp/`, then `npm run dev:host`. Open
[the local app](http://127.0.0.1:5174/). Vite serves the same index, Vue
components, routes, stores, card scanner and CSS as the card build, with hot
updates. No release or installation on the card is needed.

The default target is `http://fiio-host.local`. Override it with an HTTP origin
in the ignored `.env.debug.local` file and restart Vite. An exported
`DISC_GATEWAY` takes precedence over this file, which overrides `.env.local`.

```dotenv
DISC_GATEWAY=http://192.168.1.42
```

For HTTPS, install the [verified Host certificate](../../docs/usb-https.md)
and use Node 22.15+ or 24+. If the system resolves the name to the wrong
network, set the optional IPv4 override to the address shown on the player.
Update it when the address changes. TLS still verifies the hostname.

```dotenv
DISC_GATEWAY=https://fiio-host.local
DISC_GATEWAY_IP=192.168.1.42
```

If the player requires a PIN, open [Host login](http://127.0.0.1:5174/host-login)
in the same browser, enter username `pin` and the password shown on the player,
then reload the local app. The login URL returns USB status after authentication.

The server binds to loopback. It marks the shell with `X-Fio-Disc-Host: 1`
and proxies `/api` (including WebSockets), `/files/` and `/origins.json`.
Podcast requests go to Host even when a local RSS fallback is available.
**File changes and other writes reach the configured device.** For synthetic
data without a device use `npm run dev:mock`.

The browser stores preferences and caches separately for each origin. Vite
skips the automatic USB HTTPS redirect. Check certificate setup, offline
behavior and production security headers on a deployed build.

If the page loads without media, open the target directly and inspect the
Network panel for failed API or file requests. Try the IP shown by Host if
mDNS fails. Run `npm run test:host` to check the proxy against an ephemeral
local HTTP server without touching the device.

## Shared UI

Import primitives directly from `src/ui`. Pass translated labels from the
caller. Keep device access and store updates in the parent view.

| Component                                | When to use it                                                                                                                                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UiChoiceGroup                            | Single selection with `v-model`, a group label and options containing `value`, `text` and optional `lang`. Choose chips (default), cards, tiles, swatches or samples. The scoped slot receives the value for a preview. |
| UiFilter                                 | Chips that become a native select on narrow screens.                                                                                                                                                                    |
| UiIconButton                             | Plain action, `small` for compact controls or `variant="outlined"` for detail actions. Omit `pressed` for a regular action. Use `fill` to fill a selected icon.                                                         |
| UiSectionHeader                          | A section title, optional router destination and count. Zero is visible. Put actions in the default slot.                                                                                                               |
| UiProgress                               | Native progress with a label and max. Omit the value for an unknown total. Use `variant="thin"` for compact rows.                                                                                                       |
| UiPillButton, UiTextButton, UiActionMenu | Primary or secondary buttons, quiet text actions and overflow menus.                                                                                                                                                    |
| UiDialog, UiTextField, UiSelect          | Dialogs and form controls.                                                                                                                                                                                              |
| UiPageHeading, UiSkeleton, UiIcon        | Page structure, loading placeholders and icons.                                                                                                                                                                         |

```vue
<UiChoiceGroup v-model="mode" :options="modes" :label="modeLabel" />
<UiSectionHeader :title="title" :count="jobs.length" :to="overview ? '/uploads' : undefined">
  <UiTextButton @click="clearFinished">{{ clearLabel }}</UiTextButton>
</UiSectionHeader>
<UiProgress :label="filename" :max="total" :value="total ? loaded : undefined" />
```

See `src/components/appearance` for custom previews and `src/views/UploadsView.vue`
for a transfer section. Run `npm test -- uiLibrary` for the primitive tests.
