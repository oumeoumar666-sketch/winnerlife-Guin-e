# IA autonome WinnerLife

Service Python séparé qui gère automatiquement les matchs réels suivis par
WinnerLife (football, basketball et football américain) : création des matchs
à venir avec leurs cotes, clôture des paris au coup d'envoi, import des
matchs déjà en direct, score/minute en direct, règlement en fin de match et
annulation des matchs reportés ou annulés.

Il fonctionne en tâche de fond (pendant que l'utilisateur dort ou est en
classe) et s'administre depuis **Gestion WinnerLife** (écran « IA autonome »).

## Principes

- **Source réelle sans clé payante** : API publique ESPN
  (`https://site.api.espn.com/apis/site/v2/sports/<sport>/<ligue>/scoreboard`),
  avec User-Agent navigateur (obligatoire, 403 sinon). Compétitions suivies :
  huit ligues de football (`eng.1`, `fra.1`, `ger.1`, `esp.1`, `ita.1`,
  `uefa.champions`, `uefa.europa`, `uefa.europa.conf`), la NBA (`nba`,
  basket) et la NFL (`nfl`, football américain).
- **Le backend reste l'autorité** : l'IA ne modifie jamais directement les
  soldes, cotes figées, mises ou gains. Elle appelle les routes
  `/api/admin/football/matches/*` du backend Node avec
  `x-admin-actor: IA WinnerLife` (encodé), qui appliquent les règles et
  inscrivent chaque opération au journal d'audit (`football.match.import`,
  `football.match.live`, `football.match.close`, `football.match.settle`,
  `football.match.cancel`).
- **Cotes** : les cotes américaines ESPN (`moneyLine`, `+110`, `-120`) sont
  converties en cotes décimales. Au football, la double chance et le match nul
  remboursé sont dérivés des trois cotes 1X2 avec une marge configurable ;
  l'handicap et les totaux viennent de `pointSpread` / `overUnder` quand ils
  sont complets. En NBA/NFL, le résultat est à deux issues et les marchés
  handicap (spread) et total (points) suivent les mêmes règles. ESPN ne
  fournit pas de marché « les deux équipes marquent » : il n'est pas inventé.
  Un match n'est créé que si les cotes requises sont complètes, dans les
  bornes configurées et avec une marge (overround) sous le plafond.
- **Règlement** : en prolongations ou tirs au but (ESPN `period > 2` ou
  mention AET/Pens), le score des 90 minutes est reconstitué avec les deux
  premières `linescores`. Si elles manquent, l'IA ne règle pas et signale
  « règlement manuel requis ».
- **Paris fermés** : le backend refuse toute mise sur un match `live`,
  `closed`, `settled` ou `cancelled`. Un match importé en direct n'a aucun
  marché actif.

## Cycle automatique

Toutes les `scan_interval_seconds` secondes (180 s par défaut, 30 à 3600) :

1. lecture des scoreboards ESPN de la veille au dernier jour de la fenêtre
   (`prematch_window_hours`, 168 h par défaut), avec cache (3 min pour le jour
   courant, 15 min pour les jours futurs) et six requêtes en parallèle ;
2. récupération des matchs gérés par l'IA dans le backend (`upcoming` +
   `live`) ;
3. pour chaque match géré : actualisation des cotes/horaire tant qu'il est
   ouvert, clôture à `close_before_seconds` du coup d'envoi, poussée du score
   live, règlement après `settle_delay_seconds` de vérification, annulation
   des matchs reportés/annulés ;
4. pour les nouveaux matchs de la source : création des matchs à venir dans la
   fenêtre (cotes obligatoires si `require_odds`) et import des matchs en
   direct commencés depuis moins de `live_create_window_minutes` ;
5. journalisation des actions et des événements (coup d'envoi, but, fin de
   match, report/annulation) consultables dans l'admin.

Les matchs saisis manuellement (`aiManaged: false`) ne sont jamais touchés.

## Garde-fous

| Réglage | Défaut | Effet |
| --- | --- | --- |
| `enabled` | `true` | Interrupteur général du service |
| `paused` | `false` | Pause immédiate (bouton Pause/Reprendre) |
| `dry_run` | `false` | Mode simulation : aucune écriture backend, actions « simulées » |
| `auto_create` | `true` | Création des matchs à venir |
| `auto_create_live` | `true` | Import des matchs déjà en direct |
| `auto_close` | `true` | Clôture des paris avant le coup d'envoi |
| `auto_live` | `true` | Score et minute en direct |
| `auto_settle` | `true` | Règlement automatique en fin de match |
| `auto_cancel` | `true` | Annulation des matchs reportés/annulés |
| `require_odds` | `true` | Aucune création sans cotes 1X2 complètes |
| `max_matches_per_cycle` | `8` | Plafond de créations par cycle (1 à 30) |
| `max_managed_matches` | `60` | Plafond de matchs actifs gérés par l'IA (5 à 200) |
| `prematch_window_hours` | `168` | Fenêtre de création des matchs à venir (6 à 168) |
| `close_before_seconds` | `120` | Clôture anticipée avant le coup d'envoi (0 à 1800) |
| `settle_delay_seconds` | `180` | Délai de vérification avant règlement (0 à 3600) |
| `live_create_window_minutes` | `30` | Délai max après le coup d'envoi pour importer un direct (5 à 120) |
| `min_odds` / `max_odds` | `1.10` / `30.0` | Bornes des cotes source acceptées |
| `odds_margin_percent` | `6.0` | Marge appliquée à la double chance dérivée |
| `max_overround` | `1.35` | Somme max des probabilités implicites 1X2 de la source |
| `leagues` | les 10 | Compétitions suivies (8 football + NBA + NFL) |

