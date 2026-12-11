const { Client, GatewayIntentBits, EmbedBuilder } = require('discord.js');

const COLORES = {
  INFO: 0x3498db,
  EXITO: 0x2ecc71,
  CHAT: 0x1abc9c,
  GLOBAL: 0xe67e22,
  PVP: 0x9b59b6,
  ALERTA: 0xf1c40f,
  ERROR: 0xe74c3c
};

let canalLogsDC = null;
let msgEmbedProceso = null;
let msgEmbedChat = null;
let msgEmbedGlobal = null;

const estadoProceso = {
  servidor: 'Iniciando...',
  fase: 'Arrancando agente...',
  detalle: 'Preparando conexión',
  lecturaEntorno: 'Sin datos aún',
  jugadoresSala: 0,
  premiumsVistos: 0,
  color: COLORES.INFO
};

const estadoChatVivo = {
  jugadorObjetivo: 'Ninguno por ahora',
  servidor: '-',
  lineasChat: ['Esperando encontrar un jugador Premium para iniciar charla...'],
  eventosRecientes: []
};

const estadoChatGlobal = {
  servidor: '-',
  lineasPublicas: ['Conectando al chat público del servidor...']
};

function obtenerHoraLocal() {
  return new Date().toLocaleString('es-EC', {
    timeZone: 'America/Guayaquil',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  });
}

let actualizandoProceso = false;
async function actualizarEmbedProceso(cambios = {}) {
  Object.assign(estadoProceso, cambios);
  const hora = obtenerHoraLocal();
  console.log(`[${hora}] [PROCESO] ${estadoProceso.fase} -> ${estadoProceso.detalle}`);

  if (!canalLogsDC || actualizandoProceso) return;
  actualizandoProceso = true;

  try {
    const embed = new EmbedBuilder()
      .setTitle('📡 Panel de Proceso en Vivo')
      .setColor(estadoProceso.color)
      .addFields(
        { name: '🌐 Servidor Actual', value: `\`${estadoProceso.servidor}\``, inline: true },
        { name: '👥 Sala / Premiums', value: `\`${estadoProceso.jugadoresSala} jug. / ${estadoProceso.premiumsVistos} prem.\``, inline: true },
        { name: '⚙️ Acción Actual', value: `**${estadoProceso.fase}**\n${estadoProceso.detalle}`, inline: false },
        { name: '👁️ Lectura del Bot (Inventario / Menú / NPCs)', value: `\`\`\`${estadoProceso.lecturaEntorno.slice(0, 900)}\`\`\``, inline: false }
      )
      .setFooter({ text: `🕒 Última actualización: ${hora} • Sin spam` });

    if (!msgEmbedProceso) {
      msgEmbedProceso = await canalLogsDC.send({ embeds: [embed] });
    } else {
      await msgEmbedProceso.edit({ embeds: [embed] });
    }
  } catch (err) {
    console.error('Error editando embed proceso:', err.message);
  } finally {
    actualizandoProceso = false;
  }
}

let actualizandoChat = false;
async function actualizarEmbedChat(cambios = {}) {
  Object.assign(estadoChatVivo, cambios);
  const hora = obtenerHoraLocal();

  if (!canalLogsDC || actualizandoChat) return;
  actualizandoChat = true;

  try {
    const historialTexto = estadoChatVivo.lineasChat.slice(-12).join('\n') || 'Sin mensajes aún';
    const eventosTexto = estadoChatVivo.eventosRecientes.slice(-4).join('\n') || 'Sin eventos recientes';

    const embed = new EmbedBuilder()
      .setTitle('💬 Chat Privado (/msg) en Vivo')
      .setColor(COLORES.CHAT)
      .addFields(
        { name: '💎 Hablando con', value: `\`${estadoChatVivo.jugadorObjetivo}\``, inline: true },
        { name: '🌐 Servidor', value: `\`${estadoChatVivo.servidor}\``, inline: true },
        { name: '🗨️ Conversación Privada', value: `\`\`\`${historialTexto.slice(0, 950)}\`\`\``, inline: false },
        { name: '📜 Últimos avisos del servidor', value: `\`\`\`${eventosTexto.slice(0, 400)}\`\`\``, inline: false }
      )
      .setFooter({ text: `🕒 Actualizado: ${hora}` });

    if (!msgEmbedChat) {
      msgEmbedChat = await canalLogsDC.send({ embeds: [embed] });
    } else {
      await msgEmbedChat.edit({ embeds: [embed] });
    }
  } catch (err) {
    console.error('Error editando embed chat:', err.message);
  } finally {
    actualizandoChat = false;
  }
}

