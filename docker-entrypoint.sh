#!/bin/sh
set -eu

if [ -z "${DATABASE_URL:-}" ] && [ -n "${POSTGRES_USER:-}" ] && [ -n "${POSTGRES_DB:-}" ]; then
  DATABASE_URL="$(node -e '
    const encode = (v) =>
      encodeURIComponent(v).replace(
        /[!\x27()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      );
    const user = encode(process.env.POSTGRES_USER ?? "");
    const pass = encode(process.env.POSTGRES_PASSWORD ?? "");
    const host = process.env.POSTGRES_HOST || "postgres";
    const port = process.env.POSTGRES_PORT || "5432";
    const db = encode(process.env.POSTGRES_DB ?? "");
    process.stdout.write(`postgresql://${user}:${pass}@${host}:${port}/${db}?schema=public`);
  ')"
  export DATABASE_URL
fi

exec "$@"
