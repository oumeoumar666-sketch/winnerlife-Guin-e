-- Schéma WinnerLife — jeu de dames et tournois 32 joueurs.
-- Compatible PostgreSQL (Render Postgres, Supabase, Neon, VPS…).
--
-- Les montants sont en francs guinéens (GNF), en entiers : aucune devise
-- n'a de sous-unité en GNF, donc jamais de flottant dans les calculs.

-- Un compte peut être ouvert par e-mail (connexion sans SMS) ou par
-- téléphone (ancienne connexion SMS, conservée). Le numéro Mobile Money
-- utilisé pour les dépôts/retraits est collecté dans le dossier KYC.
create table if not exists users (
  id           text primary key,
  phone        text unique,
  email        text,
  display_name text not null,
  auth_token   text unique,
  firebase_uid text,
  created_at   timestamptz not null default now()
);

-- Migration douce des bases existantes : le téléphone n'est plus obligatoire
-- et l'e-mail devient l'identifiant de connexion principal.
alter table users alter column phone drop not null;
alter table users add column if not exists email text;
alter table users add column if not exists firebase_uid text;
create unique index if not exists users_email_unique on users (email);

-- Un compte Firebase ne peut être relié qu'à un seul joueur WinnerLife.
-- L'index est partiel : les comptes OTP/SMS existants gardent firebase_uid NULL.
create unique index if not exists users_firebase_uid_unique
  on users (firebase_uid) where firebase_uid is not null;

create table if not exists wallets (
  user_id      text primary key references users(id) on delete cascade,
  balance_gnf  bigint not null default 0 check (balance_gnf >= 0),
  updated_at   timestamptz not null default now()
);

-- Blocage administratif d'un compte. La ligne existe tant que le compte est
-- bloqué ; la suppression de la ligne le réactive. L'historique des mouvements
-- reste intact, seul l'accès au compte est suspendu.
create table if not exists player_blocks (
  user_id      text primary key references users(id) on delete cascade,
  reason       text,
  blocked_at   timestamptz not null default now()
);

-- Journal des mouvements. Chaque modification de solde a sa ligne ici :
-- le solde est un cache, le journal est la vérité comptable.
create table if not exists transactions (
  id              text primary key,
  user_id         text not null references users(id),
  kind            text not null,
  amount_gnf      bigint not null,          -- positif = crédit, négatif = débit
  status          text not null,            -- pending | completed | cancelled
  operator        text,
  phone_number    text,
  reference       text,
  idempotency_key text,
  created_at      timestamptz not null default now(),
  settled_at      timestamptz,
  -- Clé d'idempotence : rejouer une requête ne doit jamais débiter deux fois.
  -- En PostgreSQL, plusieurs NULL restent autorisés dans une contrainte unique.
  constraint transactions_idempotency unique (user_id, idempotency_key)
);

create index if not exists transactions_user_idx
  on transactions (user_id, created_at desc);

-- Un identifiant de transaction Mobile Money ne peut servir qu'à un seul
-- dépôt. L'index est partiel : les autres mouvements (pari, tournoi) peuvent
-- réutiliser leur propre référence interne.
create unique index if not exists transactions_deposit_reference_unique
  on transactions (reference)
  where kind = 'deposit' and reference is not null;

-- Paris de casino et de courses virtuelles. La ligne `transactions` garde le
-- mouvement net du portefeuille ; cette table garde le détail du tirage et la
-- clé d'idempotence pour rejouer une réponse sans jamais redébiter.
create table if not exists casino_bets (
  id                text primary key,
  user_id           text not null references users(id) on delete cascade,
  game              text not null,           -- roulette | slots | racing
  stake_gnf         bigint not null check (stake_gnf > 0),
  payout_gnf        bigint not null default 0 check (payout_gnf >= 0),
  net_gnf           bigint not null,
  balance_after_gnf bigint not null check (balance_after_gnf >= 0),
  details           jsonb not null,
  transaction_id    text references transactions(id),
  idempotency_key   text not null,
  created_at        timestamptz not null default now(),
  constraint casino_bets_idempotency unique (user_id, idempotency_key)
);

create index if not exists casino_bets_user_idx
  on casino_bets (user_id, created_at desc);

-- Aviator : chaque manche publie l'empreinte de sa graine avant le vol et la
-- graine elle-même après le crash. Les paris gardent la mise débitée, le
-- multiplicateur d'encaissement et le gain crédité.
create table if not exists aviator_rounds (
  id                 text primary key,
  seed               text not null,
  seed_hash          text not null,
  crash_cents        int not null check (crash_cents >= 100),
  status             text not null default 'waiting', -- waiting | flying | crashed | interrupted
  waiting_started_at timestamptz not null,
  flight_started_at  timestamptz,
  crashed_at         timestamptz,
  created_at         timestamptz not null default now()
);

create index if not exists aviator_rounds_created_idx
  on aviator_rounds (created_at desc);

create table if not exists aviator_bets (
  id                    text primary key,
  round_id              text not null,
  user_id               text not null references users(id) on delete cascade,
  stake_gnf             bigint not null check (stake_gnf > 0),
  auto_cashout_cents    int,
  status                text not null default 'pending', -- pending | won | lost | refunded
  cashout_cents         int,
  payout_gnf            bigint not null default 0 check (payout_gnf >= 0),
  net_gnf               bigint not null default 0,
  balance_after_gnf     bigint not null default 0 check (balance_after_gnf >= 0),
  transaction_id        text references transactions(id),
  payout_transaction_id text references transactions(id),
  idempotency_key       text not null,
  created_at            timestamptz not null default now(),
  settled_at            timestamptz,
  constraint aviator_bets_idempotency unique (user_id, idempotency_key),
  constraint aviator_bets_one_per_round unique (round_id, user_id)
);

