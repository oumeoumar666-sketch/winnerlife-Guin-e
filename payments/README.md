# Agrégateur de paiements WinnerLife

Service Python (FastAPI) qui automatise les dépôts et retraits Mobile Money
**sans jamais toucher directement aux soldes** : le backend Node reste
l'unique autorité du portefeuille et du journal `transactions`.

```
Joueur Flutter ──► Backend Node ──► Service paiements (ce dossier) ──► Orange Money (API officielle)
                       ▲                     │
                       └─── rappel signé ────┘   (confirmation / annulation, avec relances)
                                               ▲
                       webhook opérateur signé ┘
```

## Ce que fait le service

1. Le backend crée la transaction en attente (`pending`) puis appelle
   `POST /deposits` ou `POST /withdrawals` avec `PAYMENTS_SERVICE_TOKEN`.
2. Le service crée une **intention de paiement** (référence `WL-DEP-…` ou
   `WL-WDR-…`, idempotente par `transactionId`) et appelle la passerelle :
   - `sandbox` : lien de paiement simulé (aucun argent réel), page de
     validation locale ;
   - `orange_money` : API officielle Orange Money (jeton OAuth2
     `client_credentials`, création de paiement Web Payment, consultation de
     statut, décaissement configurable).
3. Un paiement n'est **jamais validé sur un simple retour navigateur** : seule
   une notification signée HMAC (`POST /webhooks/orange` ou
   `/webhooks/sandbox`) ou une consultation de statut officielle avec montant
   et devise identiques fait passer l'intention à `succeeded`.
4. Le service appelle alors le backend Node
   (`POST /api/internal/payments/transactions/:id/confirm` ou `/cancel`) avec
   le jeton de service. En cas d'échec réseau, il réessaie avec un délai
   croissant (backoff exponentiel) ; un conflit est signalé en revue manuelle.
5. Un rapprochement périodique interroge l'opérateur pour les intentions en
   attente, expire les demandes de dépôt non payées et place les retraits non
   confirmés en `manual_review`.

## Machine à états

`initiated → pending / processing → succeeded | failed | expired`
(plus `manual_review` en cas d'anomalie : montant incohérent, statut inconnu,
timeout incertain sur un retrait, conflit avec le backend).

- Un dépôt `failed`/`expired` n'est jamais crédité ; un succès opérateur
  tardif est toutefois récupéré et signalé (`late_success_recovered`), sauf
  conflit avec le backend qui part en revue manuelle.
- Un retrait échoué/expiré est annulé côté backend, ce qui **rend les fonds
  retenus** au joueur ; un succès tardif après remboursement part en revue
  manuelle (jamais de double remboursement).
- Un retrait dont l'issue est incertaine (timeout/5xx) n'est jamais remboursé
  automatiquement : `manual_review`.

## Sécurité

- `GET /health` est public (sonde Render). Toutes les autres routes internes
  exigent `Authorization: Bearer $PAYMENTS_SERVICE_TOKEN`.
- Les webhooks sont authentifiés par HMAC-SHA256 du corps brut
  (`X-Orange-Signature` côté Orange, `X-Sandbox-Signature` en sandbox),
  comparés en temps constant, et dédupliqués par `event_key`.
- Aucun code secret Mobile Money n'est demandé, stocké ou piloté : pas d'USSD,
  pas de SIM box, pas de lecture de SMS. Le joueur valide exclusivement dans
  l'interface officielle Orange Money.
- Les secrets ne sont jamais renvoyés par l'API ni journalisés ; `/status`
  n'expose que le mode, le fournisseur et les noms de variables manquantes.

## Routes

