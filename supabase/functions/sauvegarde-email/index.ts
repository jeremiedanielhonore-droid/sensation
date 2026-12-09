// Sensation : envoi d'une sauvegarde complète par e-mail.
// Appelée chaque dimanche par la tâche programmée (clé privée x-cle-sauvegarde),
// ou à la demande depuis l'application par le propriétaire connecté.
// Le fichier joint est au même format que « Sauvegarde complète » : il se restaure
// depuis Plus > Réglages > Restaurer une sauvegarde complète.
import { createClient } from "npm:@supabase/supabase-js@2.119.2";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cle-sauvegarde",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reponse = (code: number, corps: unknown) =>
  new Response(JSON.stringify(corps), { status: code, headers: { ...cors, "Content-Type": "application/json" } });

type Doc = { key: string; data: Record<string, any> };

// Reconstruit l'état de l'application à partir des lignes de la table items
// (même logique que fromDocs dans index.html).
function construire(rows: Doc[]) {
  const S: Record<string, any> = {
    clients: [], orders: [], mouvements: [], depenses: [], avances: [], historique: [], tomb: {},
  };
  for (const { key, data } of rows) {
    const b = data || {};
    if (key === "tombs") { S.tomb = b.v || {}; continue; }
    if (key === "cfg") {
      S.cfgMaj = b.maj || 0;
      for (const k of ["prix", "stockInit", "seuils", "couts", "lieux", "frais", "recettes", "categories"]) if (b[k] !== undefined) S[k] = b[k];
      S.ignorerNonConf = !!b.ignorerNonConf;
      continue;
    }
    const v = b.v;
    if (!v) continue;
    const liste = ({ client: "clients", order: "orders", mvt: "mouvements", dep: "depenses", avance: "avances", histo: "historique" } as Record<string, string>)[b.t];
    if (liste) S[liste].push(v);
  }
  S.historique.sort((a: any, b: any) => (a.t < b.t ? 1 : -1));
  return S;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false },
    });

    // Adresse du propriétaire : lue dans la base (fonction email_proprietaire), jamais écrite dans le code.
    const { data: emailProprio, error: errEmail } = await admin.rpc("email_proprietaire");
    if (errEmail || !emailProprio) return reponse(500, { erreur: "Adresse du propriétaire introuvable." });
    const PROPRIETAIRE = String(emailProprio).toLowerCase();

    // Qui appelle ? La tâche programmée (clé privée) ou le propriétaire connecté.
    let source = "";
    const cle = Deno.env.get("CLE_SAUVEGARDE");
    if (cle && req.headers.get("x-cle-sauvegarde") === cle) source = "hebdomadaire";
    else {
      const jeton = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      if (jeton) {
        const { data } = await admin.auth.getUser(jeton);
        const u = data?.user;
        if (u?.email && u.email_confirmed_at && u.email.toLowerCase() === PROPRIETAIRE) source = "à la demande";
      }
    }
    if (!source) return reponse(401, { erreur: "Accès refusé" });

    const resend = Deno.env.get("RESEND_API_KEY");
    if (!resend) return reponse(500, { erreur: "Le secret RESEND_API_KEY est absent dans Supabase." });

    // Lecture complète, par pages de 1 000.
    const rows: Doc[] = [];
    for (let i = 0; ; i += 1000) {
      const { data, error } = await admin.from("items").select("key,data").order("key").range(i, i + 999);
      if (error) throw error;
      rows.push(...(data as Doc[]));
      if (data.length < 1000) break;
    }
    const { data: membres } = await admin.from("membres").select("nom,email,statut,role,created_at");

    const S = construire(rows);
    S.membres_info = membres || [];
    const fichier = JSON.stringify(S);

    const jour = new Intl.DateTimeFormat("fr-CA", { timeZone: "America/Martinique" }).format(new Date());
    const nb = (l: string) => (S[l] || []).length;
    const html = `
      <p>Bonjour,</p>
      <p>Voici la sauvegarde ${source} de Sensation du <b>${jour}</b>.</p>
      <ul>
        <li>${nb("orders")} commandes</li>
        <li>${nb("clients")} clients</li>
        <li>${nb("mouvements")} mouvements de stock</li>
        <li>${nb("depenses")} dépenses, ${nb("avances")} avances</li>
        <li>${(membres || []).length} comptes d'accès</li>
      </ul>
      <p><b>Pour restaurer :</b> télécharge le fichier joint, puis dans Sensation va dans Plus &gt; Réglages &gt; « Restaurer une sauvegarde complète » et choisis ce fichier.</p>
      <p>Garde cet e-mail : il contient les données de tes clients.</p>`;

    const envoi = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resend}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Sensation <onboarding@resend.dev>",
        to: [PROPRIETAIRE],
        subject: `Sauvegarde Sensation du ${jour}`,
        html,
        attachments: [{ filename: `sensation-sauvegarde-${jour}.json`, content: encodeBase64(new TextEncoder().encode(fichier)) }],
      }),
    });
    const resultat = await envoi.json().catch(() => ({}));
    if (!envoi.ok) return reponse(502, { erreur: "Envoi refusé par Resend", detail: resultat });

    return reponse(200, { ok: true, jour, commandes: nb("orders"), clients: nb("clients"), octets: fichier.length });
  } catch (e) {
    return reponse(500, { erreur: String((e as Error)?.message || e) });
  }
});
