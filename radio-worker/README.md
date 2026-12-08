# radio-worker

Cloudflare Worker behind `reecehaigh.com/plex/*`. It proxies the radio app's Plex
requests to the Plex server (see the header comment in `index.js`).

This folder is a **copy for version control** — nothing deploys it automatically.

## How it reaches Plex

1. **Cloudflare Tunnel (preferred).** `PLEX_ORIGIN` points at `https://plex.reecehaigh.com`,
   a tunnel to the Plex server (no open ports, no Plex relay). Cloudflare Access only lets
   requests through that carry the Worker's service token.
2. **Plex relay / direct connections (fallback).** If the tunnel can't be used, the Worker
   looks the server up on plex.tv and tries relay first, then direct. Connections that point
   at reecehaigh.com itself are ignored (that is the website, not Plex).

When something fails, the sign-in screen shows the reason (lines starting `tunnel:`,
`relay connection:` and so on). No addresses or tokens appear in those messages.

## Settings (Worker -> Settings -> Variables and secrets)

| Name | Type | Value |
|---|---|---|
| `PLEX_ORIGIN` | Text | `https://plex.reecehaigh.com` (the tunnel hostname) |
| `CF_ACCESS_CLIENT_ID` | Secret | Client ID of the Access service token `radio-worker` |
| `CF_ACCESS_CLIENT_SECRET` | Secret | Client secret of that service token (shown only once when created) |
| `PLEX_MACHINE_ID` | Text | The Plex server's machine identifier (not a secret). Only Plex accounts that can see this server get through. |

All four are optional. With none set, the Worker uses relay/direct discovery only.
Settings take effect after a **Deploy**.

## Server side (on the Plex machine)

- A `cloudflared` container runs next to Plex (host networking, `tunnel --no-autoupdate run`,
  `restart: unless-stopped`) with the tunnel token in a `.env` file (`TUNNEL_TOKEN=`). The token
  is a secret: keep it out of chat and out of git.
- Cloudflare One -> Networks -> Tunnels: the tunnel's published route sends
  `plex.reecehaigh.com` to `http://localhost:32400`.
- Cloudflare One -> Access controls: an application for `plex.reecehaigh.com` (Public DNS)
  with one **Service Auth** policy that includes the `radio-worker` service token.
- Plex setting "Custom server access URLs" must **not** contain `https://reecehaigh.com`.
- `cloudflared` is set not to update itself: pull a newer image now and then.

## Deploying a change
1. Cloudflare dashboard -> Workers & Pages -> your Worker -> **Edit code**.
2. Before replacing anything, copy the existing code somewhere safe. Cloudflare
   also keeps **Deployments / Version history** you can roll back to.
3. Paste `index.js`, **Deploy**.
4. Check https://reecehaigh.com/radio loads and plays. If anything is off, roll back.

Keep the route as it is today (`reecehaigh.com/plex*`).

## Troubleshooting

| Message under the sign-in error | Meaning / fix |
|---|---|
| `tunnel: HTTP 403 — Cloudflare Access refused the Worker` | The Access policy doesn't include the service token, or `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` are wrong (ID and secret swapped, or a new token was made). |
| `tunnel: HTTP 530` / `502 — the tunnel is not running` | `cloudflared` isn't connected: check the container and its logs on the Plex machine. |
| `tunnel: no answer within 10s` | The tunnel is up but Plex isn't answering on `localhost:32400`. |
| `PLEX_MACHINE_ID is set but matches none of this account's servers` | Wrong ID, or signed in with a Plex account that can't see the server. |
| `this Plex account has no servers` | Wrong Plex account, or the share was removed (the sign-in screen shows which account). |
| `relay connection: …` / `direct connection: …` | Only seen when the tunnel is unusable and the fallback was tried. |

Never put secrets (the tunnel token, the service token secret, or a Plex token) in this
repository or in chat.
