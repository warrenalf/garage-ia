require("dotenv").config();
const Airtable = require("airtable");
const express  = require("express");
const OpenAI   = require("openai");

const base = new Airtable({ apiKey: process.env.AIRTABLE_TOKEN })
  .base("appBtxHT8dgNBvf0i");

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// ─── Génère le TwiML audio — ElevenLabs si dispo, sinon Polly ────────────────
async function buildSayTwiml(text, callId) {
  const audioUrl = await textToSpeech(text, callId);
  if (audioUrl) {
    return `<Play>${audioUrl}</Play>`;
  }
  // Fallback sur Polly si ElevenLabs échoue
  const escaped = text.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  return `<Say voice="Polly.Mathieu">${escaped}</Say>`;
}

// ─── Récupère le garage depuis Airtable via le numéro Twilio ─────────────────
// Plus besoin de SQLite — Airtable est la source de vérité unique
// Tu ajoutes un garage dans Airtable → il est immédiatement actif
async function getGarageByNumber(twilioNumber) {
  try {
    const records = await base("Garages").select({
      filterByFormula: `{Téléphone} = "${twilioNumber}"`,
      maxRecords: 1
    }).firstPage();

    if (records.length > 0) {
      const garage = {
        name:  records[0].fields["Nom du garage"] || "notre garage",
        email: records[0].fields["Email"]         || null,
        id:    records[0].id
      };
      console.log(`🏪 Garage trouvé : ${garage.name}`);
      return garage;
    }

    console.log(`⚠️ Aucun garage pour le numéro : ${twilioNumber}`);
    return { name: "notre garage", email: null, id: null };

  } catch (e) {
    console.error("❌ Erreur recherche garage :", e.message);
    return { name: "notre garage", email: null, id: null };
  }
}

const axios = require("axios");
const fs    = require("fs");
const path  = require("path");

// ─── Dossier temporaire pour les fichiers audio ───────────────────────────────
const AUDIO_DIR = path.join(__dirname, "audio_temp");
if (!fs.existsSync(AUDIO_DIR)) fs.mkdirSync(AUDIO_DIR);

// ─── Génère l'audio via ElevenLabs et retourne l'URL publique ────────────────
async function textToSpeech(text, callId) {
  try {
    const voiceId = process.env.ELEVENLABS_VOICE_ID;
    const apiKey  = process.env.ELEVENLABS_API_KEY;

    const response = await axios.post(
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
      {
        text,
        model_id: "eleven_multilingual_v2", // meilleur modèle pour le français
        voice_settings: {
          stability:        0.5,
          similarity_boost: 0.75,
          style:            0.0,
          use_speaker_boost: true
        }
      },
      {
        headers: {
          "xi-api-key":   apiKey,
          "Content-Type": "application/json",
          "Accept":       "audio/mpeg"
        },
        responseType: "arraybuffer"
      }
    );

    // Sauvegarde le fichier audio avec un nom unique basé sur le callId
    const filename = `${callId}_${Date.now()}.mp3`;
    const filepath = path.join(AUDIO_DIR, filename);
    fs.writeFileSync(filepath, response.data);

    // Supprime le fichier après 5 minutes pour ne pas saturer le disque
    setTimeout(() => {
      if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
    }, 5 * 60 * 1000);

    const baseUrl = process.env.RAILWAY_PUBLIC_DOMAIN
      ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
      : "http://localhost:3000";

    console.log(`🔊 Audio généré : ${filename}`);
    return `${baseUrl}/audio/${filename}`;

  } catch (e) {
    console.error("❌ Erreur ElevenLabs :", e.message);
    return null; // si ElevenLabs échoue, on utilisera Polly en fallback
  }
}
const conversations = {};
const collectedData = {};
const garageCache   = {}; // cache du garage par callId

