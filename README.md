# frame-art

Sawyer types a prompt in an iOS Shortcut. A Cloudflare Worker generates a landscape image, stores a 3840×2160 JPEG in R2, and an always-on Mac on the home LAN uploads it to the Samsung Frame in Art Mode.

Nothing in this repo is deployed. The commands below are what to run in Abe's account.

## Architecture

```mermaid
flowchart LR
  shortcut[iOS Shortcut]
  gallery[Gallery browser]
  mac[Mac sync job]
  access[Cloudflare Access]
  worker[frame-art Worker]
  replicate[Replicate FLUX.2 pro]
  ai[Workers AI flux-1-schnell]
  images[Images binding]
  r2[(R2 bucket ART)]
  limiter[RateLimiter Durable Object]
  tv[Frame art channel :8002]

  shortcut -->|service token| access
  gallery -->|Abe or Sawyer email| access
  mac -->|service token| access
  access -->|Cf-Access-Jwt-Assertion| worker
  worker --> replicate
  worker --> ai
  worker --> images
  worker --> r2
  worker --> limiter
  mac -->|upload, select, delete own only| tv
```

The hostname sits behind an Access application. Access checks the browser login or the `CF-Access-Client-Id` / `CF-Access-Client-Secret` headers, then sends the Worker a `Cf-Access-Jwt-Assertion` JWT. The Worker verifies that JWT against `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (`TEAM_DOMAIN` + `/cdn-cgi/access/certs`) and requires `aud` to equal `POLICY_AUD`. A request with no valid JWT is rejected even if something bypasses Access. Access service-token JWTs carry an empty `sub` and put the client id in `common_name`; the Worker uses `sub` when it is non-empty and `common_name` otherwise.

Generation prefers Replicate (`black-forest-labs/flux-2-pro`, secret `REPLICATE_API_TOKEN`). If the token is missing or Replicate errors, the Worker falls back to Workers AI `@cf/black-forest-labs/flux-1-schnell`. The Images binding cover-fits the result to 3840×2160 JPEG and writes a 640×360 thumbnail. Both objects go in the R2 bucket bound as `ART`, with custom metadata `prompt`, `style`, `model`, `created_at`, `requester`, `pinned`, and the pixel sizes.

The Mac polls `GET /list` about every two minutes. It uploads new or pinned images to the TV's My Photos with matte `none`, selects the newest as the current artwork, and deletes only its own older uploads beyond the last N (default 10). It never toggles power, never toggles Art Mode, and never opens the remote-control API on port 7678.

## Layout

| Path | What it is |
| --- | --- |
| `src/` | Worker: Hono routes, Access JWT check, Replicate and Workers AI, Images resize, R2, gallery |
| `src/rate-limit.ts` | `RateLimiter` Durable Object, one object per person plus one household cap |
| `test/` | Vitest tests on `@cloudflare/vitest-pool-workers` |
| `wrangler.jsonc` | Bindings and non-secret vars |
| `sync/frame_art/` | Python 3.13 sync job |
| `sync/frame_art/tv.py` | `SamsungTVArt` on port 8002 only |
| `sync/launchd/local.frame-art.plist` | User LaunchAgent template |
| `sync/install.sh` | venv in `~/frame-tv`, no sudo |
| `sync/config.example.json` | Config shape; real file is mode 0600 on the Mac |

## Worker API

All routes require a valid Access JWT.

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/` | Mobile gallery. Each piece has **Resend to TV** (sets `pinned`) and **Remove**. |
| `POST` | `/generate` | JSON `{ "prompt", "style"? }`. Waits for the image and returns 200. `?wait=0` or `Prefer: respond-async` returns 202 and finishes in `waitUntil`. |
| `GET` | `/list?limit=&cursor=` | Newest first. `limit` 1–50, default 24. |
| `GET` | `/latest` | Newest record, or 404. |
| `GET` | `/status/:id` | `ready`, `pending`, or `failed`. |
| `GET` | `/img/:id` | Full JPEG. |
| `GET` | `/thumb/:id` | Thumbnail JPEG. |
| `POST` | `/img/:id/pin` | Mark for the Mac to send again. HTML forms redirect back to `/`. |
| `POST` | `/img/:id/unpin` | Clear the flag. The Mac calls this after a successful upload. |
| `DELETE` | `/img/:id` | Delete that object and its thumbnail from R2 only. |
| `POST` | `/img/:id/delete` | Same delete, for the gallery form. |

