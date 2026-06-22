require("dotenv").config();

const { REST, Routes } = require("discord.js");
const { ActivityType, Client, GatewayIntentBits } = require("discord.js");

const { commands } = require("./commands");
const { MusicManager } = require("./music/MusicManager");

const requiredEnv = ["DISCORD_TOKEN", "DISCORD_CLIENT_ID"];
const missingEnv = requiredEnv.filter((key) => !process.env[key]);

if (missingEnv.length > 0) {
  throw new Error(`Variables d'environnement manquantes: ${missingEnv.join(", ")}`);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const musicManager = new MusicManager(client);
const guildId = process.env.DISCORD_GUILD_ID?.trim();
const isValidGuildId = Boolean(guildId && /^\d{17,20}$/.test(guildId));
const prefixes = (process.env.BOT_PREFIXES || "?,!")
  .split(",")
  .map((prefix) => prefix.trim())
  .filter(Boolean);

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
  const body = commands.map((command) => command.toJSON());

  if (isValidGuildId) {
    await rest.put(
      Routes.applicationGuildCommands(process.env.DISCORD_CLIENT_ID, guildId),
      { body },
    );
    console.log("Commandes slash enregistrees pour le serveur de test.");
    return;
  }

  if (guildId) {
    console.warn("DISCORD_GUILD_ID invalide, enregistrement global des commandes.");
  }

  await rest.put(Routes.applicationCommands(process.env.DISCORD_CLIENT_ID), { body });
  console.log("Commandes slash globales enregistrees.");
}

function getPrefixHelp() {
  const primaryPrefix = prefixes[0] || "!";

  return [
    "Commandes disponibles :",
    `\`${primaryPrefix}play <url ou recherche>\``,
    `\`${primaryPrefix}skip\``,
    `\`${primaryPrefix}stop\``,
    `\`${primaryPrefix}pause\``,
    `\`${primaryPrefix}resume\``,
    `\`${primaryPrefix}queue\``,
    `\`${primaryPrefix}nowplaying\``,
    `\`${primaryPrefix}volume <1-200>\``,
    `\`${primaryPrefix}shuffle\``,
    `\`${primaryPrefix}clear\``,
    `\`${primaryPrefix}remove <position>\``,
    `\`${primaryPrefix}loop\``,
  ].join("\n");
}

function formatCommandError(error) {
  if (error?.message) {
    return error.message;
  }

  return "Une erreur est survenue.";
}

function logCommandError(scope, error) {
  if (error?.code === "ABORT_ERR" || error?.name === "AbortError") {
    console.warn(`${scope}: echec de connexion vocale Discord (${error.code || error.name}).`);
    return;
  }

  console.error(scope, error);
}

client.once("ready", async () => {
  console.log(`Connecte en tant que ${client.user.tag}`);
  console.log(`Prefixes actifs: ${prefixes.join(" ")}`);

  client.user.setActivity("de la musique sur YouTube", {
    type: ActivityType.Listening,
  });

  await registerCommands();
});