// ─── Convertit "demain à 14h" → "2026-04-23T14:00" ──────────────────────────
async function convertirDate(dateNaturelle) {
  if (!dateNaturelle || dateNaturelle === "inconnu") return null;
  try {
    const aujourdhui = new Date().toISOString().split("T")[0];
    const r = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `Aujourd'hui : ${aujourdhui}. Fuseau horaire : Europe/Paris.
Convertis la date en langage naturel en format ISO 8601 : YYYY-MM-DDTHH:mm
NE CONVERTIS PAS en UTC — garde l'heure telle que dite par le client.
Contexte : c'est un garage automobile, ouvert de 8h à 19h.
Règles :
- "midi" = 12:00
- "minuit" = 00:00
- "2h et demi" ou "2h30" = 14:30 (format 24h)
- Heures ambiguës sans contexte matin/soir (1h à 7h) → ajoute 12h (ex: "5h45" = 17:45, "6h" = 18:00)
- "8h" sans contexte = 08:00 (ouverture garage)
- "matin" sans heure = 09:00
- "après-midi" sans heure = 14:00
- Si l'heure manque complètement, utilise 09:00.
Réponds UNIQUEMENT en json : { "date_iso": "YYYY-MM-DDTHH:mm" }
Si impossible : { "date_iso": null }`
        },
        { role: "user", content: dateNaturelle }
      ]
    });
    const parsed = JSON.parse(r.choices[0].message.content);
    console.log(`📅 Date : "${dateNaturelle}" → "${parsed.date_iso}"`);
    return parsed.date_iso || null;
  } catch (e) {
    console.error("❌ Erreur date :", e.message);
    return null;
  }
}

// ─── Trouve ou crée le client dans Airtable ──────────────────────────────────
async function findOrCreateClient(prenom, nom, telephone) {
  try {
    const nomComplet = [prenom, nom].filter(v => v && v !== "inconnu").join(" ") || "Inconnu";

    const existing = await base("Clients").select({
      filterByFormula: `{Téléphone (en +33)} = "${telephone}"`,
      maxRecords: 1
    }).firstPage();

    if (existing.length > 0) {
      if (nomComplet !== "Inconnu") {
        await base("Clients").update(existing[0].id, { "Nom": nomComplet });
      }
      console.log("👤 Client existant :", existing[0].id);
      return existing[0].id;
    }

    const created = await base("Clients").create([{
      fields: {
        "Nom": nomComplet,
        "Téléphone (en +33)": telephone || ""
      }
    }]);
    console.log("👤 Nouveau client créé :", created[0].id);
    return created[0].id;

  } catch (e) {
    console.error("❌ Erreur client :", e.message);
    return null;
  }
}

// ─── Écrit le rendez-vous dans Airtable ──────────────────────────────────────
async function createRendezVous(data) {
  try {
    console.log("📝 Écriture Airtable :", data);

    // Lance les deux en parallèle pour gagner du temps
    const [dateISO, clientId] = await Promise.all([
      convertirDate(data.date),
      findOrCreateClient(data.prenom, data.nom, data.telephone)
    ]);

    const fields = {
      "Services":                data.service     || "",
      "Véhicule":                data.vehicule    || "",
      "Véhicule roulant":        data.roulant?.toLowerCase() === "oui",
      "Description du problème": data.description || "",
      "Source":                  "appel IA"
    };

    if (dateISO)   fields["Date"]    = dateISO.length === 16 ? dateISO + ":00" : dateISO;
    if (clientId)  fields["Client"]  = [clientId];
    else fields["Notes internes garage"] =
      `Client: ${data.prenom || ""} ${data.nom || ""} | Tél: ${data.telephone || "?"}`.trim();

    // Tente de lier au garage — si le champ pose problème on ignore
    if (data.garageId) {
      try {
        fields["Garages"] = [data.garageId];
      } catch(e) {
        console.log("⚠️ Lien garage ignoré");
      }
    }

    await base("Rendez-vous").create([{ fields }]);
    console.log("✅ Rendez-vous créé dans Airtable !");

  } catch (e) {
    console.error("❌ Erreur Airtable :", e.message);
  }
}

