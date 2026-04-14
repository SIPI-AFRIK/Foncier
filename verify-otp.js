/**
 * ══════════════════════════════════════════════════════════
 * /api/verify-otp — Vérification OTP via Cloudflare KV
 * Remplace : Supabase Edge Function "verify-otp"
 * ══════════════════════════════════════════════════════════
 * Body : { phone: "+22961000000", code: "123456" }
 * Retour : { valid: true|false, reason?: string }
 * ──────────────────────────────────────────────────────────
 */

const CORS = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type':                 'application/json',
};

function normalizePhone(phone) {
    let p = (phone || '').replace(/[\s\-()]/g, '');
    if (/^[0-9]{8}$/.test(p)) p = '+229' + p;
    if (/^229[0-9]{8}$/.test(p)) p = '+' + p;
    return p;
}

export async function onRequestOptions() {
    return new Response(null, { headers: CORS });
}

export async function onRequestPost(context) {
    const { request, env } = context;

    let body;
    try { body = await request.json(); } catch {
        return new Response(JSON.stringify({ valid: false, reason: 'JSON invalide' }), { status: 400, headers: CORS });
    }

    const { code } = body;
    const phone = normalizePhone(body?.phone || '');

    if (!phone || !code) {
        return new Response(
            JSON.stringify({ valid: false, reason: 'phone et code requis' }),
            { status: 400, headers: CORS }
        );
    }

    // ── Mode dégradé (KV non configuré) ──────────────────
    if (!env.OTP_STORE) {
        // Fallback : accepter tout code de 6 chiffres
        const degradedValid = /^\d{6}$/.test(code);
        return new Response(
            JSON.stringify({ valid: degradedValid, degraded: true }),
            { headers: CORS }
        );
    }

    // ── Vérification KV ───────────────────────────────────
    const kvKey    = `otp:${phone}`;
    const stored   = await env.OTP_STORE.get(kvKey);

    if (!stored) {
        return new Response(
            JSON.stringify({ valid: false, reason: 'Code expiré ou inexistant. Renvoyez un code.' }),
            { headers: CORS }
        );
    }

    const isValid = stored === code.trim();

    if (isValid) {
        // Consommer le code (one-time use)
        await env.OTP_STORE.delete(kvKey);
    } else {
        // Compter les tentatives échouées
        const failKey  = `otpfail:${phone}`;
        const failsStr = await env.OTP_STORE.get(failKey) || '0';
        const fails    = parseInt(failsStr) + 1;

        if (fails >= 5) {
            // Bloquer et invalider le code après 5 échecs
            await env.OTP_STORE.delete(kvKey);
            await env.OTP_STORE.delete(failKey);
            return new Response(
                JSON.stringify({ valid: false, reason: 'Trop de tentatives. Demandez un nouveau code.' }),
                { headers: CORS }
            );
        }

        await env.OTP_STORE.put(failKey, fails.toString(), { expirationTtl: 300 });
    }

    return new Response(
        JSON.stringify({ valid: isValid, reason: isValid ? undefined : 'Code incorrect.' }),
        { headers: CORS }
    );
}
