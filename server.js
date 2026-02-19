require("dotenv").config();
const express = require("express");
const app = express();

app.use(express.urlencoded({ extended: false }));

app.post("/voice", (req, res) => {
  console.log("Appel entrant :", req.body);

  res.type("text/xml");
  res.send(`
    <Response>
      <Say voice="Polly.Mathieu">
        Bonjour, vous êtes bien chez votre garage.
        Dites-moi quel est le problème de votre véhicule.
      </Say>
    </Response>
  `);
});

app.get("/", (req, res) => {
  res.send("Serveur Garage IA actif 🚗");
});

app.listen(3000, () => {
  console.log("Serveur démarré sur http://localhost:3000");
});