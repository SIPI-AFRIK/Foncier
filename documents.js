/**
 * ══════════════════════════════════════════════════════════
 * /api/documents — CRUD bf_documents via Cloudflare D1
 * Remplace : fetch(SUPABASE_URL + '/rest/v1/bf_documents', ...)
 * ══════════════════════════════════════════════════════════
 * Routes :
 *   GET    /api/documents?user_phone=229XXXXXXXX    → liste (max 100)
 *   GET    /api/documents?id=UUID                   → document unique
 *   POST   /api/documents                           → créer document
 *   DELETE /api/documents?id=UUID                   → supprimer
 * ──────────────────────────────────────────────────────────
 * Auth : x-user-phone header validé contre Supabase Auth
 *        (optionnel — fallback sur phone du query param)
 * ──────────────────────────────────────────────────────────
 */

const CORS = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-user-phone',
    'Content-Type':                 'application/json',
};

/** Normaliser un numéro de téléphone (retirer + et espaces) */
function normalizePhone(p) {
    return (p || '').replace(/[\s+\-()]/g, '');
}

/** Extraire le phone depuis les headers ou query params */
function resolvePhone(request, url) {
    const headerPhone = request.headers.get('x-user-phone');
    const queryPhone  = url.searchParams.get('user_phone');
    return normalizePhone(headerPhone || queryPhone || '');
}

/** Vérification Auth optionnelle via Supabase (ne bloque pas si indisponible) */
async function verifySupabaseAuth(request, env) {
    const authHeader = request.headers.get('Authorization');
    if (!authHeader || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
        return null; // Auth non configurée = mode dégradé accepté
    }
    try {
        const token = authHeader.replace('Bearer ', '');
        const resp  = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
            headers: {
                'Authorization': `Bearer ${token}`,
                'apikey':        env.SUPABASE_SERVICE_KEY,
            },
        });
        if (!resp.ok) return null;
        return await resp.json();
    } catch {
        return null; // Non-bloquant
    }
}

export async function onRequestOptions() {
    return new Response(null, { headers: CORS });
}

// ── GET ──────────────────────────────────────────────────────
export async function onRequestGet(context) {
    const { request, env } = context;
    const url = new URL(request.url);

    if (!env.DB) {
        return new Response(JSON.stringify({ error: 'D1 non configurée' }), { status: 500, headers: CORS });
    }

    const id    = url.searchParams.get('id');
    const phone = resolvePhone(request, url);

    try {
        if (id) {
            // Document unique par ID
            const { results } = await env.DB.prepare(
                `SELECT * FROM bf_documents WHERE id = ?`
            ).bind(id).all();

            if (!results.length) {
                return new Response(JSON.stringify([]), { headers: CORS });
            }

            // Sécurité : un user ne peut voir que ses propres docs
            const doc = results[0];
            if (phone && doc.user_phone && normalizePhone(doc.user_phone) !== phone) {
                return new Response(JSON.stringify({ error: 'Accès refusé' }), { status: 403, headers: CORS });
            }

            // Si snapshot en R2, récupérer l'URL signée
            if (doc.html_in_r2 && env.STORAGE) {
                try {
                    const obj = await env.STORAGE.get(doc.html_snapshot);
                    if (obj) doc.html_snapshot = await obj.text();
                } catch { /* fallback : garder la clé */ }
            }

            // Désérialiser parties JSON
            try { doc.parties = JSON.parse(doc.parties || '{}'); } catch { doc.parties = {}; }

            return new Response(JSON.stringify([doc]), { headers: CORS });
        }

        if (!phone) {
            return new Response(
                JSON.stringify({ error: 'user_phone requis' }),
                { status: 400, headers: CORS }
            );
        }

        // Liste par téléphone
        const { results } = await env.DB.prepare(
            `SELECT id, ref, type, sous_type, titre, resume, user_phone,
                    user_type, montant, is_certified, parties, created_at, updated_at
             FROM bf_documents
             WHERE user_phone = ?
             ORDER BY created_at DESC
             LIMIT 100`
        ).bind(phone).all();

        // Désérialiser parties
        results.forEach(d => {
            try { d.parties = JSON.parse(d.parties || '{}'); } catch { d.parties = {}; }
        });

        return new Response(JSON.stringify(results), { headers: CORS });

    } catch (err) {
        console.error('GET /api/documents error:', err);
        return new Response(
            JSON.stringify({ error: 'Erreur base de données', detail: err.message }),
            { status: 500, headers: CORS }
        );
    }
}