| Méthode | Route | Auth | Rôle |
| --- | --- | --- | --- |
| GET | `/health` | public | sonde de vie |
| GET | `/status` | service | état, mode, compteurs, dernier rapprochement |
| POST | `/deposits` | service | créer une intention de dépôt |
| POST | `/withdrawals` | service | créer une intention de retrait |
| GET | `/intents` | service | lister/filtrer les intentions |
| GET | `/intents/{id}` | service | détail + événements |
| POST | `/intents/{id}/reconcile` | service | rapprochement manuel |
| POST | `/intents/{id}/callback` | service | renvoyer le rappel au backend |
| POST | `/intents/{id}/simulate` | service | simuler succès/échec (sandbox uniquement) |
| POST | `/reconcile` | service | lancer un rapprochement complet |
| GET | `/reconciliation` | service | historique des rapprochements |
| POST | `/webhooks/{sandbox\|orange_money}` | signature HMAC | notification opérateur |
| GET | `/sandbox/checkout/{reference}` | jeton signé | page de paiement simulée |
| GET | `/payment/return`, `/payment/cancel` | public | pages de retour navigateur |

## Configuration

Voir `.env.example` pour la liste complète commentée. Points clés :

- `PAYMENTS_PROVIDER=sandbox` par défaut. En `orange_money`, le service
  refuse les opérations si `ORANGE_CLIENT_ID`, `ORANGE_CLIENT_SECRET`,
  `ORANGE_MERCHANT_KEY` ou `ORANGE_WEBHOOK_SECRET` manquent (HTTP 503,
  `provider_not_configured` avec la liste des variables manquantes).
- `ORANGE_COLLECTION_URL`, `ORANGE_STATUS_URL`, `ORANGE_STATUS_METHOD`,
  `ORANGE_PAYOUT_URL`, `ORANGE_BALANCE_URL`, `ORANGE_RETURN_URL`,
  `ORANGE_CANCEL_URL`, `ORANGE_NOTIF_URL` permettent d'adapter le connecteur
  au contrat Orange Guinée exact sans changer le code. Les valeurs par défaut
  suivent l'API Web Payment v1 (`/orange-money-webpay/gn/v1/...`).
- `ORANGE_PAYOUT_URL` vide = décaissement automatique indisponible : les
  retraits restent en validation manuelle (fallback côté backend).
- `PAYMENTS_BACKEND_TOKEN` permet d'utiliser un jeton distinct de
  `PAYMENTS_SERVICE_TOKEN` pour appeler le backend Node (par défaut, même
  jeton des deux côtés).

## Développement et tests

```powershell
cd payments
..\ai\.venv\Scripts\python.exe -m unittest discover -s tests -t . -v
```

Démarrage local (sandbox) :

```powershell
.\run-payments.bat
# http://127.0.0.1:8020/health
# http://127.0.0.1:8020/docs
```

## Déploiement Render

Le service est déclaré dans `render.yaml` (`winnerlife-payments`, `rootDir:
payments`, disque persistant `/var/data`, `PAYMENTS_DB_PATH=/var/data/payments.sqlite3`).

1. Déployer le blueprint ; renseigner `PAYMENTS_SERVICE_TOKEN` (identique à
   celui du backend Node), `BACKEND_URL=https://winnerlife-guin-e-2.onrender.com`,
   `PAYMENTS_PUBLIC_URL=https://winnerlife-payments.onrender.com`.
2. Laisser `PAYMENTS_PROVIDER=sandbox` pour valider le parcours de bout en bout.
3. Pour passer en réel : renseigner les identifiants Orange
   (`ORANGE_CLIENT_ID`, `ORANGE_CLIENT_SECRET`, `ORANGE_MERCHANT_KEY`,
   `ORANGE_WEBHOOK_SECRET`, `ORANGE_NOTIF_URL` et, si le contrat le prévoit,
   `ORANGE_PAYOUT_URL`), puis `PAYMENTS_PROVIDER=orange_money`.
4. Vérifier `GET https://winnerlife-payments.onrender.com/health` puis, depuis
   Gestion WinnerLife → Paiements → Agrégateur, l'état « prêt ».

> `plan: starter` est recommandé : en `free`, le service s'endort après
> 15 minutes sans trafic (le rapprochement périodique s'arrête et le premier
> appel après réveil peut dépasser le délai du proxy).