let timerThrottleGlobal = null;
let pendienteEditarGlobal = false;

function agregarLineaChatGlobal(lineaFormateada) {
  const hora = obtenerHoraLocal();
  estadoChatGlobal.lineasPublicas.push(`[${hora}] ${lineaFormateada}`);
  if (estadoChatGlobal.lineasPublicas.length > 16) {
    estadoChatGlobal.lineasPublicas.shift();
  }
  programarEdicionGlobal();
}

function programarEdicionGlobal() {
  if (!canalLogsDC) return;
  if (timerThrottleGlobal) {
    pendienteEditarGlobal = true;
    return;
  }

  ejecutarEdicionGlobal();
  timerThrottleGlobal = setTimeout(() => {
    timerThrottleGlobal = null;
    if (pendienteEditarGlobal) {
      pendienteEditarGlobal = false;
      ejecutarEdicionGlobal();
    }
  }, 1500);
}

async function ejecutarEdicionGlobal() {
  if (!canalLogsDC) return;
  const hora = obtenerHoraLocal();
  const miNick = process.env.MC_USERNAME || 'zNoxus_';
  const contenidoChat = estadoChatGlobal.lineasPublicas.slice(-15).join('\n') || 'Esperando mensajes del servidor...';

  try {
    const embed = new EmbedBuilder()
      .setTitle('🌍 Chat Global del Servidor (En Directo)')
      .setColor(COLORES.GLOBAL)
      .addFields(
        { name: '🌐 Sala Actual', value: `\`${estadoChatGlobal.servidor}\``, inline: true },
        { name: '👤 Tu Cuenta', value: `\`[Yo • ${miNick}]\``, inline: true },
        { name: '📡 Transmisión en Vivo (Jugadores, Rangos y Mensajes)', value: `\`\`\`${contenidoChat.slice(0, 1000)}\`\`\``, inline: false }
      )
      .setFooter({ text: `🕒 En vivo • ${hora}` });

    if (!msgEmbedGlobal) {
      msgEmbedGlobal = await canalLogsDC.send({ embeds: [embed] });
    } else {
      await msgEmbedGlobal.edit({ embeds: [embed] });
    }
  } catch (err) {
    console.error('Error editando embed global:', err.message);
  }
}

function registrarEventoServidor(texto) {
  const hora = obtenerHoraLocal();
  estadoChatVivo.eventosRecientes.push(`[${hora}] ${texto}`);
  if (estadoChatVivo.eventosRecientes.length > 6) {
    estadoChatVivo.eventosRecientes.shift();
  }
  actualizarEmbedChat();
}

