"""Small Jira-like board. Cards stay on the board document and are also copied
into one MongoDB collection per column, the same way AppHub stores each section."""

from __future__ import annotations

import logging
import os
import re
import secrets
import uuid
from datetime import datetime
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.middleware.sessions import SessionMiddleware
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from app import access
from app import saml as saml_mod
from app.mongodb_atlas import mongo_db, mongo_status, wait_for_mongo

log = logging.getLogger("board")
logging.basicConfig(level=logging.INFO)

DEFAULT_COLUMNS = ("SPRINT BACKLOG", "IN PROGRESS", "IN TEST", "DONE")
STATIC = Path(__file__).resolve().parent.parent / "static"

APP_USER = os.environ.get("BOARD_USER", "").strip()
APP_PASSWORD = os.environ.get("BOARD_PASSWORD", "")
if not APP_USER or not APP_PASSWORD:
    raise RuntimeError("BOARD_USER and BOARD_PASSWORD are required")

app = FastAPI(title="Board")


def _session_secret() -> str:
    col = mongo_db().settings
    doc = col.find_one({"_id": "session"})
    secret = str((doc or {}).get("secret") or "").strip()
    if secret:
        return secret
    value = secrets.token_hex(32)
    col.replace_one({"_id": "session"}, {"_id": "session", "secret": value}, upsert=True)
    return value


def _same(left: str, right: str) -> bool:
    return secrets.compare_digest(left.encode().ljust(256, b"\0"), right.encode().ljust(256, b"\0"))


wait_for_mongo()
_https_only = os.environ.get("SESSION_HTTPS_ONLY", "false").strip().lower() in {"1", "true", "yes", "on"}
app.add_middleware(
    SessionMiddleware,
    secret_key=_session_secret(),
    session_cookie="board_session",
    same_site="lax",
    https_only=_https_only,
)
app.add_middleware(ProxyHeadersMiddleware, trusted_hosts="*")
saml_mod.attach(app)


def require_login(request: Request, *, allow_viewer: bool = False) -> None:
    access.require_login(request, allow_viewer=allow_viewer)


class CardIn(BaseModel):
    id: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=200)
    task: str = Field(default="", max_length=4000)
    steps: list[str] = Field(default_factory=list, max_length=20)
    createdAt: str = ""
    updatedAt: str = ""


class ColumnIn(BaseModel):
    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=60)
    collection: str = ""
    cards: list[CardIn] = Field(default_factory=list)


class BoardIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    columns: list[ColumnIn] = Field(min_length=4, max_length=4)


class BoardCreate(BaseModel):
    name: str = Field(min_length=1, max_length=80)


class LoginIn(BaseModel):
    username: str
    password: str


class ServiceAccountIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    role: str = Field(min_length=1, max_length=16)


class TokenIn(BaseModel):
    name: str = Field(default="Token", max_length=80)
    expires: str = Field(default="never", max_length=16)


def _clean(value: str) -> str:
    return " ".join(value.split())


MAX_STEPS = 20
MAX_STEP_LEN = 200


def _normalize_steps(task: str, steps: list[str] | None = None) -> tuple[str, list[str]]:
    cleaned: list[str] = []
    source = [str(item or "") for item in (steps or [])]
    if not any(_clean(item) for item in source):
        raw = (task or "").strip()
        source = raw.splitlines() if raw else []
    for item in source:
        text = _clean(re.sub(r"^\d+[.)]\s*", "", item))
        if not text:
            continue
        cleaned.append(text[:MAX_STEP_LEN])
        if len(cleaned) >= MAX_STEPS:
            break
    joined = "\n".join(f"{index}. {item}" for index, item in enumerate(cleaned, 1))
    return joined, cleaned


def _time(value: str) -> str:
    value = (value or "").strip()
    if not value:
        return ""
    if len(value) > 40:
        raise HTTPException(400, "Bad time")
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "Bad time")
    return value


RESERVED_COLLECTIONS = {
    "boards",
    "settings",
    "sso_login_users",
    "service_accounts",
    "service_account_tokens",
}


def _boards():
    return mongo_db()["boards"]


def _collection_slug(column_name: str, used: set[str]) -> str:
    slug = re.sub(r"[^a-z0-9]+", "_", column_name.lower()).strip("_")[:40] or "column"
    if slug in RESERVED_COLLECTIONS or slug.startswith("system"):
        slug = f"column_{slug}"[:50]
    base = slug
    number = 2
    while slug in used:
        slug = f"{base}_{number}"[:50]
        number += 1
    used.add(slug)
    return slug


