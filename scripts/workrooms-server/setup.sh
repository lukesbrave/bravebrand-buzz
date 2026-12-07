#!/bin/sh
# Starts or resumes a Workrooms community on this server. install.mjs copies
# this folder to the server and runs it there.
#
#   setup.sh <hostname>                      install Docker and fetch the images
#   setup.sh <hostname> <owner-public-key>   also create and start the community
#
# The owner key is the 64-character hex public key from the owner's app. The
# owner's private key never comes to this server.
set -eu
umask 077
cd "$(dirname "$0")"

die() {
	echo "$*" >&2
	exit 1
}

host=${1:-}
owner=${2:-}
echo "$host" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$' ||
	die "Supply the community hostname, such as team.example.com."
[ ${#host} -le 253 ] || die "That hostname is too long."
if [ -n "$owner" ]; then
	echo "$owner" | grep -Eq '^[0-9a-f]{64}$' ||
		die "Supply the owner's public key as 64 hex characters."
fi

if ! command -v docker >/dev/null 2>&1; then
	echo "Installing Docker…"
	curl -fsSL https://get.docker.com | sh
fi
docker compose version >/dev/null 2>&1 ||
	die "Docker is installed without the Compose plugin. Install docker-compose-plugin and run this again."

image="ghcr.io/block/buzz@sha256:84f34c5b801192665b1a05939518d746f25184babf4d6e927d0de7e12e9c5674"
# Some registries serve a release by tag but reject a cold digest lookup.
# Cache the tagged images. Compose below still selects the reviewed digests.
for tag in ghcr.io/block/buzz:0.3.0 caddy:2-alpine \
	postgres:17-alpine@sha256:d3244e8ce3f165ee3c93d9c4a4b1d0fe48b3a89e2287b717fdcbbde92d405065 \
	redis:7-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe \
	pgsty/mc:RELEASE.2026-09-16T00-00-00Z pgsty/silo:RELEASE.2026-09-16T00-00-00Z; do
	docker image inspect "$tag" >/dev/null 2>&1 || docker pull "$tag"
done

if [ -z "$owner" ]; then
	echo "prepared"
	exit 0
fi

random() {
	od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'
}
if [ ! -f .env ]; then
	new=$(mktemp .env.XXXXXX)
	cat >"$new" <<SETTINGS
BUZZ_DOMAIN=$host
RELAY_URL=wss://$host
BUZZ_MEDIA_BASE_URL=https://$host/media
BUZZ_MEDIA_SERVER_DOMAIN=$host
BUZZ_CORS_ORIGINS=https://$host
BUZZ_REQUIRE_AUTH_TOKEN=true
BUZZ_REQUIRE_RELAY_MEMBERSHIP=true
BUZZ_ALLOW_NIP_OA_AUTH=true
BUZZ_AUTO_MIGRATE=true
BUZZ_PUSH_ENABLED=false
BUZZ_INVITE_V1_INVALID_AFTER=$(date -u +%Y-%m-%dT%H:%M:%SZ)
BUZZ_IMAGE=$image
RELAY_OWNER_PUBKEY=$owner
BUZZ_RELAY_PRIVATE_KEY=$(random 32)
BUZZ_GIT_HOOK_HMAC_SECRET=$(random 32)
POSTGRES_PASSWORD=$(random 24)
REDIS_PASSWORD=$(random 24)
BUZZ_S3_ACCESS_KEY=$(random 12)
BUZZ_S3_SECRET_KEY=$(random 24)
BUZZ_S3_BUCKET=buzz-media
SETTINGS
	mv "$new" .env
fi
saved() {
	sed -n "s/^$1=//p" .env
}
[ "$(saved BUZZ_DOMAIN)" = "$host" ] ||
	die "This server already hosts a community at $(saved BUZZ_DOMAIN)."
[ "$(saved RELAY_OWNER_PUBKEY)" = "$owner" ] ||
	die "This server's community already has a different owner key. Nothing was changed."
# A community keeps the server software it was created with until this script
# moves it to the one named above. The start below restarts the relay on it;
# the database, files and settings are kept.
moved=
if [ "$(saved BUZZ_IMAGE)" != "$image" ]; then
	new=$(mktemp .env.XXXXXX)
	grep -v '^BUZZ_IMAGE=' .env >"$new"
	echo "BUZZ_IMAGE=$image" >>"$new"
	mv "$new" .env
	moved=1
fi
# The relay still accepts invite links in an older format that anyone holding
# its private key could make. The app only asks for the newer kind, so a
# community set up before this line existed refuses the older kind from now on.
if [ -z "$(saved BUZZ_INVITE_V1_INVALID_AFTER)" ]; then
	echo "BUZZ_INVITE_V1_INVALID_AFTER=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >>.env
fi

WORKROOMS_ENV=$PWD/.env
export WORKROOMS_ENV
dc() {
	docker compose -p "${WORKROOMS_PROJECT:-workrooms}" --env-file .env \
		-f compose.yml -f compose.vps.yml "$@"
}
# A gateway that is already running keeps the Caddyfile it started with.
running=$(dc ps -q gateway 2>/dev/null || true)
dc up -d --wait
routes=$(cksum <Caddyfile)
if [ -n "$running" ] && [ "$(cat .caddyfile.applied 2>/dev/null || true)" != "$routes" ]; then
	dc restart gateway
fi
echo "$routes" >.caddyfile.applied

relay=$(curl --fail --silent --show-error --max-time 10 \
	-H "Host: $host" -H "Accept: application/nostr+json" \
	"http://127.0.0.1:${WORKROOMS_LOCAL_PORT:-18479}/" |
	sed -n 's/.*"self"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{64\}\)".*/\1/p')
[ -n "$relay" ] || die "The relay started but did not report its identity."
echo "relay=$relay"
[ -z "$moved" ] || echo "updated=relay"
