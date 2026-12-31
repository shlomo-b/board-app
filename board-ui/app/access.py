"""Session users, service accounts, and API tokens for Boards."""

from __future__ import annotations

import hashlib
import logging
import os
import secrets
from calendar import monthrange
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException, Request

from app.mongodb_atlas import mongo_db
from app.sso_roles import is_sso_viewer_session

log = logging.getLogger("board")

ROLE_ADMIN = "admin"
ROLE_VIEWER = "viewer"
TOKEN_PREFIX = "board_sa_"
TOKEN_EXPIRES = {"day", "month", "year", "never"}


def utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def utc_now_iso() -> str:
    return utc_now().isoformat()


def add_months(when: datetime, months: int) -> datetime:
    month = when.month - 1 + months
    year = when.year + month // 12
    month = month % 12 + 1
    day = min(when.day, monthrange(year, month)[1])
    return when.replace(year=year, month=month, day=day)


def token_expires_at(expires: str) -> str:
    choice = (expires or "never").strip().lower()
    if choice not in TOKEN_EXPIRES:
        raise HTTPException(400, "Expiration must be day, month, year, or never")
    now = utc_now()
    if choice == "day":
        return (now + timedelta(days=1)).isoformat()
    if choice == "month":
        return add_months(now, 1).isoformat()
    if choice == "year":
        return add_months(now, 12).isoformat()
    return ""


def token_is_expired(doc: dict[str, Any]) -> bool:
    expires_at = str(doc.get("expiresAt") or "").strip()
    if not expires_at:
        return False
    try:
        when = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
    except ValueError:
        return True
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when <= utc_now()


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def new_token() -> str:
    return TOKEN_PREFIX + secrets.token_urlsafe(32)


def token_prefix(token: str) -> str:
    return token[:16]


def session_role(request: Request) -> str:
    if is_sso_viewer_session(request.session):
        return ROLE_VIEWER
    return ROLE_ADMIN


def bearer_token(request: Request) -> str:
    header = str(request.headers.get("authorization") or "").strip()
    if header.lower().startswith("bearer "):
        return header[7:].strip()
    return ""


def _accounts():
    return mongo_db()["service_accounts"]


def _tokens():
    return mongo_db()["service_account_tokens"]


def ensure_access_indexes() -> None:
    _tokens().create_index("tokenHash", unique=True)
    _tokens().create_index("accountId")
    _accounts().create_index("name")


def lookup_token(token: str) -> dict[str, Any] | None:
    if not token.startswith(TOKEN_PREFIX):
        return None
    digest = hash_token(token)
    stored = _tokens().find_one({"tokenHash": digest})
    if not stored:
        return None
    account = _accounts().find_one({"_id": stored.get("accountId")})
    if not account:
        return None
    if token_is_expired(stored):
        raise HTTPException(status_code=401, detail="Token expired")
    _tokens().update_one({"_id": stored["_id"]}, {"$set": {"lastUsedAt": utc_now_iso()}})
    role = ROLE_ADMIN if account.get("role") == ROLE_ADMIN else ROLE_VIEWER
    return {
        "kind": "token",
        "user": str(account.get("name") or "service-account"),
        "role": role,
        "accountId": account["_id"],
        "tokenId": stored["_id"],
        "is_sso": False,
        "sso_role": role if role == ROLE_VIEWER else ROLE_ADMIN,
    }


def resolve_actor(request: Request) -> dict[str, Any]:
    cached = getattr(request.state, "actor", None)
    if cached:
        return cached
    token = bearer_token(request)
    if token:
        actor = lookup_token(token)
        if not actor:
            raise HTTPException(status_code=401, detail="Invalid or revoked token")
        request.state.actor = actor
        return actor
    user = request.session.get("user")
    if not user:
        raise HTTPException(status_code=401, detail="Not logged in")
    role = session_role(request)
    actor = {
        "kind": "session",
        "user": str(user),
        "role": role,
        "is_sso": bool(request.session.get("is_sso")),
        "sso_role": str(request.session.get("sso_role") or ""),
    }
    request.state.actor = actor
    return actor


