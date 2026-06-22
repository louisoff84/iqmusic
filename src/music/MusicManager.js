const {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} = require("@discordjs/voice");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const ffmpegPath = require("ffmpeg-static");
const { PermissionFlagsBits } = require("discord.js");
const play = require("play-dl");
const { constants: ytConstants } = require("youtube-dl-exec");

const { formatDuration, truncate } = require("../utils/format");

function reportDebug(hypothesisId, location, msg, data = {}) {
  let debugServerUrl = "http://127.0.0.1:7777/event";
  let debugSessionId = "discord-voice-abort";

  try {
    const envContent = fs.readFileSync(".dbg/discord-voice-abort.env", "utf8");
    debugServerUrl = envContent.match(/DEBUG_SERVER_URL=(.+)/)?.[1] || debugServerUrl;
    debugSessionId = envContent.match(/DEBUG_SESSION_ID=(.+)/)?.[1] || debugSessionId;
  } catch {}

  fetch(debugServerUrl, {
    method: "POST",
    body: JSON.stringify({
      sessionId: debugSessionId,
      runId: "post-fix",
      hypothesisId,
      location,
      msg: `[DEBUG] ${msg}`,
      data,
      ts: Date.now(),
    }),
    headers: {
      "Content-Type": "application/json",
    },
  }).catch(() => {});
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isAbortError(error) {
  return error?.code === "ABORT_ERR" || error?.name === "AbortError";
}

function buildTrackUrl(video, fallbackUrl) {
  if (typeof fallbackUrl === "string" && fallbackUrl.trim()) {
    return fallbackUrl.trim();
  }

  if (typeof video?.url === "string" && video.url.trim()) {
    return video.url.trim();
  }

  if (typeof video?.webpage_url === "string" && video.webpage_url.trim()) {
    return video.webpage_url.trim();
  }

  if (typeof video?.id === "string" && video.id.trim()) {
    return `https://www.youtube.com/watch?v=${video.id.trim()}`;
  }

  return null;
}

function isYoutubeUrl(url) {
  return url.includes("youtube.com") || url.includes("youtu.be");
}

function killProcess(process) {
  if (process && !process.killed) {
    process.kill("SIGKILL");
  }
}

function cleanupCurrentProcess(queue) {
  if (Array.isArray(queue?.currentProcesses)) {
    for (const process of queue.currentProcesses) {
      killProcess(process);
    }
  } else {
    killProcess(queue?.currentProcess);
  }

  if (queue) {
    queue.currentProcess = null;
    queue.currentProcesses = null;
  }
}

function createYoutubeStreamSource(url) {
  const processes = [];

  const ytProcess = spawn(
    ytConstants.YOUTUBE_DL_PATH,
    [url, "-f", "bestaudio/best", "-o", "-", "--no-playlist", "--no-warnings", "--quiet"],
    {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    },
  );
  processes.push(ytProcess);

  const ffmpeg = spawn(
    ffmpegPath,
    [
      "-i",
      "pipe:0",
      "-analyzeduration",
      "0",
      "-loglevel",
      "0",
      "-f",
      "s16le",
      "-ar",
      "48000",
      "-ac",
      "2",
      "pipe:1",
    ],
    {
      stdio: [ytProcess.stdout, "pipe", "ignore"],
      windowsHide: true,
    },
  );
  processes.push(ffmpeg);

  ytProcess.on("close", () => killProcess(ffmpeg));
  ffmpeg.on("close", () => killProcess(ytProcess));

  return {
    stream: ffmpeg.stdout,
    inputType: StreamType.Raw,
    processes,
  };
}

async function createStreamSource(track) {
  try {
    const stream = await play.stream(track.url, {
      discordPlayerCompatibility: true,
    });

    return {
      stream: stream.stream,
      inputType: stream.type || StreamType.Arbitrary,
      processes: [],
    };
  } catch (error) {
    if (isYoutubeUrl(track.url)) {
      console.warn(`play-dl failed, fallback to youtube-dl for ${track.url}:`, error?.message);
      return createYoutubeStreamSource(track.url);
    }

    throw error;
  }
}

class MusicManager {
  constructor(client) {
    this.client = client;
    this.queues = new Map();
  }

  getQueue(guildId) {
    return this.queues.get(guildId);
  }

  createQueue(guild, voiceChannel, textChannelId) {
    const player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
      },
    });

    const queue = {
      guildId: guild.id,
      voiceChannelId: voiceChannel.id,
      textChannelId,
      connection: null,
      subscription: null,
      player,
      tracks: [],
      currentTrack: null,
      currentResource: null,
      currentProcess: null,
      currentProcesses: null,
      processing: false,
      volume: 0.7,
      loopCurrent: false,
    };

    player.on(AudioPlayerStatus.Idle, () => {
      const finishedTrack = queue.currentTrack;
      queue.currentTrack = null;
      queue.currentResource = null;
      cleanupCurrentProcess(queue);
      queue.processing = false;

      if (queue.loopCurrent && finishedTrack) {
        queue.tracks.unshift(finishedTrack);
      }

      void this.playNext(queue.guildId);
    });

    player.on("error", (error) => {
      console.error(`Erreur de lecture (${guild.id})`, error);
      queue.currentTrack = null;
      queue.currentResource = null;
      cleanupCurrentProcess(queue);
      queue.processing = false;
      void this.sendTextMessage(queue.textChannelId, "Impossible de lire cette source, je passe a la suivante.");
      void this.playNext(queue.guildId);
    });

    this.queues.set(guild.id, queue);
    return queue;
  }

  async connect(guild, voiceChannel, textChannelId) {
    let queue = this.getQueue(guild.id);

    // #region debug-point A:connect-entry
    reportDebug("A", "MusicManager.connect:88", "connect called", {
      guildId: guild.id,
      voiceChannelId: voiceChannel.id,
      existingQueue: Boolean(queue),
      existingConnection: Boolean(queue?.connection),
      textChannelId,
    });
    // #endregion

    if (!queue) {
      queue = this.createQueue(guild, voiceChannel, textChannelId);
    }

    if (queue.voiceChannelId !== voiceChannel.id) {
      throw new Error("Je suis deja utilise dans un autre salon vocal sur ce serveur.");
    }
    const maxAttempts = 3;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (queue.connection) {
        try {
          queue.connection.destroy();
        } catch {}
        queue.connection = null;
      }

      queue.connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
      });

      // #region debug-point E:connection-state
      reportDebug("E", "MusicManager.connect:129", "voice connection created", {
        guildId: guild.id,
        voiceChannelId: voiceChannel.id,
        initialState: queue.connection.state.status,
        attempt,
      });
      queue.connection.on("stateChange", (oldState, newState) => {
        reportDebug("E", "MusicManager.connect:135", "voice state change", {
          guildId: guild.id,
          oldStatus: oldState.status,
          newStatus: newState.status,
          attempt,
        });
      });
      // #endregion

      queue.connection.on(VoiceConnectionStatus.Disconnected, async () => {
        // #region debug-point E:disconnected
        reportDebug("E", "MusicManager.connect:145", "voice disconnected", {
          guildId: guild.id,
          state: queue.connection?.state?.status,
          attempt,
        });
        // #endregion
        try {
          await Promise.race([
            entersState(queue.connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(queue.connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch (error) {
          // #region debug-point E:disconnect-recovery-failed
          reportDebug("E", "MusicManager.connect:156", "disconnect recovery failed", {
            guildId: guild.id,
            errorName: error?.name,
            errorCode: error?.code,
            errorMessage: error?.message,
            attempt,
          });
          // #endregion
          this.destroyQueue(guild.id);
        }
      });

      queue.subscription = queue.connection.subscribe(queue.player);

      // #region debug-point A:await-ready
      reportDebug("A", "MusicManager.connect:168", "awaiting ready state", {
        guildId: guild.id,
        currentState: queue.connection.state.status,
        timeoutMs: 20000,
        attempt,
      });
      // #endregion

      try {
        await entersState(queue.connection, VoiceConnectionStatus.Ready, 20_000);
        // #region debug-point A:ready-ok
        reportDebug("A", "MusicManager.connect:178", "ready state reached", {
          guildId: guild.id,
          finalState: queue.connection.state.status,
          attempt,
        });
        // #endregion
        break;
      } catch (error) {
        lastError = error;
        // #region debug-point A:ready-failed
        reportDebug("A", "MusicManager.connect:187", "ready state failed", {
          guildId: guild.id,
          currentState: queue.connection?.state?.status,
          errorName: error?.name,
          errorCode: error?.code,
          errorMessage: error?.message,
          attempt,
        });
        // #endregion

        if (!isAbortError(error) || attempt === maxAttempts) {
          throw error;
        }

        reportDebug("A", "MusicManager.connect:199", "retrying after abort", {
          guildId: guild.id,
          attempt,
          nextAttempt: attempt + 1,
        });
        await wait(1500);
      }
    }

    if (!queue.connection || queue.connection.state.status !== VoiceConnectionStatus.Ready) {
      if (isAbortError(lastError)) {
        throw new Error(
          "Impossible de connecter IQMusic au vocal Discord. Verifie que le salon n'est pas plein, que le bot n'est pas timeout, puis reessaie. Si ca continue, redemarre le bot et teste un autre salon vocal.",
        );
      }

      throw lastError || new Error("La connexion vocale n'a pas pu etre etablie.");
    }

    queue.voiceChannelId = voiceChannel.id;
    queue.textChannelId = textChannelId;

    return queue;
  }

  async enqueue(interaction, query) {
    const voiceChannel = interaction.member.voice.channel;
    const botMember = interaction.guild?.members?.me;

    // #region debug-point D:enqueue-context
    reportDebug("D", "MusicManager.enqueue:178", "enqueue called", {
      guildId: interaction.guild?.id,
      channelId: interaction.channelId,
      voiceChannelId: voiceChannel?.id || null,
      commandSource: typeof interaction.isChatInputCommand === "function" ? "slash" : "message",
      queryPreview: String(query).slice(0, 120),
    });
    // #endregion

    // #region debug-point B:voice-channel-metadata
    reportDebug("B", "MusicManager.enqueue:188", "voice channel metadata", {
      guildId: interaction.guild?.id,
      voiceChannelId: voiceChannel?.id || null,
      voiceMemberCount: voiceChannel?.members?.size ?? null,
      voiceUserLimit: voiceChannel?.userLimit ?? null,
      voiceIsFull:
        typeof voiceChannel?.full === "boolean"
          ? voiceChannel.full
          : Boolean(voiceChannel?.userLimit && voiceChannel?.members?.size >= voiceChannel.userLimit),
      botTimedOut:
        typeof botMember?.isCommunicationDisabled === "function"
          ? botMember.isCommunicationDisabled()
          : Boolean(botMember?.communicationDisabledUntilTimestamp),
      botVoiceChannelId: botMember?.voice?.channelId || null,
    });
    // #endregion

    if (!voiceChannel) {
      throw new Error("Tu dois etre dans un salon vocal pour utiliser IQMusic.");
    }

    const voiceIsFull =
      typeof voiceChannel.full === "boolean"
        ? voiceChannel.full
        : Boolean(voiceChannel.userLimit && voiceChannel.members.size >= voiceChannel.userLimit);
    const botTimedOut =
      typeof botMember?.isCommunicationDisabled === "function"
        ? botMember.isCommunicationDisabled()
        : Boolean(botMember?.communicationDisabledUntilTimestamp);

    if (botTimedOut) {
      throw new Error("Le bot est timeout sur ce serveur Discord. Retire le timeout puis reessaie.");
    }

    if (voiceIsFull && botMember?.voice?.channelId !== voiceChannel.id) {
      throw new Error("Le salon vocal est plein. Libere une place puis reessaie.");
    }

    const permissions = voiceChannel.permissionsFor(interaction.client.user);
    // #region debug-point B:permissions
    reportDebug("B", "MusicManager.enqueue:190", "voice permissions checked", {
      guildId: interaction.guild?.id,
      voiceChannelId: voiceChannel.id,
      canConnect: Boolean(permissions?.has(PermissionFlagsBits.Connect)),
      canSpeak: Boolean(permissions?.has(PermissionFlagsBits.Speak)),
    });
    // #endregion
    if (
      !permissions?.has(PermissionFlagsBits.Connect) ||
      !permissions.has(PermissionFlagsBits.Speak)
    ) {
      throw new Error("Je n'ai pas les permissions pour rejoindre ou parler dans ce salon.");
    }

    const queue = await this.connect(interaction.guild, voiceChannel, interaction.channelId);
    const resolved = await this.resolveQuery(query, interaction.user);

    queue.tracks.push(...resolved.tracks);

    if (!queue.currentTrack && !queue.processing) {
      void this.playNext(queue.guildId);
    }

    return {
      addedCount: resolved.tracks.length,
      firstTrack: resolved.tracks[0],
      playlistTitle: resolved.playlistTitle,
    };
  }

  async resolveQuery(query, requestedBy) {
    const validation = play.yt_validate(query);

    if (validation === "playlist") {
      const playlist = await play.playlist_info(query, { incomplete: true });
      const videos = await playlist.all_videos();
      const tracks = videos.map((video) => this.mapTrack(video, requestedBy)).filter(Boolean);

      if (tracks.length === 0) {
        throw new Error("La playlist YouTube est vide ou indisponible.");
      }

      return {
        playlistTitle: playlist.title,
        tracks,
      };
    }

    if (validation === "video") {
      const video = await play.video_basic_info(query);
      const track = this.mapTrack(video.video_details, requestedBy, query);

      if (!track) {
        throw new Error("Impossible de recuperer une URL YouTube valide pour cette video.");
      }

      return {
        tracks: [track],
      };
    }

    const results = await play.search(query, {
      limit: 1,
      source: {
        youtube: "video",
      },
    });

    if (!results.length) {
      throw new Error("Aucun resultat YouTube trouve pour cette recherche.");
    }

    const track = this.mapTrack(results[0], requestedBy);
    if (!track) {
      throw new Error("Le resultat YouTube trouve n'a pas d'URL valide. Essaie une URL directe.");
    }

    return {
      tracks: [track],
    };
  }

  mapTrack(video, requestedBy, fallbackUrl = null) {
    const url = buildTrackUrl(video, fallbackUrl);

    if (!url) {
      return null;
    }

    return {
      title: video.title || "Titre inconnu",
      url,
      durationInSec: Number(video.durationInSec || 0),
      duration: video.durationRaw || formatDuration(video.durationInSec),
      requestedBy: requestedBy.username,
    };
  }

  async playNext(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue || queue.processing || queue.currentTrack) {
      return;
    }

    const nextTrack = queue.tracks.shift();

    if (!nextTrack) {
      this.destroyQueue(guildId);
      return;
    }

    if (!nextTrack.url) {
      await this.sendTextMessage(
        queue.textChannelId,
        `Impossible de lire **${truncate(nextTrack.title, 90)}**: URL YouTube invalide.`,
      );
      await this.playNext(guildId);
      return;
    }

    queue.processing = true;

    try {
      const source = await createStreamSource(nextTrack);

      const resource = createAudioResource(source.stream, {
        inputType: source.inputType,
        inlineVolume: true,
      });

      if (resource.volume) {
        resource.volume.setVolume(queue.volume);
      }

      queue.currentTrack = nextTrack;
      queue.currentResource = resource;
      queue.currentProcess = source.processes?.[source.processes.length - 1] || null;
      queue.currentProcesses = source.processes?.length ? source.processes : null;
      queue.processing = false;
      queue.player.play(resource);

      await this.sendTextMessage(
        queue.textChannelId,
        `Lecture en cours : **${truncate(nextTrack.title, 90)}** \`${nextTrack.duration}\` - demande par **${nextTrack.requestedBy}**`,
      );
    } catch (error) {
      console.error(`Lecture impossible (${guildId})`, error);
      queue.currentTrack = null;
      cleanupCurrentProcess(queue);
      queue.processing = false;
      await this.sendTextMessage(
        queue.textChannelId,
        `Impossible de lire **${truncate(nextTrack.title, 90)}**, je passe au morceau suivant.`,
      );
      await this.playNext(guildId);
    }
  }

  skip(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue || !queue.currentTrack) {
      return false;
    }

    queue.player.stop(true);
    return true;
  }

  pause(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue || !queue.currentTrack) {
      return false;
    }

    return queue.player.pause();
  }

  resume(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue || !queue.currentTrack) {
      return false;
    }

    return queue.player.unpause();
  }

  stop(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue) {
      return false;
    }

    queue.tracks = [];
    this.destroyQueue(guildId);
    return true;
  }

  getQueueDisplay(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue || (!queue.currentTrack && queue.tracks.length === 0)) {
      return "La file d'attente est vide.";
    }

    const lines = [];

    if (queue.currentTrack) {
      lines.push(
        `En cours : **${truncate(queue.currentTrack.title, 80)}** \`${queue.currentTrack.duration}\``,
      );
    }

    lines.push(`Volume : **${Math.round(queue.volume * 100)}%**`);
    lines.push(`Boucle : **${queue.loopCurrent ? "activee" : "desactivee"}**`);

    if (queue.tracks.length > 0) {
      const upcoming = queue.tracks.slice(0, 10).map((track, index) => {
        return `${index + 1}. ${truncate(track.title, 70)} \`${track.duration}\``;
      });

      lines.push("A suivre :");
      lines.push(...upcoming);

      if (queue.tracks.length > 10) {
        lines.push(`... et ${queue.tracks.length - 10} morceau(x) de plus.`);
      }
    }

    return lines.join("\n");
  }

  async sendTextMessage(channelId, content) {
    if (!channelId) {
      return;
    }

    const channel = await this.client.channels.fetch(channelId).catch(() => null);

    if (channel?.isTextBased()) {
      await channel.send(content).catch(() => null);
    }
  }

  getNowPlaying(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue?.currentTrack) {
      return "Aucune musique en cours.";
    }

    return [
      `En cours : **${truncate(queue.currentTrack.title, 90)}**`,
      `Duree : \`${queue.currentTrack.duration}\``,
      `Demande par : **${queue.currentTrack.requestedBy}**`,
      `Volume : **${Math.round(queue.volume * 100)}%**`,
      `Boucle : **${queue.loopCurrent ? "activee" : "desactivee"}**`,
    ].join("\n");
  }

  setVolume(guildId, percent) {
    const queue = this.getQueue(guildId);

    if (!queue) {
      return null;
    }

    queue.volume = percent / 100;

    if (queue.currentResource?.volume) {
      queue.currentResource.volume.setVolume(queue.volume);
    }

    return Math.round(queue.volume * 100);
  }

  shuffle(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue || queue.tracks.length < 2) {
      return false;
    }

    for (let index = queue.tracks.length - 1; index > 0; index -= 1) {
      const randomIndex = Math.floor(Math.random() * (index + 1));
      [queue.tracks[index], queue.tracks[randomIndex]] = [queue.tracks[randomIndex], queue.tracks[index]];
    }

    return true;
  }

  clear(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue || queue.tracks.length === 0) {
      return false;
    }

    queue.tracks = [];
    return true;
  }

  removeTrack(guildId, position) {
    const queue = this.getQueue(guildId);

    if (!queue || position < 1 || position > queue.tracks.length) {
      return null;
    }

    const [removedTrack] = queue.tracks.splice(position - 1, 1);
    return removedTrack || null;
  }

  toggleLoop(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue?.currentTrack) {
      return null;
    }

    queue.loopCurrent = !queue.loopCurrent;
    return queue.loopCurrent;
  }

  destroyQueue(guildId) {
    const queue = this.getQueue(guildId);

    if (!queue) {
      return;
    }

    queue.loopCurrent = false;
    queue.tracks = [];
    queue.currentTrack = null;
    queue.currentResource = null;
    cleanupCurrentProcess(queue);
    queue.player.stop();

    if (queue.subscription) {
      try {
        queue.subscription.unsubscribe();
      } catch {}
      queue.subscription = null;
    }

    if (queue.connection) {
      try {
        queue.connection.destroy();
      } catch {}
      queue.connection = null;
    }

    this.queues.delete(guildId);
  }
}

module.exports = {
  MusicManager,
};
