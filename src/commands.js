const { SlashCommandBuilder } = require("discord.js");

const commands = [
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Joue une musique ou une playlist YouTube.")
    .addStringOption((option) =>
      option
        .setName("recherche")
        .setDescription("URL YouTube ou texte de recherche.")
        .setRequired(true),
    ),
  new SlashCommandBuilder().setName("skip").setDescription("Passe a la musique suivante."),
  new SlashCommandBuilder().setName("stop").setDescription("Arrete la musique et vide la file."),
  new SlashCommandBuilder().setName("pause").setDescription("Met la lecture en pause."),
  new SlashCommandBuilder().setName("resume").setDescription("Reprend la lecture."),
  new SlashCommandBuilder().setName("queue").setDescription("Affiche la file d'attente."),
  new SlashCommandBuilder().setName("nowplaying").setDescription("Affiche la musique en cours."),
  new SlashCommandBuilder()
    .setName("volume")
    .setDescription("Regle le volume du bot.")
    .addIntegerOption((option) =>
      option
        .setName("niveau")
        .setDescription("Volume entre 1 et 200.")
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(200),
    ),
  new SlashCommandBuilder().setName("shuffle").setDescription("Melange la file d'attente."),
  new SlashCommandBuilder().setName("clear").setDescription("Vide la file d'attente en gardant le titre en cours."),
  new SlashCommandBuilder()
    .setName("remove")
    .setDescription("Supprime un morceau de la file d'attente.")
    .addIntegerOption((option) =>
      option
        .setName("position")
        .setDescription("Position du morceau dans la file.")
        .setRequired(true)
        .setMinValue(1),
    ),
  new SlashCommandBuilder().setName("loop").setDescription("Active ou desactive la boucle du morceau en cours."),
];

module.exports = {
  commands,
};
