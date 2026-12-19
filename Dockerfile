# ── Stage 1: Build React ──────────────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM node:22-alpine AS frontend-build
WORKDIR /build
# .git is excluded from the build context (see .dockerignore), so the commit hash
# shown in the sidebar footer is passed in from the host instead of using `git`
# inside the image. See docker-compose.yml's build.args for how these are set.
ARG GIT_HASH=unknown
ARG GIT_DATE=
ARG APP_VERSION=
ENV GIT_HASH=$GIT_HASH
ENV GIT_DATE=$GIT_DATE
ENV APP_VERSION=$APP_VERSION
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build:docker

# ── Stage 2: the PostgreSQL client, for its two programs only ────────────────
# Debian's postgresql-client package starts pg_dump and pg_restore through Perl wrapper scripts (pg_wrapper) and so brings full Perl
# into the image. Oikos needs only the two programs themselves: they are taken from here, and the final image gets the libraries they
# link against, not the client package, its wrappers or Perl.
FROM python:3.13-slim AS pgclient
RUN set -eux \
 && apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
 && . /etc/os-release \
 && arch="$(dpkg --print-architecture)" \
 && printf 'Types: deb\nURIs: https://apt.postgresql.org/pub/repos/apt\nSuites: %s-pgdg\nComponents: main\nArchitectures: %s\nSigned-By: /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc\n' \
      "$VERSION_CODENAME" "$arch" > /etc/apt/sources.list.d/pgdg.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-18 \
 && install -d /pg/bin \
 && cp /usr/lib/postgresql/18/bin/pg_dump /usr/lib/postgresql/18/bin/pg_restore /pg/bin/

# ── Stage 3: Python app ───────────────────────────────────────────────────────
FROM python:3.13-slim

# No compiler, no -dev packages, no curl, no Perl, no pip: every Python dependency installs from a ready-built wheel (psycopg2-binary
# carries its own libpq), and what is not in the image cannot have a vulnerability. `apt-get upgrade` brings in the security fixes Debian
# has published since the base image was built. pg_dump / pg_restore (the backups) come from stage 2 with the libraries they link against,
# from the same PostgreSQL repository.
COPY --from=pgclient /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
COPY --from=pgclient /etc/apt/sources.list.d/pgdg.sources /etc/apt/sources.list.d/pgdg.sources
COPY --from=pgclient /pg/bin/ /usr/lib/postgresql/18/bin/
ENV PATH="/usr/lib/postgresql/18/bin:${PATH}"
RUN set -eux \
 && apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends ca-certificates libpq5 libzstd1 liblz4-1 libxxhash0 \
 && rm -rf /var/lib/apt/lists/* \
 && missing="$(ldd /usr/lib/postgresql/18/bin/pg_dump /usr/lib/postgresql/18/bin/pg_restore | grep 'not found' || true)" \
 && if [ -n "$missing" ]; then echo "pg_dump / pg_restore are missing libraries: $missing"; exit 1; fi \
 && pg_dump --version && pg_restore --version

WORKDIR /app

# Python dependencies, then pip itself goes: Oikos never installs a package while it runs, and pip's own bundled copies of urllib3,
# msgpack and setuptools are older than the ones Oikos uses. Then Debian's perl-base: nothing in Oikos runs Perl, and only the package
# tools (dpkg, apt, debconf) need it, which the finished image never runs — it is rebuilt from scratch for every release.
COPY requirements.txt ./
RUN set -eux \
 && pip install --no-cache-dir -r requirements.txt \
 && python -m pip uninstall -y pip \
 && rm -f /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.* \
 && rm -rf /root/.cache \
 && dpkg --purge --force-remove-essential --force-depends perl-base \
 && python -c "import importlib.util, shutil, sys; left = [x for x in ('perl', 'pip', 'pip3', 'curl') if shutil.which(x)] + (['pip module'] if importlib.util.find_spec('pip') else []); print('left in the image:', left or 'nothing'); sys.exit(1 if left else 0)"

# Application source
COPY . .

# Inject pre-built React (replaces any stale local dist)
COPY --from=frontend-build /build/dist ./frontend/dist

# The release version (vYYYY-MM-DD.HF) — also reported by /api/health
ARG APP_VERSION=
ENV APP_VERSION=$APP_VERSION

ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

EXPOSE 8000

CMD ["uvicorn", "api.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "2"]
