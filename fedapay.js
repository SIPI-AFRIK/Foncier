/**
 * ══════════════════════════════════════════════════════════
 * /api/fedapay — Webhook FedaPay + Mise à jour D1
 * Remplace : Supabase Edge Function "fedapay"
 * ══════════════════════════════════════════════════════════
 * Méthodes :
 *   POST /api/fedapay          → Callback/webhook FedaPay
 *   GET  /api/fedapay?id=XXX   → Vérifier statut transaction
 * ──────────────────────────────────────────────────────────
 * Secrets requis : FEDAPAY_SECRET_KEY
 * ──────────────────────────────────────────────────────────
 */

const CORS = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-FEDAPAY-SIGNATURE',
    'Content-Type':                 'application/json',
};

/**
 * Vérifier la signature HMAC-SHA256 du webhook FedaPay
 * https://docs.fedapay.com/reference/webhooks
 */
async function verifyFedaPaySignature(payload, signature, secret) {
    if (!signature || !secret) return true; // Non-bloquant si secret absent

    const encoder = new TextEncoder();
    const keyData = encoder.encode(secret);
    const data    = encoder.encode(payload);

    const cryptoKey = await crypto.subtle.importKey(
        'raw', keyData, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', cryptoKey, data);
    const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');

    return hex === signature.replace('sha256=', '');
}

export async function onRequestOptions() {
    return new Response(null, { headers: CORS });
}

// ── GET : vérifier le statut d'une transaction ───────────────
export async function onRequestGet(context) {
    const { request, env } = context;
    const url    = new URL(request.url);
    const txId   = url.searchParams.get('id');    // ID FedaPay (côté client)
    const docId  = url.searchParams.get('doc_id');

    if (!env.DB) {
        return new Response(JSON.stringify({ error: 'D1 non configurée' }), { status: 500, headers: CORS });
    }

    try {
        let query, params;

        if (txId) {
            query  = 'SELECT * FROM bf_transactions WHERE fedapay_id = ? LIMIT 1';
            params = [txId];
        } else if (docId) {
            query  = 'SELECT * FROM bf_transactions WHERE document_id = ? ORDER BY created_at DESC LIMIT 1';
            params = [docId];
        } else {
            return new Response(JSON.stringify({ error: 'id ou doc_id requis' }), { status: 400, headers: CORS });
        }

        const { results } = await env.DB.prepare(query).bind(...params).all();
        return new Response(JSON.stringify(results[0] || null), { headers: CORS });

    } catch (err) {
        return new Response(
            JSON.stringify({ error: 'Erreur D1', detail: err.message }),
            { status: 500, headers: CORS }
        );
    }
}

// ── POST : callback FedaPay depuis le frontend ou webhook ────
export async function onRequestPost(context) {
    const { request, env } = context;

    const rawBody = await request.text();
    let   body;
    try { body = JSON.parse(rawBody); } catch {
        return new Response(JSON.stringify({ error: 'JSON invalide' }), { status: 400, headers: CORS });
    }

    // ── Vérification signature webhook (si appelé depuis FedaPay) ──
    const signature = request.headers.get('X-FEDAPAY-SIGNATURE');
    if (signature) {
        const valid = await verifyFedaPaySignature(rawBody, signature, env.FEDAPAY_SECRET_KEY);
        if (!valid) {
            return new Response(JSON.stringify({ error: 'Signature invalide' }), { status: 401, headers: CORS });
        }
    }

    const {
        fedapay_id,
        transaction_id,
        status,
        amount,
        currency       = 'XOF',
        payment_method,
        service_name,
        user_phone,
        document_id,
    } = body;

    const txId = fedapay_id || transaction_id;

    if (!env.DB) {
        // D1 indisponible — logguer et retourner 200 pour ne pas déclencher
        // une nouvelle tentative de webhook FedaPay
        console.error('D1 non configurée, transaction non persistée:', txId);
        return new Response(JSON.stringify({ received: true, persisted: false }), { headers: CORS });
    }

    try {
        // Upsert de la transaction (INSERT OR REPLACE)
        await env.DB.prepare(
            `INSERT INTO bf_transactions
             (fedapay_id, user_phone, document_id, amount, currency, status, payment_method, service_name)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(fedapay_id) DO UPDATE SET
               status         = excluded.status,
               updated_at     = datetime('now')`
        ).bind(
            String(txId || ''),
            user_phone  || null,
            document_id || null,
            amount      || 0,
            currency,
            status      || 'pending',
            payment_method || null,
            service_name   || null,
        ).run();

        // Si transaction approuvée → marquer le document comme certifié
        if (status === 'approved' && document_id) {
            await env.DB.prepare(
                `UPDATE bf_documents SET is_certified = 1 WHERE id = ?`
            ).bind(document_id).run();
        }

        return new Response(
            JSON.stringify({ received: true, persisted: true, fedapay_id: txId }),
            { headers: CORS }
        );

    } catch (err) {
        console.error('POST /api/fedapay D1 error:', err);
        return new Response(
            JSON.stringify({ received: true, persisted: false, error: err.message }),
            { status: 500, headers: CORS }
        );
    }
}
