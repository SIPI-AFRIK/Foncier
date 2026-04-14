# Bénin Foncier v45 — Migration Cloudflare Pages

## Architecture hybride

```
┌─────────────────────────────────────────────────────────────┐
│                    CLOUDFLARE NETWORK                       │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  Cloudflare Pages (CDN Global)                       │  │
│  │  beninfoncier.pages.dev  /  beninfoncier.bj          │  │
│  │                                                      │  │
│  │  benin_foncier_v45_cloudflare.html  ←  SPA statique  │  │
│  └──────────────────────────────────────────────────────┘  │
│                          │ /api/*                           │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  Pages Functions (Serverless Edge Workers)           │  │
│  │                                                      │  │
│  │  /api/happy        → Anthropic Claude (IA HAPPY)     │  │
│  │  /api/documents    → Cloudflare D1 (base données)    │  │
│  │  /api/send-otp     → Africa's Talking SMS + KV       │  │
│  │  /api/verify-otp   → Cloudflare KV (TTL 5min)        │  │
│  │  /api/fedapay      → Webhook FedaPay → D1            │  │
│  └──────────────────────────────────────────────────────┘  │
│          │                    │               │             │
│  ┌───────┴──┐         ┌───────┴──┐   ┌────────┴──┐        │
│  │    D1    │         │    R2    │   │    KV     │        │
│  │ SQLite   │         │ Fichiers │   │ OTP/Sess  │        │
│  │bf_docs   │         │snapshots │   │ TTL natif │        │
│  └──────────┘         └──────────┘   └───────────┘        │
└─────────────────────────────────────────────────────────────┘
                              │ Auth JWT seulement
                    ┌─────────┴──────────┐
                    │   Supabase Auth    │
                    │  (comptes users)   │
                    └────────────────────┘
```

---

## Étape 1 — Prérequis

```bash
# Installer Wrangler CLI
npm install -g wrangler

# Authentification Cloudflare
wrangler login
```

---

## Étape 2 — Créer les ressources Cloudflare

```bash
# ── D1 Database ──────────────────────────────────────────────
wrangler d1 create benin-foncier-db
# → Copier le database_id dans wrangler.toml

# Appliquer le schéma
wrangler d1 execute benin-foncier-db --file=sql/schema.sql

# ── R2 Bucket ─────────────────────────────────────────────────
wrangler r2 bucket create benin-foncier-storage

# ── KV Namespace ──────────────────────────────────────────────
wrangler kv:namespace create OTP_STORE
# → Copier le id dans wrangler.toml
```

---

## Étape 3 — Mettre à jour wrangler.toml

Remplacer les deux placeholders :
```toml
database_id = "REMPLACER_PAR_VOTRE_D1_DATABASE_ID"   ← coller l'ID D1
id          = "REMPLACER_PAR_VOTRE_KV_NAMESPACE_ID"  ← coller l'ID KV
```

---

## Étape 4 — Injecter les secrets

```bash
wrangler secret put ANTHROPIC_API_KEY
# → Entrer : sk-ant-XXXXX

wrangler secret put SUPABASE_SERVICE_KEY
# → Entrer : eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.XXX

wrangler secret put FEDAPAY_SECRET_KEY
# → Entrer : sk_live_XXXXX

wrangler secret put SMS_API_KEY
# → Entrer : votre clé Africa's Talking

wrangler secret put SMS_USERNAME
# → Entrer : votre username Africa's Talking (ou "sandbox" pour les tests)

wrangler secret put SMS_SENDER_ID
# → Entrer : BeninFoncier
```

---

## Étape 5 — Configurer les vraies clés dans le HTML

Dans `benin_foncier_v45_cloudflare.html`, lignes config :

```js
var SUPABASE_URL      = 'https://TON_PROJECT.supabase.co';   // ← Auth only
var SUPABASE_ANON_KEY = 'eyJhbGciO...';                      // ← Auth only
var FEDAPAY_PUBLIC_KEY = 'pk_live_...';                       // ← FedaPay
```

---

## Étape 6 — Test local

```bash
# Copier .dev.vars.example → .dev.vars et remplir les vraies valeurs
cp .dev.vars.example .dev.vars  # (le .dev.vars fourni sert déjà de template)

# Lancer en local
wrangler pages dev . --d1=DB:benin-foncier-db --kv=OTP_STORE:XXX

# Le frontend sera accessible sur http://localhost:8788
# Les fonctions /api/* seront disponibles automatiquement
```

---

## Étape 7 — Déploiement production

### Option A — Via GitHub (recommandé)

1. Pousser ce dossier sur un repo GitHub
2. Dashboard Cloudflare → Pages → Create a project → Connect to Git
3. Framework preset : **None**
4. Build output directory : `.` (racine)
5. Variables d'env : ajouter dans le dashboard (ou via `wrangler secret put`)

### Option B — CLI direct

```bash
wrangler pages deploy . --project-name=benin-foncier
```

---

## Étape 8 — Domaine personnalisé

Dashboard Cloudflare → Pages → benin-foncier → Custom domains → Add  
→ Entrer : `beninfoncier.bj`  
→ Configurer le DNS chez votre registrar (CNAMEvers `benin-foncier.pages.dev`)

---

## Configuration FedaPay Webhook

Dans le dashboard FedaPay → Webhooks → Ajouter :
```
URL    : https://beninfoncier.pages.dev/api/fedapay
Events : transaction.approved, transaction.declined, transaction.canceled
```

---

## Résumé des changements dans le HTML

| Avant (Supabase) | Après (Cloudflare) |
|---|---|
| `SUPABASE_URL + '/functions/v1'` | `CF_API_BASE + '/api'` |
| `Authorization: Bearer ANON_KEY` | Aucun header d'auth côté client |
| `SUPABASE_URL + '/rest/v1/bf_documents'` | `/api/documents` |
| `bf_documents?user_phone=eq.PHONE` | `/api/documents?user_phone=PHONE` |
| `bf_documents?id=eq.UUID` | `/api/documents?id=UUID` |
| `isSupabaseConfigured()` | `isCFConfigured()` (toujours `true`) |
| `supabaseHeaders(phone)` | `cfApiHeaders(phone)` |

---

## Structure des fichiers

```
benin_foncier_cf/
├── benin_foncier_v45_cloudflare.html  ← SPA principale (patchée)
├── wrangler.toml                      ← Config D1 + R2 + KV
├── _routes.json                       ← Routing CF Pages
├── .dev.vars                          ← Secrets locaux (non committer)
├── .gitignore
├── sql/
│   └── schema.sql                     ← Schéma D1 (SQLite)
└── functions/
    └── api/
        ├── happy.js                   ← IA HAPPY → Anthropic
        ├── documents.js               ← CRUD D1 + R2
        ├── send-otp.js                ← OTP SMS Africa's Talking
        ├── verify-otp.js              ← Validation OTP via KV
        └── fedapay.js                 ← Webhook FedaPay → D1
```

---

## Avantages de cette architecture

- **Latence réduite** : D1 et KV tournent en edge Cloudflare (PoP Lagos/Johannesburg ~15ms vs Supabase US-East ~180ms depuis Cotonou)
- **Coût** : D1 offre 5M lectures/jour gratuits, R2 sans frais de sortie
- **Sécurité** : Les secrets ANTHROPIC_API_KEY, FEDAPAY_SECRET_KEY ne quittent jamais le serveur CF
- **Scalabilité** : Pages Functions scale automatiquement à 0 (aucun cold start facturé)
- **Supabase Auth conservé** : Zéro migration de comptes utilisateurs existants