def require_login(request: Request, *, allow_viewer: bool = False) -> dict[str, Any]:
    actor = resolve_actor(request)
    if not allow_viewer and actor["role"] == ROLE_VIEWER:
        raise HTTPException(status_code=403, detail="Access denied: view role is read-only")
    return actor


def require_admin_session(request: Request) -> dict[str, Any]:
    actor = resolve_actor(request)
    if actor.get("kind") != "session" or actor.get("role") != ROLE_ADMIN:
        raise HTTPException(status_code=403, detail="Admin login required")
    return actor


def remember_local_user(request: Request) -> None:
    """Auth owns local login. Record the session user here so the Users page can list them."""
    if request.session.get("is_sso"):
        return
    username = str(request.session.get("user") or "").strip()
    if not username:
        return
    try:
        col = mongo_db()["local_login_users"]
        user = col.find_one({"username": username})
        payload = {
            "username": username,
            "role": ROLE_ADMIN,
            "lastLogin": utc_now(),
        }
        if not user:
            payload["created_at"] = utc_now()
            col.insert_one(payload)
        else:
            col.update_one({"_id": user["_id"]}, {"$set": {"lastLogin": payload["lastLogin"]}})
    except Exception as exc:
        log.warning("Could not persist local user %s: %s", username, exc)


def remember_sso_user(request: Request) -> None:
    """Auth has no Mongo. Record SSO users here so the Users page still lists them."""
    if not request.session.get("is_sso"):
        return
    username = str(request.session.get("user") or "").strip()
    if not username:
        return
    sso_app_role = str(request.session.get("sso_role") or "")
    try:
        col = mongo_db()["sso_login_users"]
        user = col.find_one({"username": username})
        payload = {
            "username": username,
            "email": username,
            "password": "",
            "role": "sso_user",
            "sso_app_role": sso_app_role,
        }
        if not user:
            payload["created_at"] = utc_now()
            col.insert_one(payload)
        else:
            col.update_one(
                {"_id": user["_id"]},
                {"$set": {"sso_app_role": sso_app_role, "email": username}},
            )
    except Exception as exc:
        log.warning("Could not persist SSO user %s: %s", username, exc)


def actor_user_info(request: Request) -> dict[str, Any]:
    if request.session.get("user"):
        remember_local_user(request)
        remember_sso_user(request)
    actor = resolve_actor(request)
    saml_enabled = os.environ.get("ENABLE_SAML", "false").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }
    return {
        "user": actor["user"],
        "role": actor["role"],
        "can_admin": actor.get("kind") == "session" and actor.get("role") == ROLE_ADMIN,
        "is_sso": bool(actor.get("is_sso")),
        "sso_role": str(actor.get("sso_role") or ""),
        "saml_enabled": saml_enabled,
        "auth": actor.get("kind") or "session",
    }


def public_account(doc: dict[str, Any], token_count: int = 0) -> dict[str, Any]:
    role = ROLE_ADMIN if doc.get("role") == ROLE_ADMIN else ROLE_VIEWER
    return {
        "id": doc["_id"],
        "name": doc.get("name") or "",
        "role": role,
        "createdAt": doc.get("createdAt") or "",
        "createdBy": doc.get("createdBy") or "",
        "tokenCount": token_count,
    }


def public_token(doc: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": doc["_id"],
        "name": doc.get("name") or "Token",
        "prefix": doc.get("prefix") or "",
        "createdAt": doc.get("createdAt") or "",
        "lastUsedAt": doc.get("lastUsedAt") or "",
        "expires": doc.get("expires") or "never",
        "expiresAt": doc.get("expiresAt") or "",
        "expired": token_is_expired(doc),
    }
