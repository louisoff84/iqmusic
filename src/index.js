require("dotenv").config();

const requiredEnv = ["DISCORD_TOKEN", "DISCORD_CLIENT_ID"];
const missingEnv = requiredEnv.filter((key) => !process.env[key]);

if (missingEnv.length > 0) {
  throw new Error(`Variables d'environnement manquantes: ${missingEnv.join(", ")}`);
}

require("./bot");