def _used_collections() -> set[str]:
    used = set(RESERVED_COLLECTIONS)
    for doc in _boards().find({}, {"columns.collection": 1}):
        for column in doc.get("columns") or []:
            name = str(column.get("collection") or "").strip()
            if name:
                used.add(name)
    return used


def _ensure_collection(name: str) -> None:
    database = mongo_db()
    if name not in set(database.list_collection_names()):
        database.create_collection(name)


def _card_out(doc: dict) -> dict:
    task, steps = _normalize_steps(str(doc.get("task") or ""), doc.get("steps") if isinstance(doc.get("steps"), list) else None)
    return {
        "id": str(doc.get("id") or doc["_id"]),
        "title": doc.get("title") or "",
        "task": task,
        "steps": steps,
        "createdAt": doc.get("createdAt") or "",
        "updatedAt": doc.get("updatedAt") or "",
    }


def _load_cards(column: dict) -> list[dict]:
    # Cards already live on the board document. Reading each column collection
    # here was a separate Atlas round trip and made switching boards take seconds.
    return [_card_out(card) for card in column.get("cards") or []]


def _public(doc: dict) -> dict:
    columns = []
    for column in doc.get("columns") or []:
        columns.append({
            "id": column["id"],
            "name": column["name"],
            "collection": column.get("collection") or "",
            "cards": _load_cards(column),
        })
    return {"id": doc["_id"], "name": doc["name"], "columns": columns}


def _copy_cards(board_id: str, columns: list[dict]) -> None:
    """Copy cards into the column collections. Existing board documents stay."""
    database = mongo_db()
    for column in columns:
        name = column["collection"]
        _ensure_collection(name)
        collection = database[name]
        ids: list[str] = []
        for index, card in enumerate(column.get("cards") or []):
            ids.append(card["id"])
            collection.replace_one(
                {"_id": card["id"]},
                {
                    "_id": card["id"],
                    "boardId": board_id,
                    "columnId": column["id"],
                    "title": card["title"],
                    "task": card.get("task") or "",
                    "steps": card.get("steps") or [],
                    "createdAt": card.get("createdAt") or "",
                    "updatedAt": card.get("updatedAt") or "",
                    "order": index,
                },
                upsert=True,
            )
        collection.delete_many({
            "boardId": board_id,
            "columnId": column["id"],
            "_id": {"$nin": ids},
        })


def _assign_collections(columns: list[dict], stored: dict[str, dict] | None = None) -> None:
    stored = stored or {}
    used = _used_collections()
    for column in columns:
        previous = stored.get(column["id"]) or {}
        name = str(previous.get("collection") or column.get("collection") or "").strip()
        if name and name not in RESERVED_COLLECTIONS:
            column["collection"] = name
            used.add(name)
            continue
        column["collection"] = _collection_slug(column["name"], used)


def migrate_board_columns() -> None:
    used = _used_collections()
    for doc in list(_boards().find()):
        changed = False
        for column in doc.get("columns") or []:
            name = str(column.get("collection") or "").strip()
            if not name or name in RESERVED_COLLECTIONS:
                column["collection"] = _collection_slug(column.get("name") or "column", used)
                changed = True
            else:
                used.add(name)
            _ensure_collection(column["collection"])
            for index, card in enumerate(column.get("cards") or []):
                if not card.get("id"):
                    continue
                mongo_db()[column["collection"]].replace_one(
                    {"_id": card["id"]},
                    {
                        "_id": card["id"],
                        "boardId": doc["_id"],
                        "columnId": column["id"],
                        "title": card.get("title") or "",
                        "task": card.get("task") or "",
                        "steps": card.get("steps") or [],
                        "createdAt": card.get("createdAt") or "",
                        "updatedAt": card.get("updatedAt") or "",
                        "order": index,
                    },
                    upsert=True,
                )
        if changed:
            _boards().replace_one({"_id": doc["_id"]}, doc)


def _new_board(name: str) -> dict:
    columns = [
        {"id": str(uuid.uuid4()), "name": column_name, "collection": "", "cards": []}
        for column_name in DEFAULT_COLUMNS
    ]
    _assign_collections(columns)
    for column in columns:
        _ensure_collection(column["collection"])
    return {"_id": str(uuid.uuid4()), "name": _clean(name), "columns": columns}


def _login_payload(request: Request, user: str) -> dict:
    return {
        "user": user,
        "mongodb": mongo_status(),
        **saml_mod.session_user_info(request),
        "role": access.session_role(request),
        "can_admin": access.session_role(request) == access.ROLE_ADMIN,
        "auth": "session",
    }