A ready record looks like:

```json
{
  "id": "9863519999999-ab12cd34ef56",
  "status": "ready",
  "prompt": "moon over the ridge",
  "style": "woodblock",
  "model": "replicate:black-forest-labs/flux-2-pro",
  "created_at": "2026-12-06T17:00:00.000Z",
  "requester": "sawyer@example.com",
  "pinned": false,
  "width": 3840,
  "height": 2160,
  "native_width": 2048,
  "native_height": 1152,
  "upscaled": true,
  "thumbnail_url": "https://frame.example/thumb/...",
  "image_url": "https://frame.example/img/...",
  "status_url": "https://frame.example/status/..."
}
```

Ids sort newest-first in R2 because the prefix is an inverted timestamp. `requester` is the JWT email, or the service token's `common_name` when there is no email.

Browser `POST`s that send `Sec-Fetch-Site: cross-site` are rejected. Shortcuts and the Mac do not send that header.

## Deploy

From the repo root, with Wrangler logged into Abe's account (`npx wrangler login`). Do this yourself; this project was not deployed.

```sh
npm install
npx wrangler r2 bucket create frame-art
```

The Worker name in `wrangler.jsonc` is `acolyte`. `TEAM_DOMAIN` and `POLICY_AUD` stay placeholders in that file. Pass the real values at deploy time so they never get committed:

```sh
npx wrangler secret put REPLICATE_API_TOKEN
npx wrangler deploy --var TEAM_DOMAIN:https://<team-name>.cloudflareaccess.com --var POLICY_AUD:<access-application-aud>
```

- `TEAM_DOMAIN` — `https://<team-name>.cloudflareaccess.com` (https, no path)
- `POLICY_AUD` — the Access application's audience (AUD) tag

The bucket name in `wrangler.jsonc` is `frame-art`, bound as `ART`. If you create a different bucket, change `bucket_name` to match.

`wrangler secret put` reads the token from the prompt. Do not pass it as an argument, and do not put it in `wrangler.jsonc` or `.dev.vars` that you commit. For local `wrangler dev`, copy the example and fill it in (`.dev.vars` is gitignored):

```sh
cp .dev.vars.example .dev.vars
```

`npx wrangler deploy` publishes the Worker, the `ART` R2 binding, the `AI` and `IMAGES` bindings, and the `RateLimiter` Durable Object (SQLite migration `v1`). Workers Logs and traces are already enabled in `wrangler.jsonc`.

Attach the hostname you want (a custom domain or the `workers.dev` route) in the dashboard, then put that hostname behind Access as below. The Worker does not declare a route in `wrangler.jsonc`, so you choose the hostname at deploy time.

### Access application

In Zero Trust → Access controls → Applications, add a self-hosted application for the Worker hostname (include the pathless hostname, for example `frame.example.com`).

Create two service tokens, one for the Shortcut and one for the Mac. Name them so the JWT `common_name` is obvious (`shortcut`, `m1-sync`). Copy each Client ID and Client Secret once; they are not shown again.

Policies (include rules inside one policy are OR):

1. **Family** — Include emails for Abe and Sawyer. Action: Allow.
2. **Shortcut** — Include the Shortcut service token. Action: Allow.
3. **Mac** — Include the Mac service token. Action: Allow.

Anyone else gets the Access login wall and never reaches the Worker. The Worker still checks the JWT, so a request that skips Access is rejected too.

Pass the application's AUD tag as `POLICY_AUD` with `--var` on `npx wrangler deploy`. Do not write the real AUD into `wrangler.jsonc`. Vars are not secrets, and the committed file keeps the placeholders.

## iOS Shortcut

Build this in the Shortcuts app. The URL timeout needs to be long enough for a generation (about a minute). The default `POST /generate` holds the connection until the JPEG is stored.

1. New shortcut, name it **Frame art**.
2. Add **Ask for Input**.
   - Prompt: `What should the Frame show?`
   - Input type: Text
   - Do not set a default.
3. Add **Get Contents of URL**.
   - URL: `https://<your-hostname>/generate`
   - Method: POST
   - Headers:
     - `Content-Type`: `application/json`
     - `CF-Access-Client-Id`: the Shortcut service token client id
     - `CF-Access-Client-Secret`: the Shortcut service token secret
   - Request Body: JSON
   - Add field `prompt` (Text) = the Provided Input variable from Ask for Input
   - Optionally add field `style` (Text), for example `woodblock print`