Les plafonds de mise, cotes des paris joueur et gains restent appliqués par le
backend. Toute modification de réglage, pause, reprise, scan manuel et chaque
écriture de match sont tracés (journal d'audit backend + journal d'actions IA).

## Installation et démarrage (Windows)

Prérequis : Python 3.11+ (testé avec 3.14).

```bat
cd C:\Users\Oumar Camara\StudioProjects\winnerlife\ai
copy .env.example .env
:: éditer .env : AI_SERVICE_TOKEN (secret long) et ADMIN_TOKEN (= ADMIN_TOKEN du backend)
run-ai.bat
```

`run-ai.bat` crée `.venv`, installe `requirements.txt` et lance uvicorn sur
`http://127.0.0.1:8010`. Sous Linux/macOS : `./run-ai.sh`.

Côté backend Node (`winnerlife/backend/.env`), ajouter :

```env
AI_SERVICE_URL=http://127.0.0.1:8010
AI_SERVICE_TOKEN=le-meme-secret-que-dans-ai/.env
```

Sans `AI_SERVICE_URL`, les routes `/api/admin/ai/*` répondent `503
ai_disabled` et le reste de l'application fonctionne normalement. Quand le
service IA n'est pas lancé, l'admin affiche « service injoignable ».

Le service n'écoute que sur `127.0.0.1` et exige
`Authorization: Bearer <AI_SERVICE_TOKEN>` sur toutes les routes sauf
`/health`.

## Déploiement sur Render

Le service IA ne peut pas rester sur le PC si le backend tourne sur Render :
`http://127.0.0.1:8010` désigne le conteneur Render du backend, pas votre
machine. Déployer `ai/` comme **second service Web Render** (le blueprint
`render.yaml` à la racine le déclare sous le nom `winnerlife-ai`) :

- racine du dépôt : `ai` ;
- build : `pip install -r requirements.txt` ;
- démarrage : `uvicorn app.main:app --host 0.0.0.0 --port $PORT` ;
- health check : `/health` ;
- variables :
  - `AI_SERVICE_TOKEN` : secret long, identique à celui du backend ;
  - `ADMIN_TOKEN` : identique à `ADMIN_TOKEN` du backend ;
  - `BACKEND_URL=https://<backend>.onrender.com` (sans `/api`) ;
  - `AI_DB_PATH=/var/data/ai.sqlite3` avec un disque persistant monté sur
    `/var/data` (sinon la base SQLite est perdue à chaque redéploiement) ;
  - `AI_DISABLE_SCHEDULER=0` ;
  - `AI_PREMATCH_WINDOW_HOURS=168` et
    `AI_LEAGUES=eng.1,fra.1,ger.1,esp.1,ita.1,uefa.champions,uefa.europa,uefa.europa.conf,nba,nfl`
    (valeurs initiales ; la configuration déjà enregistrée dans SQLite reste
    prioritaire).

Après un redéploiement avec un disque persistant existant, ouvrir
**Gestion WinnerLife → IA autonome** et vérifier que la **Fenêtre à venir**
est à **168 h** et que les compétitions **NBA** et **NFL** sont bien cochées
(les anciennes configurations SQLite ne contiennent que les 8 ligues de
football). ESPN ne garantit pas des cotes chaque jour pour NBA/NFL : les
matchs sans cotes complètes sont ignorés jusqu'au cycle suivant.

Côté backend Render, définir `AI_SERVICE_URL=https://winnerlife-ai.onrender.com`
(ou l'URL réelle du service IA) et le même `AI_SERVICE_TOKEN`, puis
redéployer. Vérifier dans Gestion WinnerLife → **IA autonome** que le backend
est joignable et que le service répond.

Sur l'offre Render gratuite, un service Web est mis en veille après 15 minutes
sans trafic : le planificateur s'arrête et le premier appel après réveil peut
dépasser le délai de 20 s du proxy (`ai_unavailable`). Pour une IA active la
nuit et en journée, utiliser une instance toujours active (`starter`).

## Routes du service (relayées par `/api/admin/ai/*`)

| Méthode | Route | Rôle |
| --- | --- | --- |
| GET | `/health` | Disponibilité (sans jeton) |
| GET | `/status` | État, dernier cycle, dernier scan, erreur, backend |
| GET | `/config` | Réglages et compétitions disponibles |
| PATCH | `/config` | Mise à jour partielle validée |
| POST | `/pause` / `/resume` | Pause / reprise immédiate |
| POST | `/run` | Déclenche un cycle en arrière-plan (`started`, `running`) |
| GET | `/actions?limit&action&success` | Journal des actions IA |
| GET | `/events?limit` | Événements détectés (coup d'envoi, but, fin, report) |

## Fichiers

- `app/config.py` : réglages validés et garde-fous par défaut.
- `app/espn.py` : lecture ESPN, conversion des cotes, états et score 90 min.
- `app/backend.py` : client des routes admin du backend Node.
- `app/engine.py` : cycle autonome, réconciliation et journalisation.
- `app/storage.py` : SQLite local (config, actions, événements, horodatages).
- `app/main.py` : API FastAPI et authentification par jeton de service.
- `tests/` : tests unitaires (configuration, parsing ESPN, moteur, API).

## Tests

```bat
cd C:\Users\Oumar Camara\StudioProjects\winnerlife\ai
.venv\Scripts\python.exe -m unittest discover -s tests -t . -v
```