def _clean_role(value: str) -> str:
    role = (value or "").strip().lower()
    if role in {"admin", "administrator"}:
        return access.ROLE_ADMIN
    if role in {"view", "viewer", "readonly", "read-only"}:
        return access.ROLE_VIEWER
    raise HTTPException(400, "Role must be admin or view")


@app.on_event("startup")
def startup() -> None:
    wait_for_mongo()
    migrate_board_columns()
    access.ensure_access_indexes()


@app.get("/api/health")
def health() -> dict:
    return mongo_status()


@app.post("/api/login")
def login(body: LoginIn, request: Request) -> dict:
    if not (_same(body.username, APP_USER) and _same(body.password, APP_PASSWORD)):
        raise HTTPException(status_code=401, detail="Wrong username or password")
    request.session["user"] = body.username
    saml_mod.clear_sso_session(request)
    return _login_payload(request, body.username)


@app.post("/api/logout")
def logout(request: Request) -> dict:
    request.session.clear()
    return {"ok": True}


@app.get("/api/me")
def me(request: Request) -> dict:
    info = access.actor_user_info(request)
    info["mongodb"] = mongo_status()
    info["saml_enabled"] = saml_mod.session_user_info(request).get("saml_enabled")
    return info


@app.get("/api/users")
def list_users(request: Request) -> list[dict]:
    access.require_admin_session(request)
    users = [{
        "id": "local",
        "name": APP_USER,
        "email": "",
        "role": access.ROLE_ADMIN,
        "source": "Local",
        "lastLogin": "",
    }]
    for doc in mongo_db()["sso_login_users"].find().sort("username", 1):
        role = access.ROLE_VIEWER if doc.get("sso_app_role") == access.ROLE_VIEWER else access.ROLE_ADMIN
        created = doc.get("created_at")
        users.append({
            "id": str(doc.get("_id")),
            "name": doc.get("username") or doc.get("email") or "",
            "email": doc.get("email") or "",
            "role": role,
            "source": "Azure",
            "lastLogin": created.isoformat() if hasattr(created, "isoformat") else str(created or ""),
        })
    return users


@app.get("/api/service-accounts")
def list_service_accounts(request: Request) -> list[dict]:
    access.require_admin_session(request)
    counts: dict[str, int] = {}
    for token in mongo_db()["service_account_tokens"].find({}, {"accountId": 1}):
        account_id = str(token.get("accountId") or "")
        counts[account_id] = counts.get(account_id, 0) + 1
    docs = mongo_db()["service_accounts"].find().sort("name", 1)
    return [access.public_account(doc, counts.get(doc["_id"], 0)) for doc in docs]


@app.post("/api/service-accounts")
def create_service_account(body: ServiceAccountIn, request: Request) -> dict:
    actor = access.require_admin_session(request)
    name = _clean(body.name)
    if not name:
        raise HTTPException(400, "Service account name is required")
    role = _clean_role(body.role)
    existing = mongo_db()["service_accounts"].find_one({"name": name})
    if existing:
        raise HTTPException(400, "Service account name already exists")
    doc = {
        "_id": str(uuid.uuid4()),
        "name": name,
        "role": role,
        "createdAt": access.utc_now_iso(),
        "createdBy": actor["user"],
    }
    mongo_db()["service_accounts"].insert_one(doc)
    return access.public_account(doc, 0)


@app.get("/api/service-accounts/{account_id}")
def get_service_account(account_id: str, request: Request) -> dict:
    access.require_admin_session(request)
    doc = mongo_db()["service_accounts"].find_one({"_id": account_id})
    if not doc:
        raise HTTPException(404, "Service account not found")
    tokens = [
        access.public_token(token)
        for token in mongo_db()["service_account_tokens"].find({"accountId": account_id}).sort("createdAt", -1)
    ]
    payload = access.public_account(doc, len(tokens))
    payload["tokens"] = tokens
    return payload


@app.delete("/api/service-accounts/{account_id}")
def delete_service_account(account_id: str, request: Request) -> dict:
    access.require_admin_session(request)
    result = mongo_db()["service_accounts"].delete_one({"_id": account_id})
    if result.deleted_count == 0:
        raise HTTPException(404, "Service account not found")
    mongo_db()["service_account_tokens"].delete_many({"accountId": account_id})
    return {"ok": True}


