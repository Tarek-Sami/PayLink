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
    const poolLimit = Number(process.env.DB_CONNECTION_LIMIT || 0);
    const poolQuery = Number.isFinite(poolLimit) && poolLimit > 0 ? `&connection_limit=${poolLimit}` : "";
    process.stdout.write(`postgresql://${user}:${pass}@${host}:${port}/${db}?schema=public${poolQuery}`);
  ')"
  export DATABASE_URL
fi

if [ -z "${RABBITMQ_URL:-}" ] && [ -n "${RABBITMQ_HOST:-}" ]; then
  RABBITMQ_URL="$(node -e '
    const encode = (v) =>
      encodeURIComponent(v).replace(
        /[!\x27()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      );
    const user = encode(process.env.RABBITMQ_USER || "guest");
    const pass = encode(process.env.RABBITMQ_PASS || "guest");
    const host = process.env.RABBITMQ_HOST || "rabbitmq";
    const port = process.env.RABBITMQ_PORT || "5672";
    process.stdout.write(`amqp://${user}:${pass}@${host}:${port}`);
  ')"
  export RABBITMQ_URL
fi

exec "$@"