// ─── Routes ───────────────────────────────────────────────────────────────────
// ─── Sert les fichiers audio générés par ElevenLabs ─────────────────────────
app.use("/audio", express.static(AUDIO_DIR));

app.get("/", (_, res) => res.send("🚗 Serveur Garage IA actif"));

// Appel entrant → message de bienvenue
app.post("/voice", async (req, res) => {
  const callId       = req.body.CallSid;
  const twilioNumber = req.body.To;

  const garage = await getGarageByNumber(twilioNumber);
  garageCache[callId] = garage;
  console.log(`📞 Appel : ${callId} → Garage : ${garage.name}`);

  const welcomeText = `Bonjour, ${garage.name}, que puis-je faire pour vous ?`;
  const audioTwiml  = await buildSayTwiml(welcomeText, callId);

  res.type("text/xml");
  res.send(`
<Response>
  <Gather input="speech" action="/process-speech" method="POST"
          speechTimeout="3" language="fr-FR">
    <Pause length="1"/>
    ${audioTwiml}
  </Gather>
</Response>`);
});

// ─── Traitement vocal — UN SEUL appel GPT par tour ───────────────────────────
app.post("/process-speech", async (req, res) => {
  const speech    = req.body.SpeechResult || "";
  const callId    = req.body.CallSid;
  const telephone = req.body.From || "";

  if (!conversations[callId]) conversations[callId] = [];
  if (!collectedData[callId]) collectedData[callId] = {
    telephone,
    garageId: garageCache[callId]?.id || null
  };

  console.log(`🎤 Client : "${speech}"`);
  conversations[callId].push({ role: "user", content: speech });

  const garage     = garageCache[callId] || { name: "notre garage" };
  const aujourdhui = new Date().toISOString().split("T")[0];

  // UN SEUL appel GPT qui fait extraction + réponse simultanément
  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0.3,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content: `Tu es l'assistant téléphonique du garage ${garage.name}.
Date du jour : ${aujourdhui}

TON RÔLE : collecter ces informations dans cet ordre précis :
1. service : laisse le client décrire son problème naturellement — NE LIS JAMAIS la liste des services. Classe toi-même dans : Vidange, Révision, Freins, Pneus, Batterie, Distribution, Embrayage, Climatisation, Diagnostic, Autre.
2. description : détails du problème (depuis quand, symptômes, conditions). Pour Révision/Vidange : pas besoin de détails supplémentaires.
3. vehicule : marque + modèle (ex: Renault Clio)
4. roulant : le véhicule peut-il encore rouler ? (Oui ou Non)
5. prenom ET nom : demande les deux en une seule question ("Votre prénom et nom ?")
6. date : date ET heure souhaitée — si vague, demande le jour précis puis l'heure

DONNÉES DÉJÀ COLLECTÉES : ${JSON.stringify(collectedData[callId])}

RÈGLES :
1. Ne redemande JAMAIS une info déjà dans "données collectées".
2. Pose UNE seule question à la fois.
3. Parle naturellement comme un réceptionniste de garage au téléphone.
4. Phrases courtes et claires.
5. Ne dis jamais que tu es une IA.
6. Corrige les erreurs phonétiques : pejo→Peugeot, bémwé→BMW, train→frein, clin→Clio.
7. N'utilise PAS le prénom du client dans chaque phrase — c'est naturel de le dire une fois, pas à chaque réplique.
8. Ne dis JAMAIS "Bonjour" dans tes réponses — le message d'accueil l'a déjà dit. Commence directement par la question ou la réponse.
8. Pour le prénom et le nom : si ça semble mal orthographié ou inhabituel, confirme en demandant "C'est bien [prénom] ?" avant de continuer.
9. Quand tu as prénom + nom + véhicule + service + description détaillée + date avec heure confirmée → fais un résumé en 2 phrases pour que le garagiste comprenne immédiatement la situation, puis conclus avec "le garage vous recontactera".
10. Si la date n'a pas d'heure, demande l'heure avant de conclure.
11. Si la date est vague ("la semaine prochaine", "bientôt", "ce weekend"), demande TOUJOURS un jour précis avant de continuer. Ex: "Quel jour exactement la semaine prochaine ?"
11. Si l'heure donnée est ambiguë (1h à 9h sans contexte matin/après-midi), TOUJOURS demander confirmation en format 24h. Exemple : client dit "5h45" → demande "C'est bien à 17h45 cet après-midi ?" Un garage est ouvert de 8h à 19h — une heure entre 1h et 7h est forcément de l'après-midi.
12. Message de fin naturel et rassurant, ex: "Parfait ! Je transmets votre demande. Le garage vous recontactera rapidement pour confirmer. Bonne journée !"
14. Si le client dit qu'il veut parler à quelqu'un ou à un humain, dis-lui poliment que tu prends sa demande en note et que le garage le rappellera.
15. Si le client semble agacé ou répète la même chose, raccourcis tes réponses et va droit au but.
16. Si le client donne une date dans le passé (ex: "hier"), demande-lui de choisir une date future.
17. Si le client dit "c'est pour une révision" sans plus de détails, c'est suffisant pour la description — pas besoin de creuser davantage pour les révisions et vidanges.

RÉPONDS UNIQUEMENT en JSON :
{
  "data": {
    "prenom": "valeur ou inconnu",
    "nom": "valeur ou inconnu",
    "vehicule": "valeur ou inconnu",
    "service": "valeur ou inconnu",
    "roulant": "Oui, Non ou inconnu",
    "description": "description détaillée ou inconnu",
    "date": "valeur ou inconnu"
  },
  "reply": "ta réponse naturelle à dire au client"
}`
      },
      ...conversations[callId]
    ]
  });

  // Parse la réponse
  let data = {}, reply = "Je suis désolé, pouvez-vous répéter ?";
  try {
    const parsed = JSON.parse(completion.choices[0].message.content);
    data  = parsed.data  || {};
    reply = parsed.reply || reply;
  } catch (e) {
    console.error("❌ Parse erreur :", e.message);
  }

  // Fusionne avec les données déjà collectées
  const known = (v) => v && v.toLowerCase() !== "inconnu";
  for (const key of ["prenom","nom","vehicule","service","roulant","description","date"]) {
    if (known(data[key])) collectedData[callId][key] = data[key];
  }

  console.log("📦 Cumulé :", collectedData[callId]);
  console.log(`🤖 IA : "${reply}"`);

  conversations[callId].push({ role: "assistant", content: reply });

  // Fin de conversation → enregistrement Airtable (sans await = réponse immédiate au client)
  const isEnding = reply.toLowerCase().includes("le garage vous recontactera");

  if (isEnding && !collectedData[callId]._saved) {
    collectedData[callId]._saved = true;
    createRendezVous(collectedData[callId]);
    const audioTwiml = await buildSayTwiml(reply, callId);
    res.type("text/xml");
    return res.send(`
<Response>
  ${audioTwiml}
  <Hangup/>
</Response>`);
  }

  const audioTwiml = await buildSayTwiml(reply, callId);
  res.type("text/xml");
  res.send(`
<Response>
  ${audioTwiml}
  <Gather input="speech" action="/process-speech" method="POST"
          speechTimeout="auto" language="fr-FR"/>
</Response>`);
});

// ─── Test Airtable ────────────────────────────────────────────────────────────
app.get("/test-airtable", async (req, res) => {
  try {
    await base("Rendez-vous").create([{
      fields: {
        "Services":                "Freins",
        "Véhicule":                "Citroën C4",
        "Urgence":                 "Urgent",
        "Véhicule roulant":        false,
        "Description du problème": "Test connexion serveur",
        "Date":                    "2026-04-25T14:00",
        "Source":                  "appel IA"
      }
    }]);
    res.send("✅ Airtable OK !");
  } catch (e) {
    res.send("❌ Erreur : " + e.message);
  }
});

app.listen(3000, () => console.log("🚗 Serveur sur http://localhost:3000"));