function limpiarTextoMC(raw) {
  if (!raw) return '';
  if (typeof raw === 'object') {
    if (raw.value !== undefined) return limpiarTextoMC(raw.value);
    if (raw.text !== undefined || raw.extra !== undefined) {
      let res = typeof raw.text === 'string' ? raw.text : limpiarTextoMC(raw.text);
      if (Array.isArray(raw.extra)) {
        res += raw.extra.map(limpiarTextoMC).join('');
      }
      return limpiarTextoMC(res);
    }
    try {
      return limpiarTextoMC(JSON.stringify(raw));
    } catch (_) {
      return '';
    }
  }

  let texto = String(raw);
  if (texto.trim().startsWith('{') || texto.trim().startsWith('[')) {
    try {
      const obj = JSON.parse(texto);
      const limpio = limpiarTextoMC(obj);
      if (limpio) texto = limpio;
    } catch (_) {}
  }

  return texto
    .replace(/§[0-9a-fk-or]/gi, '')
    .replace(/https?:\/\/\S+/gi, '[link oculto]')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

async function notificarCapturado(servidor, nickMC, mensajeDiscord) {
  const hora = obtenerHoraLocal();
  if (!process.env.WEBHOOK_CAPTURADOS) return;
  try {
    await fetch(process.env.WEBHOOK_CAPTURADOS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [
          {
            title: '🎯 ¡Nuevo Jugador Premium Capturado!',
            color: COLORES.ALERTA,
            fields: [
              { name: '🌐 Servidor', value: `\`${servidor}\``, inline: true },
              { name: '💎 Nick Minecraft', value: `\`${nickMC}\``, inline: true },
              { name: '💬 Discord conseguido', value: `\`\`\`${limpiarTextoMC(mensajeDiscord)}\`\`\``, inline: false }
            ],
            footer: { text: `🕒 ${hora} • Listo para agregar` }
          }
        ]
      })
    });
  } catch (_) {}
}

function iniciarDiscordBot(getBotMC, getSaltoFn) {
  return new Promise((resolve) => {
    if (!process.env.DISCORD_TOKEN || !process.env.DISCORD_CHANNEL_ID) {
      console.log('Falta DISCORD_TOKEN o DISCORD_CHANNEL_ID para embeds en vivo.');
      return resolve();
    }

    const dcClient = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
      ]
    });

    dcClient.once('clientReady', async () => {
      try {
        canalLogsDC = await dcClient.channels.fetch(process.env.DISCORD_CHANNEL_ID);
        await actualizarEmbedProceso({
          servidor: 'Ninguno aún',
          fase: '🟢 Agente en Línea',
          detalle: 'Iniciando recorrido de servidores...',
          color: COLORES.EXITO
        });
        await actualizarEmbedChat({
          servidor: '-',
          jugadorObjetivo: 'Buscando...',
          lineasChat: ['El chat privado aparecerá aquí en vivo cuando el bot hable con alguien.']
        });
        await ejecutarEdicionGlobal();
      } catch (err) {
        console.error('Error buscando canal de Discord:', err.message);
      }
      resolve();
    });

    dcClient.on('messageCreate', async (msg) => {
      if (msg.author.bot) return;
      if (msg.channel.id !== process.env.DISCORD_CHANNEL_ID) return;
      if (!msg.content.startsWith('!')) return;

      const partes = msg.content.trim().split(' ');
      const cmd = partes[0].toLowerCase();
      const arg = partes.slice(1).join(' ');

      if (cmd === '!say' && getBotMC() && arg) {
        const bot = getBotMC();
        const miNick = bot.username || process.env.MC_USERNAME || 'zNoxus_';
        bot.chat(arg);
        agregarLineaChatGlobal(`[Yo • ${miNick}]: ${arg}`);
        registrarEventoServidor(`Manual: ${arg}`);
      } else if (cmd === '!next' && getSaltoFn()) {
        registrarEventoServidor('Salto manual de servidor');
        getSaltoFn()();
      }
      try { await msg.delete(); } catch (_) {}
    });

    dcClient.login(process.env.DISCORD_TOKEN).catch(() => resolve());
  });
}

module.exports = {
  COLORES,
  estadoChatGlobal,
  actualizarEmbedProceso,
  actualizarEmbedChat,
  agregarLineaChatGlobal,
  programarEdicionGlobal,
  registrarEventoServidor,
  notificarCapturado,
  limpiarTextoMC,
  iniciarDiscordBot
};