4. Add **Show Result** and pass the contents of the URL. The body is JSON with `id`, `status`, `thumbnail_url`, and `image_url`.
5. To Quick Look the picture, add a second **Get Contents of URL** (the thumbnail is also behind Access, so a bare Quick Look of the URL hits the login page):
   - URL: the `thumbnail_url` value from the dictionary of the first response
   - Method: GET
   - Same two `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers
   - Then **Quick Look** the file that this second request returned, not the URL string.

If the shortcut says the request timed out, the Worker was still generating when iOS gave up and the image was not stored. Run it again. A stuck shortcut stops after 8 generations per hour for that token, and the household stops after 40 per day.

`POST /generate?wait=0` returns 202 with `status_url` immediately. The Shortcut above does not use that; it waits.

## Mac install

The TV is the 2024 43-inch Frame, model `TQ43LS03DAUXXC`, art API 5.0.1.0, host `192.168.1.90`, art channel port **8002**. `samsungtvws` 3.0.x exposes that channel as the synchronous `SamsungTVArt` class (`com.samsung.art-app` over wss). The job calls it with `asyncio.to_thread`. Port 8002 does not ask for a pairing prompt when no remote-control token is sent. The job never constructs the remote class, never calls `set_artmode` or `send_key`, and refuses port 7678.

On the Mac, Python 3.13 (`brew install python@3.13` if needed). No sudo.

```sh
git clone <this-repo>
cd frame-art
./sync/install.sh
```

The script creates `~/frame-tv/venv`, installs `samsungtvws[async,encrypted]`, copies `sync/config.example.json` to `~/frame-tv/config.json`, and `chmod 600`s it. While the file still contains `REPLACE_ME`, the LaunchAgent is not loaded. Edit the config:

```json
{
  "worker_url": "https://<your-hostname>",
  "access_client_id": "<mac service token client id>",
  "access_client_secret": "<mac service token secret>",
  "tv_host": "192.168.1.90",
  "tv_port": 8002,
  "poll_seconds": 120,
  "keep_last": 10,
  "backoff_max_seconds": 900,
  "tv_timeout_seconds": 20,
  "state_path": "~/frame-tv/state.json",
  "log_path": "~/frame-tv/logs/frame-art.log"
}
```

`matte` is always `none`. A config that sets anything else is rejected. Keep the file mode `0600`. The loader refuses anything group- or world-readable because the service token is in it.

```sh
chmod 600 ~/frame-tv/config.json
./sync/install.sh
```

The second run writes `~/Library/LaunchAgents/local.frame-art.plist` (from `sync/launchd/local.frame-art.plist`, with your home directory filled in) and bootstraps it for your user:

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.frame-art.plist
```

The agent runs `~/frame-tv/venv/bin/python -m frame_art` at login and restarts it if it exits (`KeepAlive`). Logs rotate at `~/frame-tv/logs/frame-art.log` (1 MB × 5). Launchd also captures stdout/stderr in that logs directory. The Access secret is never written to the log. The `samsungtvws` logger is held at WARNING so it does not record a token if the TV offers one.

What the loop does:

- Lists the Worker, following `cursor` until `has_more` is false.
- Downloads JPEGs it has not uploaded, and any image with `pinned: true`.
- Uploads oldest-first with `file_type="JPEG"`, `matte="none"`, `portrait_matte="none"`.
- Selects the newest upload (`select_image(..., show=True)`), which changes the displayed art and does not send a power key.
- Clears the pin only after that select succeeds.
- If it has uploaded more than `keep_last` of its own content ids (default 10), `delete_list` is called with only those ids. Other My Photos and Art Store items are never listed for deletion.
- If the art channel refuses the connection (TV off or asleep), it logs a one-line warning and backs off from 2 minutes, doubling up to 15 minutes. The next success resets the backoff. It does not turn the TV on.

State is `~/frame-tv/state.json` (mode 0600): the content ids this job created. A corrupt state file stops the loop instead of being replaced with an empty list, so a bad file cannot forget which uploads are ours and then delete the wrong ones.

The Frame should already be in Art Mode. This job will not switch it there.

## Tests

```sh
npm test
cd sync && uv sync --python 3.13 --group dev && uv run pytest
```

