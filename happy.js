/**
 * ══════════════════════════════════════════════════════════
 * /api/happy — Proxy IA HAPPY vers Anthropic Claude
 * Remplace : Supabase Edge Function "happy"
 * ══════════════════════════════════════════════════════════
 * Compartiments supportés :
 *   chat              → Chat juridique foncier
 *   qr_analysis       → Analyse QR code immobilier (retourne JSON)
 *   matching          → Commentaire matching HAPPY
 *   property_analysis → Analyse bien spécifique
 *   argus             → Génération Argus Foncier (HAPPY editorial)
 * ──────────────────────────────────────────────────────────
 */

const CORS = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Content-Type':                 'application/json',
};

const SYSTEM_PROMPTS = {
    chat: `Tu es HAPPY, juriste IA spécialisée en droit foncier béninois.
Loi de référence : Loi n° 2013-01 du 14 août 2013 portant Code Foncier et Domanial du Bénin.
Tu connais : procédures ANDF (Agence Nationale du Domaine et du Foncier), types de titres (TF, ACD, PH, Droit Coutumier), 
taxation DGI (mutation 6%, plus-value variable), marché immobilier Cotonou/Abomey-Calavi/Porto-Novo.
Réponds toujours en français. Sois précise, professionnelle, bienveillante. Max 3 paragraphes.`,

    qr_analysis: `Tu es HAPPY, expert-analyste de documents fonciers béninois.
On te donne des données brutes d'un QR code immobilier.
IMPORTANT : réponds UNIQUEMENT en JSON valide (sans markdown, sans backticks), avec exactement ces champs :
{
  "analysis": "string — analyse détaillée en français",
  "risk_level": "faible" | "moyen" | "élevé",
  "actions": ["action1", "action2", ...],
  "tip": "string — conseil pratique"
}`,

    matching: `Tu es HAPPY, conseiller immobilier IA sur la plateforme Bénin Foncier.
Analyse la demande client et les résultats de matching.
Donne un commentaire professionnel et encourageant en 2-3 phrases pour guider l'acheteur.
Mentionne le nombre de biens trouvés et la qualité des correspondances. En français.`,

    property_analysis: `Tu es HAPPY, expert juridique et immobilier béninois.
Pour le bien décrit, fournis une analyse concise en 2-3 phrases :
- Point de vigilance juridique selon le type de titre
- Observation sur la localisation/zone
- Recommandation pratique
En français, ton professionnel.`,

    argus: `Tu es HAPPY, éditorialiste expert du marché foncier béninois.
Tu rédiges des analyses de marché professionnelles pour l'Argus Foncier Bénin Foncier.
Style : journaliste économique, données précises, analyse factuelle.
Langue : français formel, accessible aux investisseurs.`,
};

/** Construire le prompt système selon le compartiment */
function getSystemPrompt(compartment) {
    return SYSTEM_PROMPTS[compartment] || SYSTEM_PROMPTS.chat;
}

/** Sélectionner le modèle selon le compartiment */
function getModel(compartment) {
    // qr_analysis retourne du JSON structuré → Haiku suffit et c'est plus rapide
    if (['matching', 'property_analysis', 'qr_analysis'].includes(compartment)) {
        return 'claude-haiku-4-5-20251001';
    }
    return 'claude-haiku-4-5-20251001'; // Haiku pour tous = coût minimal
}

/** Sélectionner max_tokens selon le compartiment */
function getMaxTokens(compartment) {
    const map = {
        chat:              1024,
        qr_analysis:        600,
        matching:           300,
        property_analysis:  300,
        argus:             2048,
    };
    return map[compartment] || 800;
}

export async function onRequestOptions() {
    return new Response(null, { headers: CORS });
}

export async function onRequestPost(context) {
    const { request, env } = context;

    // ── Vérification clé API ──────────────────────────────────
    if (!env.ANTHROPIC_API_KEY) {
        return new Response(
            JSON.stringify({ error: 'ANTHROPIC_API_KEY non configurée' }),
            { status: 500, headers: CORS }
        );
    }

    let body;
    try {
        body = await request.json();
    } catch {
        return new Response(
            JSON.stringify({ error: 'Corps JSON invalide' }),
            { status: 400, headers: CORS }
        );
    }

    const { compartment = 'chat', message } = body;

    if (!message || typeof message !== 'string') {
        return new Response(
            JSON.stringify({ error: 'Champ "message" manquant ou invalide' }),
            { status: 400, headers: CORS }
        );
    }

    // ── Appel Anthropic ───────────────────────────────────────
    try {
        const anthropicResp = await fetch('https://api.anthropic.com/v1/messages', {
            method:  'POST',
            headers: {
                'Content-Type':      'application/json',
                'x-api-key':         env.ANTHROPIC_API_KEY,
                'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify({
                model:      getModel(compartment),
                max_tokens: getMaxTokens(compartment),
                system:     getSystemPrompt(compartment),
                messages:   [{ role: 'user', content: message.substring(0, 4000) }],
            }),
        });

        if (!anthropicResp.ok) {
            const errText = await anthropicResp.text();
            console.error('Anthropic API error:', anthropicResp.status, errText);
            return new Response(
                JSON.stringify({ error: 'Erreur API IA', detail: anthropicResp.status }),
                { status: 502, headers: CORS }
            );
        }

        const data  = await anthropicResp.json();
        const reply = data.content?.[0]?.text ?? 'Désolée, une erreur est survenue. Reformulez votre question.';

        return new Response(JSON.stringify({ reply }), { headers: CORS });

    } catch (err) {
        console.error('HAPPY function error:', err);
        return new Response(
            JSON.stringify({ error: 'Erreur interne', detail: err.message }),
            { status: 500, headers: CORS }
        );
    }
}