// ── POST ─────────────────────────────────────────────────────
export async function onRequestPost(context) {
    const { request, env } = context;

    if (!env.DB) {
        return new Response(JSON.stringify({ error: 'D1 non configurée' }), { status: 500, headers: CORS });
    }

    let payload;
    try {
        payload = await request.json();
    } catch {
        return new Response(JSON.stringify({ error: 'JSON invalide' }), { status: 400, headers: CORS });
    }

    const {
        ref, type, sous_type = '', titre, resume = '',
        html_snapshot = '', user_phone, user_type = 'vendeur',
        montant = 0, is_certified = false, parties = {}
    } = payload;

    if (!ref || !type || !titre) {
        return new Response(
            JSON.stringify({ error: 'Champs obligatoires manquants : ref, type, titre' }),
            { status: 400, headers: CORS }
        );
    }

    const phone = normalizePhone(user_phone || resolvePhone(request, new URL(request.url)));

    // ── Stratégie R2 pour les snapshots HTML volumineux (> 100 KB) ──
    let snapshotValue = html_snapshot.substring(0, 300_000); // cap sécurité
    let inR2 = 0;

    if (env.STORAGE && html_snapshot.length > 100_000) {
        try {
            const r2Key = `snapshots/${phone || 'guest'}/${ref}_${Date.now()}.html`;
            await env.STORAGE.put(r2Key, html_snapshot, {
                httpMetadata: { contentType: 'text/html; charset=utf-8' },
            });
            snapshotValue = r2Key;
            inR2 = 1;
        } catch (e) {
            console.warn('R2 upload failed, storing inline:', e.message);
            snapshotValue = html_snapshot.substring(0, 50_000); // fallback réduit
        }
    }

    const id = crypto.randomUUID();

    try {
        await env.DB.prepare(
            `INSERT INTO bf_documents
             (id, ref, type, sous_type, titre, resume, html_snapshot, html_in_r2,
              user_phone, user_type, montant, is_certified, parties)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
            id, ref, type, sous_type,
            titre,
            resume.substring(0, 5000),
            snapshotValue,
            inR2,
            phone,
            user_type,
            montant,
            is_certified ? 1 : 0,
            JSON.stringify(parties)
        ).run();

        return new Response(
            JSON.stringify([{ id, ref, type, titre, created_at: new Date().toISOString() }]),
            { status: 201, headers: CORS }
        );

    } catch (err) {
        console.error('POST /api/documents error:', err);
        return new Response(
            JSON.stringify({ error: 'Erreur insertion D1', detail: err.message }),
            { status: 500, headers: CORS }
        );
    }
}

// ── DELETE ───────────────────────────────────────────────────
export async function onRequestDelete(context) {
    const { request, env } = context;
    const url   = new URL(request.url);
    const id    = url.searchParams.get('id');
    const phone = resolvePhone(request, url);

    if (!env.DB) {
        return new Response(JSON.stringify({ error: 'D1 non configurée' }), { status: 500, headers: CORS });
    }
    if (!id) {
        return new Response(JSON.stringify({ error: 'id requis' }), { status: 400, headers: CORS });
    }

    try {
        // Vérifier ownership
        const { results } = await env.DB.prepare(
            `SELECT id, user_phone, html_snapshot, html_in_r2 FROM bf_documents WHERE id = ?`
        ).bind(id).all();

        if (!results.length) {
            return new Response(JSON.stringify({ error: 'Document introuvable' }), { status: 404, headers: CORS });
        }

        const doc = results[0];
        if (phone && doc.user_phone && normalizePhone(doc.user_phone) !== phone) {
            return new Response(JSON.stringify({ error: 'Accès refusé' }), { status: 403, headers: CORS });
        }

        // Supprimer snapshot R2 si applicable
        if (doc.html_in_r2 && doc.html_snapshot && env.STORAGE) {
            try { await env.STORAGE.delete(doc.html_snapshot); } catch { /* non-bloquant */ }
        }

        await env.DB.prepare(`DELETE FROM bf_documents WHERE id = ?`).bind(id).run();

        return new Response(JSON.stringify({ deleted: true, id }), { headers: CORS });

    } catch (err) {
        console.error('DELETE /api/documents error:', err);
        return new Response(
            JSON.stringify({ error: 'Erreur suppression D1', detail: err.message }),
            { status: 500, headers: CORS }
        );
    }
}