client.on("messageCreate", async (message) => {
  if (message.author.bot || !message.guild) {
    return;
  }

  const matchedPrefix = prefixes.find((prefix) => message.content.startsWith(prefix));
  if (!matchedPrefix) {
    return;
  }

  const rawContent = message.content.slice(matchedPrefix.length).trim();
  if (!rawContent) {
    await message.reply(getPrefixHelp());
    return;
  }

  const [rawCommand, ...args] = rawContent.split(/\s+/);
  const command = rawCommand.toLowerCase();
  const argumentText = args.join(" ").trim();
  const musicContext = {
    member: message.member,
    client: message.client,
    guild: message.guild,
    channelId: message.channelId,
    user: message.author,
  };

  try {
    switch (command) {
      case "play": {
        if (!argumentText) {
          await message.reply(`Utilisation : \`${matchedPrefix}play <url ou recherche>\``);
          return;
        }

        const result = await musicManager.enqueue(musicContext, argumentText);

        if (result.playlistTitle) {
          await message.reply(
            `Playlist ajoutee : **${result.playlistTitle}** (${result.addedCount} morceau(x)).`,
          );
          return;
        }

        await message.reply(
          `Ajoute a la file : **${result.firstTrack.title}** \`${result.firstTrack.duration}\``,
        );
        return;
      }

      case "skip":
        await message.reply(
          musicManager.skip(message.guildId) ? "Musique suivante." : "Aucune musique en cours.",
        );
        return;

      case "stop":
        await message.reply(
          musicManager.stop(message.guildId) ? "Lecture arretee et file videe." : "Rien a arreter.",
        );
        return;

      case "pause":
        await message.reply(
          musicManager.pause(message.guildId)
            ? "Lecture en pause."
            : "Impossible de mettre en pause.",
        );
        return;

      case "resume":
        await message.reply(
          musicManager.resume(message.guildId)
            ? "Lecture reprise."
            : "Impossible de reprendre la lecture.",
        );
        return;

      case "queue":
        await message.reply(musicManager.getQueueDisplay(message.guildId));
        return;

      case "nowplaying":
      case "np":
        await message.reply(musicManager.getNowPlaying(message.guildId));
        return;

      case "volume": {
        const level = Number.parseInt(argumentText, 10);

        if (!Number.isInteger(level) || level < 1 || level > 200) {
          await message.reply(`Utilisation : \`${matchedPrefix}volume <1-200>\``);
          return;
        }

        const volume = musicManager.setVolume(message.guildId, level);
        await message.reply(
          volume ? `Volume regle sur **${volume}%**.` : "Aucune file active sur ce serveur.",
        );
        return;
      }

      case "shuffle":
        await message.reply(
          musicManager.shuffle(message.guildId)
            ? "File d'attente melangee."
            : "Pas assez de morceaux dans la file pour melanger.",
        );
        return;

      case "clear":
        await message.reply(
          musicManager.clear(message.guildId)
            ? "File d'attente videe."
            : "La file d'attente est deja vide.",
        );
        return;

      case "remove": {
        const position = Number.parseInt(argumentText, 10);

        if (!Number.isInteger(position) || position < 1) {
          await message.reply(`Utilisation : \`${matchedPrefix}remove <position>\``);
          return;
        }

        const removedTrack = musicManager.removeTrack(message.guildId, position);
        await message.reply(
          removedTrack
            ? `Supprime de la file : **${removedTrack.title}**`
            : "Position invalide dans la file d'attente.",
        );
        return;
      }

      case "loop": {
        const loopState = musicManager.toggleLoop(message.guildId);
        await message.reply(
          loopState === null
            ? "Aucune musique en cours."
            : `Boucle du morceau en cours ${loopState ? "activee" : "desactivee"}.`,
        );
        return;
      }

      case "help":
      case "commands":
        await message.reply(getPrefixHelp());
        return;

      default:
        await message.reply(
          `Commande inconnue. Essaie \`${matchedPrefix}help\` pour voir la liste.`,
        );
    }
  } catch (error) {
    logCommandError("Erreur de commande message", error);
    await message.reply(formatCommandError(error));
  }
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) {
    return;
  }

  try {
    switch (interaction.commandName) {
      case "play": {
        await interaction.deferReply();

        const query = interaction.options.getString("recherche", true);
        const result = await musicManager.enqueue(interaction, query);

        if (result.playlistTitle) {
          await interaction.editReply(
            `Playlist ajoutee : **${result.playlistTitle}** (${result.addedCount} morceau(x)).`,
          );
          return;
        }

        await interaction.editReply(
          `Ajoute a la file : **${result.firstTrack.title}** \`${result.firstTrack.duration}\``,
        );
        return;
      }

      case "skip": {
        const skipped = musicManager.skip(interaction.guildId);
        await interaction.reply(skipped ? "Musique suivante." : "Aucune musique en cours.");
        return;
      }

      case "stop": {
        const stopped = musicManager.stop(interaction.guildId);
        await interaction.reply(stopped ? "Lecture arretee et file videe." : "Rien a arreter.");
        return;
      }

      case "pause": {
        const paused = musicManager.pause(interaction.guildId);
        await interaction.reply(paused ? "Lecture en pause." : "Impossible de mettre en pause.");
        return;
      }

      case "resume": {
        const resumed = musicManager.resume(interaction.guildId);
        await interaction.reply(resumed ? "Lecture reprise." : "Impossible de reprendre la lecture.");
        return;
      }

      case "queue": {
        await interaction.reply(musicManager.getQueueDisplay(interaction.guildId));
        return;
      }

      case "nowplaying": {
        await interaction.reply(musicManager.getNowPlaying(interaction.guildId));
        return;
      }

      case "volume": {
        const level = interaction.options.getInteger("niveau", true);
        const volume = musicManager.setVolume(interaction.guildId, level);
        await interaction.reply(
          volume ? `Volume regle sur **${volume}%**.` : "Aucune file active sur ce serveur.",
        );
        return;
      }

      case "shuffle": {
        const shuffled = musicManager.shuffle(interaction.guildId);
        await interaction.reply(
          shuffled ? "File d'attente melangee." : "Pas assez de morceaux dans la file pour melanger.",
        );
        return;
      }

      case "clear": {
        const cleared = musicManager.clear(interaction.guildId);
        await interaction.reply(
          cleared ? "File d'attente videe." : "La file d'attente est deja vide.",
        );
        return;
      }

      case "remove": {
        const position = interaction.options.getInteger("position", true);
        const removedTrack = musicManager.removeTrack(interaction.guildId, position);
        await interaction.reply(
          removedTrack
            ? `Supprime de la file : **${removedTrack.title}**`
            : "Position invalide dans la file d'attente.",
        );
        return;
      }

      case "loop": {
        const loopState = musicManager.toggleLoop(interaction.guildId);
        await interaction.reply(
          loopState === null
            ? "Aucune musique en cours."
            : `Boucle du morceau en cours ${loopState ? "activee" : "desactivee"}.`,
        );
        return;
      }

      default:
        await interaction.reply("Commande inconnue.");
    }
  } catch (error) {
    logCommandError("Erreur de commande", error);

    const content = formatCommandError(error);
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(content);
      return;
    }

    await interaction.reply({ content, ephemeral: true });
  }
});

client.on("voiceStateUpdate", (oldState) => {
  const queue = musicManager.getQueue(oldState.guild.id);

  if (!queue || oldState.channelId !== queue.voiceChannelId) {
    return;
  }

  const channel = oldState.guild.channels.cache.get(queue.voiceChannelId);
  if (!channel) {
    musicManager.stop(oldState.guild.id);
    return;
  }

  const nonBotMembers = channel.members.filter((member) => !member.user.bot);
  if (nonBotMembers.size === 0) {
    musicManager.stop(oldState.guild.id);
  }
});

client.login(process.env.DISCORD_TOKEN);