create index if not exists aviator_bets_user_idx
  on aviator_bets (user_id, created_at desc);

create index if not exists aviator_bets_round_idx
  on aviator_bets (round_id, status);

create table if not exists tournaments (
  id              text primary key,
  name            text not null,
  game            text not null default 'draughts10',
  format          text not null default 'swiss',
  entry_fee_gnf   bigint not null default 0,
  max_players     int not null default 32,
  rounds          int not null default 5,
  move_time_ms    int not null default 60000,
  status          text not null default 'open', -- open | running | finished | cancelled
  prize_pool_gnf  bigint not null default 0,
  starts_at       timestamptz,
  created_at      timestamptz not null default now()
);

create table if not exists tournament_entries (
  id                  text primary key,
  tournament_id       text not null references tournaments(id) on delete cascade,
  user_id             text not null references users(id),
  paid_transaction_id text references transactions(id),
  seed                int,
  created_at          timestamptz not null default now(),
  constraint tournament_entries_unique unique (tournament_id, user_id)
);

-- Parties terminées, archivées par le serveur (jamais par le client).
-- `state` garde la partie complète (coups légaux, historique, moteur) : c'est
-- la pièce à conviction en cas de litige sur un résultat ou un prix.
create table if not exists games (
  id            text primary key,
  game          text not null default 'draughts10',
  white_user_id text,
  black_user_id text,
  result_status text not null,          -- whiteWins | blackWins | draw
  result_reason text not null,          -- timeout | resignation | noMoves…
  winner        text,                   -- white | black | null (nulle)
  move_count    int not null default 0,
  started_at    timestamptz,
  finished_at   timestamptz,
  state         jsonb not null,
  created_at    timestamptz not null default now()
);

create index if not exists games_white_idx on games (white_user_id, finished_at desc);
create index if not exists games_black_idx on games (black_user_id, finished_at desc);

-- Compétitions de course 3D (F1 / MotoGP). L'état complet de la compétition
-- (manches, grille, résultats, champion) est conservé en JSONB : le serveur
-- reste l'autorité et peut reprendre après un redémarrage. Les soldes et les
-- prix restent dans les tables tournaments / transactions.
create table if not exists racing_tournaments (
  id          text primary key,
  data        jsonb not null,
  updated_at  timestamptz not null default now()
);

-- Dossiers de vérification d'identité (KYC). Un utilisateur peut soumettre un
-- nouveau dossier après un refus ; l'historique complet est conservé.
-- La pièce justificative est stockée en base64 (photo ou PDF, 4 Mo maximum)
-- pour rester portable entre Render, Supabase et un VPS, sans dépendre d'un
-- stockage objet externe. Elle n'est jamais renvoyée au joueur.
create table if not exists kyc_submissions (
  id                text primary key,
  user_id           text not null references users(id) on delete cascade,
  phone             text,             -- numéro Mobile Money pour les retraits
  full_name         text not null,
  date_of_birth     date not null,
  id_type           text not null, -- national_id | passport | driving_license | consular_card
  id_number_hash    text not null, -- empreinte SHA-256, jamais le numéro en clair
  id_number_last4   text not null,
  document_mime     text not null,
  document_data     text not null,
  status            text not null default 'pending', -- pending | verified | rejected
  rejection_reason  text,
  submitted_at      timestamptz not null default now(),
  reviewed_at       timestamptz
);

-- Migration douce : le numéro Mobile Money est désormais saisi au KYC.
alter table kyc_submissions add column if not exists phone text;

create index if not exists kyc_submissions_user_idx
  on kyc_submissions (user_id, submitted_at desc);

create index if not exists kyc_submissions_status_idx
  on kyc_submissions (status, submitted_at);

create table if not exists login_codes (
  id          text primary key,
  phone       text,
  email       text,
  code_hash   text not null,
  expires_at  timestamptz not null,
  consumed_at timestamptz,
  created_at  timestamptz not null default now()
);

-- Migration douce : un code peut viser un téléphone (SMS) ou un e-mail.
alter table login_codes alter column phone drop not null;
alter table login_codes add column if not exists email text;

create index if not exists login_codes_phone_idx
  on login_codes (phone, created_at desc);

create index if not exists login_codes_email_idx
  on login_codes (email, created_at desc);

-- Journal d'audit des actions d'administration. Il est en ajout seul :
-- aucune route ne le modifie ni ne le supprime. `details` garde une trace
-- utile (montants, motif, identifiants) sans jamais stocker le jeton admin.
create table if not exists admin_audit_log (
  id           text primary key,
  actor        text not null,
  action       text not null,
  target_type  text,
  target_id    text,
  method       text not null,
  path         text not null,
  status_code  int not null,
  details      jsonb,
  ip           text,
  user_agent   text,
  created_at   timestamptz not null default now()
);

create index if not exists admin_audit_created_idx
  on admin_audit_log (created_at desc);

create index if not exists admin_audit_action_idx
  on admin_audit_log (action, created_at desc);

create index if not exists admin_audit_target_idx
  on admin_audit_log (target_type, target_id, created_at desc);

-- Tournoi de dames par défaut, pour que l'app ait quelque chose à afficher.
insert into tournaments (id, name, game, format, entry_fee_gnf, max_players, rounds, move_time_ms, status)
values ('dames_tournoi_1', 'Dames 10×10 — Tournoi Pro', 'draughts10', 'swiss', 10000, 32, 5, 60000, 'open')
on conflict (id) do nothing;
