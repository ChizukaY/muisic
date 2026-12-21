import postgres from "postgres";

// Une seule connexion partagée (réutilisée entre les rechargements en dev)
const g = globalThis as unknown as { __muisicSql?: postgres.Sql; __muisicSchema?: Promise<void> };

function client(): postgres.Sql {
  if (!g.__muisicSql) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL n'est pas défini");
    g.__muisicSql = postgres(url, { max: 10, onnotice: () => {} });
  }
  return g.__muisicSql;
}

const SCHEMA = `
create table if not exists users (
  id serial primary key,
  username text not null unique,
  password_hash text not null,
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);
create table if not exists sessions (
  token_hash text primary key,
  user_id integer not null references users(id) on delete cascade,
  expires_at timestamptz not null
);
create table if not exists songs (
  pathname text primary key,
  title text not null,
  artist text,
  cover text,
  size bigint not null default 0,
  uploaded_by integer references users(id) on delete set null,
  uploaded_at timestamptz not null default now()
);
create table if not exists playlists (
  id uuid primary key,
  user_id integer not null references users(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now()
);
create table if not exists playlist_songs (
  playlist_id uuid not null references playlists(id) on delete cascade,
  pathname text not null references songs(pathname) on delete cascade,
  position integer not null,
  primary key (playlist_id, pathname)
);
create table if not exists likes (
  user_id integer not null references users(id) on delete cascade,
  pathname text not null references songs(pathname) on delete cascade,
  liked_at timestamptz not null default now(),
  primary key (user_id, pathname)
);
create index if not exists playlists_user on playlists(user_id);
`;

async function init(sql: postgres.Sql) {
  await sql.unsafe(SCHEMA);
  // Premier lancement : crée le compte admin à partir des variables d'environnement
  const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from users`;
  if (n === 0) {
    const username = (process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD;
    if (!password) throw new Error("ADMIN_PASSWORD n'est pas défini (nécessaire au premier lancement)");
    const { hashPassword } = await import("./password");
    await sql`insert into users (username, password_hash, is_admin) values (${username}, ${await hashPassword(password)}, true)`;
  }
}

/** Base prête à l'emploi (le schéma est créé au premier appel). */
export async function db(): Promise<postgres.Sql> {
  const sql = client();
  g.__muisicSchema ??= init(sql).catch((e) => {
    g.__muisicSchema = undefined;
    throw e;
  });
  await g.__muisicSchema;
  return sql;
}