@app.post("/api/service-accounts/{account_id}/tokens")
def create_service_account_token(account_id: str, body: TokenIn, request: Request) -> dict:
    access.require_admin_session(request)
    account = mongo_db()["service_accounts"].find_one({"_id": account_id})
    if not account:
        raise HTTPException(404, "Service account not found")
    raw = access.new_token()
    expires = (body.expires or "never").strip().lower()
    doc = {
        "_id": str(uuid.uuid4()),
        "accountId": account_id,
        "name": _clean(body.name) or "Token",
        "prefix": access.token_prefix(raw),
        "tokenHash": access.hash_token(raw),
        "createdAt": access.utc_now_iso(),
        "lastUsedAt": "",
        "expires": expires if expires in access.TOKEN_EXPIRES else "never",
        "expiresAt": access.token_expires_at(expires),
    }
    mongo_db()["service_account_tokens"].insert_one(doc)
    payload = access.public_token(doc)
    payload["token"] = raw
    payload["role"] = account.get("role") or access.ROLE_VIEWER
    return payload


@app.delete("/api/service-accounts/{account_id}/tokens/{token_id}")
def delete_service_account_token(account_id: str, token_id: str, request: Request) -> dict:
    access.require_admin_session(request)
    result = mongo_db()["service_account_tokens"].delete_one({"_id": token_id, "accountId": account_id})
    if result.deleted_count == 0:
        raise HTTPException(404, "Token not found")
    return {"ok": True}


@app.get("/api/boards")
def list_boards(request: Request) -> list[dict]:
    require_login(request, allow_viewer=True)
    docs = _boards().find({}, {"name": 1}).sort("name", 1)
    return [{"id": doc["_id"], "name": doc["name"]} for doc in docs]


@app.post("/api/boards")
def create_board(body: BoardCreate, request: Request) -> dict:
    require_login(request)
    name = _clean(body.name)
    if not name:
        raise HTTPException(400, "Board name is required")
    doc = _new_board(name)
    _boards().insert_one(doc)
    return _public(doc)


@app.get("/api/boards/{board_id}")
def get_board(board_id: str, request: Request) -> dict:
    require_login(request, allow_viewer=True)
    doc = _boards().find_one({"_id": board_id})
    if not doc:
        raise HTTPException(404, "Board not found")
    return _public(doc)


@app.put("/api/boards/{board_id}")
def save_board(board_id: str, body: BoardIn, request: Request) -> dict:
    require_login(request)
    name = _clean(body.name)
    if not name:
        raise HTTPException(400, "Board name is required")
    existing = _boards().find_one({"_id": board_id})
    if not existing:
        raise HTTPException(404, "Board not found")
    columns = []
    seen_columns: set[str] = set()
    seen_cards: set[str] = set()
    for column in body.columns:
        column_name = _clean(column.name)
        if not column_name:
            raise HTTPException(400, "Column name is required")
        if column.id in seen_columns:
            raise HTTPException(400, "Duplicate column")
        seen_columns.add(column.id)
        cards = []
        for card in column.cards:
            title = _clean(card.title)
            if not title:
                raise HTTPException(400, "Card title is required")
            if card.id in seen_cards:
                raise HTTPException(400, "Duplicate card")
            seen_cards.add(card.id)
            task, steps = _normalize_steps(card.task, card.steps)
            cards.append({
                "id": card.id,
                "title": title,
                "task": task,
                "steps": steps,
                "createdAt": _time(card.createdAt),
                "updatedAt": _time(card.updatedAt),
            })
        columns.append({
            "id": column.id,
            "name": column_name,
            "collection": "",
            "cards": cards,
        })
    stored = {column["id"]: column for column in existing.get("columns") or []}
    _assign_collections(columns, stored)
    doc = {"_id": board_id, "name": name, "columns": columns}
    _boards().replace_one({"_id": board_id}, doc)
    _copy_cards(board_id, columns)
    return _public(doc)


@app.delete("/api/boards/{board_id}")
def delete_board(board_id: str, request: Request) -> dict:
    require_login(request)
    result = _boards().delete_one({"_id": board_id})
    if result.deleted_count == 0:
        raise HTTPException(404, "Board not found")
    return {"ok": True}


@app.get("/favicon.ico", include_in_schema=False)
def favicon() -> FileResponse:
    return FileResponse(STATIC / "img" / "favicon-32.png", media_type="image/png")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(
        STATIC / "index.html",
        headers={"Cache-Control": "no-store"},
    )


app.mount("/static", StaticFiles(directory=STATIC), name="static")