Worker tests run inside the Workers runtime (`vitest` 4.1 with `@cloudflare/vitest-pool-workers`) and cover the JWT, prompt limits, Replicate-then-Workers-AI fallback, the rate-limiter object, gallery escaping, pin/list/delete, and the 202 path. Python tests mock the TV and the Worker HTTP client. `sync/tests/test_tv_guard.py` reads `tv.py` and fails if the adapter calls `set_artmode`, `send_key`, or passes port 7678 as the connection port.

`@cloudflare/vitest-pool-workers` 0.23 is the package these tests use. npm marks it renamed to `@cloudflare/vitest-plugin` with no further updates. Its bundled workerd only starts for compatibility dates through **2026-08-22**, which is why `wrangler.jsonc` uses that date. The APIs this Worker needs are older than that.

## Cost

Prices move. Check the current pages rather than budgeting from this file. Volume here is a household, not an app.

- **Workers.** A few requests per image plus the gallery and the two-minute poll. The Durable Object (per-person limiter and one household cap) needs Workers Paid. CPU time stays small; most of a generate request is waiting on Replicate.
- **Replicate.** One `black-forest-labs/flux-2-pro` prediction per successful primary generation, requested at 2048×1152. See that model's pricing. The limiter stops a stuck Shortcut at 8 per identity per hour and 40 per day for the whole house, whether or not the image succeeded.
- **Workers AI.** `@cf/black-forest-labs/flux-1-schnell` runs only when Replicate is skipped or fails (4 steps). Billed in neurons after the daily free allowance.
- **Images.** Two transforms per stored image (3840×2160 and 640×360). Billed per unique transformation; repeating the same source and parameters in a month can count once. `.info()` is not billed.
- **R2.** A 4K JPEG is usually a few megabytes. Storage, Class A writes (generate, pin), and Class B reads (list, Mac download, gallery) for this volume sit inside the free allocation on current R2 pricing, but confirm that.
- **Access.** Two human emails and two service tokens. The Zero Trust free tier is aimed at a small team; confirm the current service-token and seat rules.

## Limits

These are the limits that matter for this setup, not a guess at what the TV will accept.

| Limit | Value |
| --- | --- |
| Frame target | 3840×2160 baseline JPEG, quality 85, cover-fit. Thumbnails are 640×360. |
| Why it is not native 4K | FLUX.2 pro on Replicate caps an edge at 2048 and ignores `resolution` when `aspect_ratio` is `custom`. The Worker asks for **2048×1152** (16:9, multiples of 32, about 2.4 MP, under the 4 MP ceiling). That is the largest 16:9 the model documents. |
| Upscale | Cloudflare Images then scales to 3840×2160. Images allows up to 12,000 px on a side and 100 MP, and the binding accepts up to 20 MB input, so 3840×2160 is inside the product limit. Output wider or taller than 3000×3000 is **baseline** JPEG, not progressive, which is what gets stored. |
| If Images is unavailable | The model's own JPEG is stored and `upscaled` is false. `width` / `height` are the native size. The Frame still displays a smaller JPEG; it will look soft. |
| Workers AI fallback | `@cf/black-forest-labs/flux-1-schnell` takes `prompt` (max 2048) and `steps` (max 8; this job uses 4). It does **not** accept width or height. The response is a base64 JPEG whose size is recorded as `native_width` / `native_height` and then cover-cropped to 16:9. A square source loses the top and bottom. Treat the metadata on the first fallback image as the source of truth for the hosted size. |
| Prompt | 1800 UTF-8 bytes. Style, 200. Newlines become spaces. R2 custom metadata is capped at 8192 bytes for the whole object, which this leaves room for. |
| Rate limit | 8 generations per identity per hour, 40 per day for the household (`RATE_LIMIT_PER_HOUR`, `RATE_LIMIT_GLOBAL_PER_DAY`). Counted when generation starts. 429 includes `Retry-After`. |
| Replicate wait | 45 seconds (`REPLICATE_WAIT_SECONDS`), then Workers AI. Delivery URLs must be `https` on `replicate.delivery` or `replicate.com`. Downloads over 15 MB are rejected. |
| Shortcut | iOS will not wait forever. Plan on about 60 seconds for the waiting `POST`. |
| List pages | 1–50 items. The Mac follows cursors for at most 20 pages. |
| TV | Art channel port 8002 only. Matte `none`. Keeps the last 10 of **this job's** uploads. Connection timeout 20 seconds. Backoff 120s, doubling, cap 900s. Does not power the TV or enter Art Mode. |
| Compatibility date | `2026-08-22`, so the vitest pool's workerd can boot. See Tests. |
