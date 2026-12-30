# Boards

A small task board. Create boards, move tasks across four columns, and sign in with a local username/password or **Azure AD SAML SSO**. Each board has four columns: Sprint Backlog, In Progress, In Test, and Done. You can rename a column. The browser still uses one host. Two processes sit behind it:

- **board** (`board-ui/`) — page, boards API, Mongo (Atlas or regular), Admin/Viewer checks, users, service accounts
- **board-auth** — local login and Azure SAML (`/api/login`, `/api/logout`, `/remote/saml`). No Mongo

Each image has its own tag file: `board-ui/image-tag.txt`, `board-auth/image-tag.txt`. Azure still assigns `BoardAdmin` / `BoardViewer`. Port **8093**, HTTPS **443** via Traefik for SAML.

![Boards](docs/board.jpg)

## Run

```bash
cp docker-compose.example.yml docker-compose.yml   # if you do not have one yet
# edit docker-compose.yml with login, Mongo, and SAML values (file is gitignored)
docker compose up -d --build
```

Open http://localhost:8093 or, with Traefik, `https://<host>` (SAML needs HTTPS). Do not commit `docker-compose.yml` or real credentials.

```bash
docker compose down
```

## Config

| Variable | Description |
|----------|-------------|
| `BOARD_USER` / `BOARD_PASSWORD` | Local login. Password is **auth** only. Username also on the UI for the Users page |
| `ENABLE_SAML` | Auth only. `true` = Azure AD SAML button on the login page |
| `SAML_IDENTIFIER` / `SAML_REPLY_URL` | Auth only. App entity ID and ACS (`/remote/saml/metadata`, `/remote/saml/acs`) |
| `SAML_LOGIN_URL` / `MICROSOFT_ENTRA_IDENTIFIER` / `SAML_CERTIFICATE` | Auth only. Azure IdP login URL, issuer, and signing cert |
| `FRONTEND_URL_SAML` | Auth only. Public Boards URL Azure redirects back to |
| `AZURE_APP_ROLE_ADMIN` / `AZURE_APP_ROLE_VIEWER` | Auth only. Azure app roles. This app uses `BoardAdmin` / `BoardViewer` |
| `ALLOWED_EMAIL_DOMAINS` / `ALLOWED_ORGANIZATIONS_ID` | Auth only. Optional SAML filters |
| `SESSION_HTTPS_ONLY` | Login cookie. Default **`true`** (HTTPS). Set **`false`** only if you open Boards over plain HTTP (port 8093). Same value on **board** and **board-auth** |
| `SESSION_SECRET` | Same long random value on **board** and **board-auth** so the login cookie matches. Auth does not use Mongo |
| `USE_MONGODB` | UI pod only. `true` = MongoDB |
| `MONGO_HOST` | UI pod only. Atlas host (`mongodb.net` shows **mongodb-atlas: Connected**) or a regular MongoDB host (**mongodb: Connected**) |
| `MONGO_DB` | Database name (`board`) |
| `MONGO_URI` | Optional full URI |
| `MONGO_INITDB_ROOT_USERNAME` / `MONGO_INITDB_ROOT_PASSWORD` | Mongo credentials. UI pod only |
| `TZ` | Timezone |

SAML SSO users must be assigned **BoardAdmin** (full access) or **BoardViewer** (read-only) in the Azure Enterprise App. Put the certificate and other secrets only in `docker-compose.yml`.

On Kubernetes, send `/remote/saml`, `/api/login`, and `/api/logout` to **board-auth**. Everything else goes to **board**. Use prefix `/remote/saml` and `/api/login` with **no trailing slash**.

## What you get

- Local login and Azure AD SAML SSO
- Azure app roles: BoardAdmin / BoardViewer
- Grafana-style left list: Boards, Users, Service accounts
- Service accounts with Admin or View API tokens that expire in 1 day, 1 month, 1 year, or never
- Boards you create, with four columns you can rename
- Tasks with a title, a task text, and the time the task was opened
- Each task has **Edit**, **Clone**, and **Delete**
- **Edit** opens the task so you can change the title and mission
- **Clone** opens the copy first, so you can rename it and change the mission. **Save** adds the copy. **Cancel** leaves the original task unchanged
- **Delete** removes the task immediately. It does not open the task popup
- Drag tasks between columns
- Dark mode and idle logout after 3 minutes
- MongoDB Atlas. The status line is **mongodb-atlas: Connected** or **mongodb: Connected**

Each board stays one document in the `boards` collection. The same tasks are also copied into a collection per column (`sprint_backlog`, `in_progress`, `in_test`, `done`).

Create, edit, clone, move, and delete of a task all save the whole board with `PUT /api/boards/{board_id}`. There is no separate delete API for one task. `DELETE /api/boards/{board_id}` deletes the whole board.

## API

Session cookie after `POST /api/login` or SAML ACS. Main routes: `/api/me`, `/api/boards`. Admin pages also use `/api/users` and `/api/service-accounts`. A service-account token is sent as `Authorization: Bearer <token>`. View tokens can read boards. Admin tokens can create, save, and delete boards. Saving a board, including after a task delete, is `PUT /api/boards/{board_id}`. SAML: `/remote/saml/login`, `/remote/saml/acs`, `/remote/saml/metadata`.
