require('dotenv').config();
const fs = require('fs');
const http = require('http');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const pvp = require('mineflayer-pvp').plugin;
const { GoogleGenAI } = require('@google/genai');
const { Client, GatewayIntentBits } = require('discord.js');

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const delay = (ms) => new Promise((res) => setTimeout(res, ms));

const cachePremium = new Map();
const contactadosGlobal = new Set();

let botActivoMC = null;
let serverActualNombre = 'Ninguno';
let forzarSaltoServer = null;
let espejoChatGeneral = false;

// --- LIMPIADOR PROFUNDO DE TEXTOS Y NBT DE MINECRAFT ---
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

function extraerNombreItem(item) {
  if (!item) return null;
  if (item.name && item.name.includes('stained_glass_pane')) return null;

  let nombre = limpiarTextoMC(item.customName || item.displayName || item.name);
  if (!nombre || nombre === ' ' || nombre === 'Sin detalles') return null;

  let loreTexto = '';
  try {
    const lore = item.nbt?.value?.display?.value?.Lore?.value?.value;
    if (Array.isArray(lore) && lore.length > 0) {
      const lineas = lore.map(limpiarTextoMC).filter(Boolean).slice(0, 2);
      if (lineas.length > 0) loreTexto = ` (${lineas.join(' - ')})`;
    }
  } catch (_) {}

  return `${nombre}${loreTexto}`.slice(0, 90);
}

// --- HORA EXACTA LOCAL (ECUADOR) ---
function obtenerHoraLocal() {
  return new Date().toLocaleString('es-EC', {
    timeZone: 'America/Guayaquil',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  });
}

// --- MONITOREO CON EMBEDS EN DISCORD ---
const COLORES = {
  INFO: 0x3498db,
  EXITO: 0x2ecc71,
  CHAT: 0x1abc9c,
  PVP: 0x9b59b6,
  ALERTA: 0xf1c40f,
  ERROR: 0xe74c3c
};

async function logEmbed(titulo, descripcion, color = COLORES.INFO, campos = []) {
  const hora = obtenerHoraLocal();
  console.log(`[${hora}] ${titulo}: ${descripcion.replace(/\n/g, ' ')}`);

  if (!process.env.WEBHOOK_LOGS) return;
  try {
    await fetch(process.env.WEBHOOK_LOGS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [
          {
            title: titulo,
            description: descripcion,
            color,
            fields: campos,
            footer: { text: `🕒 ${hora} • Piloto Automático MC` }
          }
        ]
      })
    });
  } catch (_) {}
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
            color: 0xf1c40f,
            fields: [
              { name: '🌐 Servidor', value: `\`${servidor}\``, inline: true },
              { name: '💎 Nick Minecraft', value: `\`${nickMC}\``, inline: true },
              { name: '💬 Mensaje con Discord', value: `\`\`\`${limpiarTextoMC(mensajeDiscord)}\`\`\``, inline: false }
            ],
            footer: { text: `🕒 ${hora} • Listo para agregar en Discord` }
          }
        ]
      })
    });
  } catch (err) {
    await logEmbed('⚠️ Error de Webhook', `No se pudo enviar captura: ${err.message}`, COLORES.ERROR);
  }
}

// --- ESCÁNER COMPLETO DEL ENTORNO PARA LA IA ---
function obtenerNPCsCercanos(bot) {
  if (!bot || !bot.entity) return [];
  const posBot = bot.entity.position;
  const encontrados = [];

  for (const id of Object.keys(bot.entities)) {
    const ent = bot.entities[id];
    if (!ent || ent === bot.entity) continue;
    if (ent.type === 'player' || ent.type === 'mob' || ent.type === 'object') {
      const dist = posBot.distanceTo(ent.position);
      if (dist <= 35) {
        const nombreLimpio = limpiarTextoMC(ent.username || ent.displayName || ent.name || '');
        if (nombreLimpio && !['item', 'arrow', 'experience_orb', 'armor_stand'].includes(nombreLimpio.toLowerCase())) {
          encontrados.push({
            entity: ent,
            nombre: nombreLimpio,
            distancia: Math.round(dist)
          });
        }
      }
    }
  }
  return encontrados.sort((a, b) => a.distancia - b.distancia);
}

function leerEstadoCompletoBot(bot) {
  const hotbar = [];
  let tieneItemsDeLobby = false;

  for (let i = 0; i <= 8; i++) {
    const desc = extraerNombreItem(bot.inventory.slots[36 + i]);
    if (desc) {
      hotbar.push(`[Slot ${i}] ${desc}`);
      const low = desc.toLowerCase();
      if (
        low.includes('menú') ||
        low.includes('menu') ||
        low.includes('modalidad') ||
        low.includes('cosmético') ||
        low.includes('cosmetic') ||
        low.includes('selector') ||
        low.includes('lobby') ||
        low.includes('juegos') ||
        low.includes('games') ||
        low.includes('click derecho') ||
        low.includes('right click')
      ) {
        tieneItemsDeLobby = true;
      }
    }
  }

  const mochila = [];
  for (let i = 9; i <= 35; i++) {
    const desc = extraerNombreItem(bot.inventory.slots[i]);
    if (desc) mochila.push(`[Inv ${i}] ${desc}`);
  }

  let menuAbierto = 'Ninguno';
  if (bot.currentWindow) {
    const titulo = limpiarTextoMC(bot.currentWindow.title) || 'Menú';
    const opciones = [];
    for (let i = 0; i < Math.min(bot.currentWindow.slots.length, 54); i++) {
      const desc = extraerNombreItem(bot.currentWindow.slots[i]);
      if (desc) opciones.push(`[Casilla ${i}] ${desc}`);
    }
    menuAbierto = `Título: "${titulo}" | Ítems: ${opciones.length > 0 ? opciones.join(', ') : 'Sin ítems útiles'}`;
  }

  const npcs = obtenerNPCsCercanos(bot)
    .slice(0, 12)
    .map((n, idx) => `[NPC ${idx}] ${n.nombre} (${n.distancia}m)`);

  const jugadores = Object.keys(bot.players).filter((n) => n !== bot.username && !n.startsWith('CIT-'));

  return {
    hotbar: hotbar.length > 0 ? hotbar.join(', ') : 'Vacía',
    mochila: mochila.length > 0 ? mochila.join(', ') : 'Vacía',
    menuAbierto,
    npcs: npcs.length > 0 ? npcs.join(', ') : 'Ninguno',
    jugadoresCount: jugadores.length,
    tieneItemsDeLobby
  };
}

// --- CEREBRO IA NAVEGADOR ---
async function decidirNavegacionIA(serverHost, estado, historialPasos) {
  const prompt = `Eres el cerebro de navegación de un bot de Minecraft. Estás intentando salir del Lobby y entrar a una modalidad PvP activa (Practice, KitPvP, ArenaPvP, Duels, FFA o Survival PvP).

Servidor: ${serverHost}
Jugadores visibles ahora mismo: ${estado.jugadoresCount}
¿Tiene ítems de Lobby en la mano?: ${estado.tieneItemsDeLobby ? 'SÍ (AÚN ESTÁ EN EL LOBBY, PROHIBIDO DECIR LISTO)' : 'NO'}
Hotbar (slots 0-8): ${estado.hotbar}
Inventario interno: ${estado.mochila}
Menú/Cofre abierto en pantalla: ${estado.menuAbierto}
NPCs cercanos: ${estado.npcs}
Acciones ya ejecutadas: ${historialPasos.length > 0 ? historialPasos.join(' -> ') : 'Ninguna'}

REGLAS OBLIGATORIAS:
1. Si hay un Menú/Cofre abierto en pantalla, responde CLICK_MENU:<numero> eligiendo la casilla de Practice, PvP, Duels, FFA, Espada o el primer Lobby/Sala disponible (nunca repitas una casilla que ya probaste y te dejó en el lobby).
2. Si NO hay menú abierto y ves en la Hotbar un ítem de "Menú Principal", "Modalidades", "Selector", "Juegos", Brújula o "Click derecho", DEBES responder USAR_SLOT:<0-8> (por ejemplo USAR_SLOT:0). ¡NO respondas LISTO!
3. Si NO hay menú ni ítem de menú en hotbar, pero hay un NPC de Practice/PvP/Modalidades, responde TOCAR_NPC:<numero>.
4. Solo puedes responder LISTO cuando YA NO tengas ítems de lobby en la hotbar (por ejemplo ya tienes espada/kit de combate o inventario vacío dentro de la modalidad) Y haya jugadores o ya hayas entrado.`;

  try {
    const res = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt
    });
    const decision = res.text.trim().split('\n')[0].trim();
    // Seguro extra: si la IA dice LISTO teniendo aún ítems de lobby en la hotbar, forzar USAR_SLOT:0
    if (decision === 'LISTO' && estado.tieneItemsDeLobby) {
      return 'USAR_SLOT:0';
    }
    return decision;
  } catch (_) {
    try {
      const resLite = await ai.models.generateContent({
        model: 'gemini-2.5-flash-lite',
        contents: prompt
      });
      const decisionLite = resLite.text.trim().split('\n')[0].trim();
      if (decisionLite === 'LISTO' && estado.tieneItemsDeLobby) {
        return 'USAR_SLOT:0';
      }
      return decisionLite;
    } catch (_) {
      return estado.tieneItemsDeLobby ? 'USAR_SLOT:0' : 'LISTO';
    }
  }
}

async function irYTocarNPC(bot, npcObj) {
  try {
    const goal = new goals.GoalNear(npcObj.entity.position.x, npcObj.entity.position.y, npcObj.entity.position.z, 2);
    bot.pathfinder.setGoal(goal);
    for (let i = 0; i < 12; i++) {
      await delay(500);
      if (!bot.entity) return;
      if (bot.entity.position.distanceTo(npcObj.entity.position) <= 3.2) break;
    }
    bot.pathfinder.setGoal(null);
    await bot.lookAt(npcObj.entity.position.offset(0, 1.5, 0));
    await delay(250);
    await bot.activateEntity(npcObj.entity);
  } catch (_) {}
}

// --- CONTROL REMOTO OPCIONAL DESDE DISCORD ---
function iniciarControlRemotoDiscord() {
  if (!process.env.DISCORD_TOKEN) return;

  const dcClient = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ]
  });

  dcClient.on('messageCreate', async (msg) => {
    if (msg.author.bot) return;
    if (process.env.DISCORD_CHANNEL_ID && msg.channel.id !== process.env.DISCORD_CHANNEL_ID) return;
    if (!msg.content.startsWith('!')) return;

    const partes = msg.content.trim().split(' ');
    const cmd = partes[0].toLowerCase();
    const arg = partes.slice(1).join(' ');

    if (cmd === '!help') {
      await logEmbed(
        '🎮 Comandos Rápidos (Opcional)',
        `El bot navega solo con IA, pero puedes usar:\n\`!say <texto>\` | \`!chat on/off\` | \`!next\` (saltar server)`,
        COLORES.INFO
      );
    } else if (cmd === '!say' && botActivoMC && arg) {
      botActivoMC.chat(arg);
      await logEmbed('⌨️ Enviado', `\`${arg}\``, COLORES.EXITO);
    } else if (cmd === '!chat') {
      espejoChatGeneral = arg.toLowerCase() === 'on';
      await logEmbed('👁️ Chat Público', `**${espejoChatGeneral ? 'ON' : 'OFF'}**`, COLORES.INFO);
    } else if (cmd === '!next' && forzarSaltoServer) {
      forzarSaltoServer();
    }
  });

  dcClient.login(process.env.DISCORD_TOKEN).catch(() => {});
}

// --- LEER SERVERS.TXT ---
function cargarServidores() {
  const contenido = fs.readFileSync('./servers.txt', 'utf-8');
  return contenido
    .split('\n')
    .map((linea) => linea.trim())
    .filter((linea) => linea && !linea.startsWith('#'))
    .map((linea) => {
      const [host, version, lang, comando] = linea.split('|').map((s) => s.trim());
      return {
        host,
        version: version || '1.8.9',
        lang: lang || 'es',
        comando: comando && comando.toLowerCase() !== 'ninguno' ? comando : null
      };
    });
}

// --- VERIFICADOR PREMIUM (API MOJANG) ---
async function esCuentaPremium(username) {
  if (cachePremium.has(username)) return cachePremium.get(username);
  try {
    const res = await fetch(`https://api.mojang.com/users/profiles/minecraft/${username}`);
    if (res.status === 200) {
      const data = await res.json();
      const valido = Boolean(data && data.id);
      cachePremium.set(username, valido);
      return valido;
    }
    cachePremium.set(username, false);
    return false;
  } catch (_) {
    return false;
  }
}

// --- CEREBRO IA CONVERSACIONAL ---
async function pensarRespuesta(nickObjetivo, historial, idioma) {
  const instrucciones = idioma === 'en'
    ? `You are a casual Minecraft player in Practice PvP looking for a chill duo to hang out and eventually add on Discord. You are DMing (/msg) ${nickObjetivo}.
Chat history:
${historial.join('\n')}

Strict rules:
1. Write like a real young gamer: lowercase, short (max 10 words), chill slang ("yo", "bro", "gg", "down", "bet").
2. NEVER mention tournaments, servers, or send links.
3. If they want to play/practice first (e.g. "sure", "1v1", "fist only", "to 5 hearts"):
   Accept naturally and add AT THE END: [DUELO:puño=true/false:corazones=NUMBER] (use 0 if no heart limit).
4. If they seem chill or after playing, ask for their Discord username ("drop ur discord so i can add u").
5. If they give their Discord username, start with [CAPTURADO] + short bye (e.g. "[CAPTURADO] bet bro adding u rn").
6. If they say no/not interested, start with [DESCARTAR] + short bye.`
    : `Eres un jugador real de Minecraft en Practice PvP buscando gente relajada (nada de tryhards) para hacer duo y conseguir su Discord. Hablas por /msg con ${nickObjetivo}.
Historial:
${historial.join('\n')}

Reglas estrictas:
1. Habla como un jugador joven real: minúsculas, corto (máximo 10 palabras), sin signos ¿ ¡, natural ("va", "dale", "bro", "gg", "xd").
2. NUNCA menciones torneos, servidores ni mandes links.
3. Si acepta jugar/practicar primero (ej. "dale", "vamos", "1v1", "a puño", "hasta 5 corazones"):
   Acepta natural y añade AL FINAL: [DUELO:puño=true/false:corazones=NUMERO] (usa 0 si no puso límite de corazones).
4. Si responde buena onda o ya jugaron, pídele su Discord ("pasa tu ds y te agrego para jugar").
5. Si ya escribió su usuario de Discord, empieza tu respuesta con [CAPTURADO] + despedida corta (ej. "[CAPTURADO] listo bro ya te mando soli").
6. Si dice que no quiere o no le interesa, empieza con [DESCARTAR] + despedida corta.`;

  try {
    const res = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: instrucciones
    });
    return res.text.trim();
  } catch (_) {
    try {
      const resLite = await ai.models.generateContent({
        model: 'gemini-2.5-flash-lite',
        contents: instrucciones
      });
      return resLite.text.trim();
    } catch (_) {
      if (idioma === 'en') {
        return historial.length <= 2 ? 'bet bro, drop ur discord so we can vc or play' : '[CAPTURADO] alright bro got it, adding u soon';
      }
      return historial.length <= 2 ? 'va bro, pasa tu ds y te agrego para coordinar' : '[CAPTURADO] listo bro ya te mando soli en un toque';
    }
  }
}
// --- SESIÓN EN UN SERVIDOR CON PILOTO AUTOMÁTICO ---
function ejecutarEnServidor(serverConfig) {
  return new Promise(async (resolve) => {
    serverActualNombre = serverConfig.host;

    await logEmbed(
      '🌐 Conectando a Servidor',
      `Entrando a **${serverConfig.host}** (${serverConfig.version} • ${serverConfig.lang.toUpperCase()})`,
      COLORES.INFO
    );

    const bot = mineflayer.createBot({
      host: serverConfig.host,
      username: process.env.MC_USERNAME || 'DuoChillBot',
      version: serverConfig.version,
      auth: 'offline'
    });

    botActivoMC = bot;
    bot.loadPlugin(pathfinder);
    bot.loadPlugin(pvp);

    if (bot.pvp && bot.pvp.meleeAttackRate) bot.pvp.meleeAttackRate.max = 12;
    if (bot.pvp) bot.pvp.viewDistance = 8;

    let objetivoActual = null;
    let historialPrivado = [];
    let activo = true;
    let entroAlMundo = false;
    let terminado = false;
    let modoCombate = { activo: false, rival: null, corazonesLimite: 0, soloPuno: false };
    let timerRotacion = null;

    const finalizarSesion = () => {
      if (terminado) return;
      terminado = true;
      activo = false;
      botActivoMC = null;
      forzarSaltoServer = null;
      clearTimeout(timerConexion);
      if (timerRotacion) clearTimeout(timerRotacion);
      try { bot.end(); } catch (_) {}
      resolve();
    };

    forzarSaltoServer = finalizarSesion;

    const timerConexion = setTimeout(async () => {
      if (!entroAlMundo && !terminado) {
        await logEmbed('⏳ Sin Respuesta (15s)', `**${serverConfig.host}** bloqueó o no respondió. Saltando...`, COLORES.ALERTA);
        finalizarSesion();
      }
    }, 15000);

    bot.once('spawn', async () => {
      if (terminado) return;
      entroAlMundo = true;
      clearTimeout(timerConexion);

      const minutos = parseInt(process.env.MINUTOS_POR_SERVER || '10', 10);
      timerRotacion = setTimeout(async () => {
        await logEmbed('⏱️ Tiempo Cumplido', `Rotando de **${serverConfig.host}** al siguiente servidor...`, COLORES.INFO);
        finalizarSesion();
      }, minutos * 60 * 1000);

      bot.pathfinder.setMovements(new Movements(bot));

      // Movimiento antibot + autenticación
      await delay(1000);
      bot.setControlState('forward', true);
      bot.setControlState('jump', true);
      await delay(900);
      bot.setControlState('forward', false);
      bot.setControlState('jump', false);

      await delay(1500);
      bot.chat(`/register ${process.env.MC_PASSWORD} ${process.env.MC_PASSWORD}`);
      await delay(1500);
      bot.chat(`/login ${process.env.MC_PASSWORD}`);
      await delay(3000);

      // --- BUCLE DE NAVEGACIÓN AUTÓNOMA POR IA (HASTA 6 PASOS DE MENÚ/NPC) ---
      const historialNavegacion = [];
      for (let paso = 1; paso <= 6; paso++) {
        if (!activo) return;
        const estado = leerEstadoCompletoBot(bot);
        const decision = await decidirNavegacionIA(serverConfig.host, estado, historialNavegacion);
        historialNavegacion.push(decision);

        await logEmbed(
          `🧠 IA Navegando (Paso ${paso}/6)`,
          `**Hotbar:** \`${estado.hotbar.slice(0, 110)}\`\n**Menú:** \`${estado.menuAbierto.slice(0, 140)}\`\n**Decisión IA:** \`${decision}\``,
          COLORES.INFO
        );

        if (decision === 'LISTO') {
          break;
        } else if (decision.startsWith('USAR_SLOT:')) {
          const slot = parseInt(decision.split(':')[1], 10);
          if (!isNaN(slot) && slot >= 0 && slot <= 8) {
            bot.setQuickBarSlot(slot);
            await delay(400);
            bot.activateItem();
            await delay(2500);
          }
        } else if (decision.startsWith('CLICK_MENU:')) {
          const casilla = parseInt(decision.split(':')[1], 10);
          if (!isNaN(casilla) && bot.currentWindow) {
            try {
              await bot.clickWindow(casilla, 0, 0);
            } catch (_) {}
            await delay(3000);
          }
        } else if (decision.startsWith('TOCAR_NPC:')) {
          const idx = parseInt(decision.split(':')[1], 10);
          const npcs = obtenerNPCsCercanos(bot);
          if (!isNaN(idx) && npcs[idx]) {
            await irYTocarNPC(bot, npcs[idx]);
            await delay(3000);
          }
        } else if (decision.startsWith('COMANDO:')) {
          const cmd = decision.replace('COMANDO:', '').trim();
          if (cmd.startsWith('/')) {
            bot.chat(cmd);
            await delay(3000);
          }
        }
      }

      bucleBusqueda();
      bucleAntiAFK();
    });

    async function bucleBusqueda() {
      while (activo) {
        if (!objetivoActual && !modoCombate.activo) {
          const candidatos = Object.keys(bot.players).filter(
            (n) => n !== bot.username && !contactadosGlobal.has(n) && !n.startsWith('CIT-')
          );

          await logEmbed(
            '🔎 Escaneando Sala',
            `Jugadores nuevos detectados en **${serverConfig.host}**: **${candidatos.length}**`,
            COLORES.INFO
          );

          if (candidatos.length === 0) {
            await logEmbed('🏜️ Sala Vacía', `Sin jugadores en **${serverConfig.host}**. Saltando al siguiente servidor...`, COLORES.ALERTA);
            await delay(4000);
            finalizarSesion();
            return;
          }

          let descartadosEnRonda = 0;

          for (const candidato of candidatos) {
            if (!activo) break;
            contactadosGlobal.add(candidato);

            const premium = await esCuentaPremium(candidato);
            if (!premium) {
              descartadosEnRonda++;
              await delay(350);
              continue;
            }

            objetivoActual = candidato;
            historialPrivado = [];

            const msgInicial = serverConfig.lang === 'en'
              ? `yo ${candidato}, looking for a chill duo to practice with, u down?`
              : `ey ${candidato}, ando buscando duo chill para practicar un rato, te pinta?`;

            bot.chat(`/msg ${candidato} ${msgInicial}`);
            historialPrivado.push(`Yo: ${msgInicial}`);

            await logEmbed(
              '💎 Jugador Premium Encontrado',
              `Escribiendo a **${candidato}**`,
              COLORES.CHAT,
              [{ name: '📤 Bot envió', value: `\`${msgInicial}\`` }]
            );

            setTimeout(async () => {
              if (activo && objetivoActual === candidato && historialPrivado.length === 1 && !modoCombate.activo) {
                await logEmbed('💤 Sin Respuesta', `**${candidato}** no respondió en 45s. Buscando otro...`, COLORES.ALERTA);
                objetivoActual = null;
              }
            }, 45000);

            break;
          }

          if (!objetivoActual && descartadosEnRonda > 0) {
            await logEmbed(
              '📊 Sin Cuentas Premium',
              `Se revisaron **${descartadosEnRonda}** jugadores en **${serverConfig.host}** y ninguno era Premium. Saltando al siguiente...`,
              COLORES.ALERTA
            );
            await delay(4000);
            finalizarSesion();
            return;
          }
        }
        await delay(10000);
      }
    }

    async function iniciarDueloChill(rivalNick, soloPuno, corazonesLimite) {
      await logEmbed(
        '⚔️ Duelo Chill Iniciado',
        `Contra **${rivalNick}**`,
        COLORES.PVP,
        [
          { name: 'Modo', value: soloPuno ? '👊 Solo Puño' : '🗡️ Normal', inline: true },
          { name: 'Límite', value: corazonesLimite ? `❤️ ${corazonesLimite} corazones` : 'Sin límite', inline: true }
        ]
      );
      modoCombate = { activo: true, rival: rivalNick, corazonesLimite, soloPuno };

      bot.chat(`/duel ${rivalNick}`);
      await delay(4000);

      if (soloPuno) {
        const slotVacio = bot.inventory.slots.findIndex((item, idx) => idx >= 36 && idx <= 44 && !item);
        if (slotVacio !== -1) bot.setQuickBarSlot(slotVacio - 36);
      }

      const intervaloPelea = setInterval(async () => {
        if (!modoCombate.activo || !activo) {
          bot.pvp.stop();
          clearInterval(intervaloPelea);
          return;
        }

        const entidadRival = Object.values(bot.entities).find(
          (e) => e.type === 'player' && e.username === rivalNick
        );
        if (!entidadRival) return;

        if (corazonesLimite > 0 && bot.health <= corazonesLimite * 2) {
          bot.pvp.stop();
          modoCombate.activo = false;
          const msgParada = serverConfig.lang === 'en'
            ? `alright bro we hit ${corazonesLimite} hearts, gg`
            : `listo bro ahi quedamos a ${corazonesLimite} corazones, gg`;
          bot.chat(`/msg ${rivalNick} ${msgParada}`);
          historialPrivado.push(`Yo: ${msgParada}`);
          await logEmbed('🛑 Parada Automática PvP', `Detenido a **${corazonesLimite} corazones** vs **${rivalNick}**.`, COLORES.PVP);
          clearInterval(intervaloPelea);
          return;
        }

        if (!bot.pvp.target) {
          bot.pvp.attack(entidadRival);
        }
      }, 800);

      setTimeout(() => {
        if (modoCombate.activo) {
          bot.pvp.stop();
          modoCombate.activo = false;
          clearInterval(intervaloPelea);
        }
      }, 90000);
    }

    bot.on('messagestr', async (message) => {
      const limpio = limpiarTextoMC(message);
      if (!limpio) return;

      if (espejoChatGeneral) {
        await logEmbed(`💬 Chat [${serverConfig.host}]`, `\`${limpio}\``, COLORES.INFO);
      }

      if (!objetivoActual || !activo) return;

      const esDeObjetivo =
        limpio.includes(objetivoActual) &&
        (limpio.includes('->') || limpio.includes('te susurra') || limpio.includes('whispers') || limpio.includes('msg'));

      if (!esDeObjetivo) return;

      historialPrivado.push(`${objetivoActual}: ${limpio}`);

      await delay(2500 + Math.random() * 2500);

      const respuesta = await pensarRespuesta(objetivoActual, historialPrivado, serverConfig.lang);

      const matchDuelo = respuesta.match(/\[DUELO:puño=(true|false):corazones=(\d+)\]/);
      if (matchDuelo) {
        const textoLimpio = respuesta.replace(matchDuelo[0], '').trim();
        bot.chat(`/msg ${objetivoActual} ${textoLimpio}`);
        historialPrivado.push(`Yo: ${textoLimpio}`);
        await logEmbed(
          `💬 Charla con ${objetivoActual}`,
          'Acordaron echar un 1v1',
          COLORES.CHAT,
          [
            { name: `📥 ${objetivoActual}`, value: `\`${limpio}\`` },
            { name: '📤 Bot', value: `\`${textoLimpio}\`` }
          ]
        );
        iniciarDueloChill(objetivoActual, matchDuelo[1] === 'true', parseInt(matchDuelo[2], 10));
        return;
      }

      if (respuesta.startsWith('[CAPTURADO]')) {
        const textoFinal = respuesta.replace('[CAPTURADO]', '').trim();
        bot.chat(`/msg ${objetivoActual} ${textoFinal}`);
        await logEmbed(
          '🎯 ¡Contacto Conseguido!',
          `**${objetivoActual}** pasó su Discord.`,
          COLORES.EXITO,
          [
            { name: `📥 ${objetivoActual}`, value: `\`${limpio}\`` },
            { name: '📤 Bot', value: `\`${textoFinal}\`` }
          ]
        );
        await notificarCapturado(serverConfig.host, objetivoActual, limpio);
        objetivoActual = null;
        modoCombate.activo = false;
      } else if (respuesta.startsWith('[DESCARTAR]')) {
        const textoFinal = respuesta.replace('[DESCARTAR]', '').trim();
        bot.chat(`/msg ${objetivoActual} ${textoFinal}`);
        await logEmbed(
          '❌ Jugador Descartado',
          `**${objetivoActual}** no mostró interés.`,
          COLORES.ALERTA,
          [
            { name: `📥 ${objetivoActual}`, value: `\`${limpio}\`` },
            { name: '📤 Bot', value: `\`${textoFinal}\`` }
          ]
        );
        objetivoActual = null;
        modoCombate.activo = false;
      } else {
        bot.chat(`/msg ${objetivoActual} ${respuesta}`);
        historialPrivado.push(`Yo: ${respuesta}`);
        await logEmbed(
          `💬 Charla con ${objetivoActual}`,
          'Conversación en curso',
          COLORES.CHAT,
          [
            { name: `📥 ${objetivoActual}`, value: `\`${limpio}\`` },
            { name: '📤 Bot', value: `\`${respuesta}\`` }
          ]
        );
      }
    });

    bot.on('death', async () => {
      if (modoCombate.activo && objetivoActual) {
        modoCombate.activo = false;
        bot.pvp.stop();
        await delay(2500);
        const msgPost = serverConfig.lang === 'en'
          ? 'gg bro that was fun, drop ur discord so we can play more'
          : 'gg bro estuvo buena, pasa tu ds y jugamos mas seguidos';
        bot.chat(`/msg ${objetivoActual} ${msgPost}`);
        historialPrivado.push(`Yo: ${msgPost}`);
        await logEmbed('🏁 Duelo Finalizado', `Mensaje post-pelea enviado a **${objetivoActual}**`, COLORES.PVP);
      }
    });

    function bucleAntiAFK() {
      const afkInt = setInterval(() => {
        if (!activo) return clearInterval(afkInt);
        if (!modoCombate.activo) {
          bot.look(Math.random() * 3, (Math.random() - 0.5) * 0.5);
        }
      }, 9000);
    }

    bot.on('kicked', async (reason) => {
      const motivoLimpio = limpiarTextoMC(reason);
      await logEmbed('🚫 Expulsado', `**Host:** \`${serverConfig.host}\`\n\`\`\`${motivoLimpio}\`\`\``, COLORES.ERROR);
      finalizarSesion();
    });

    bot.on('error', async (err) => {
      await logEmbed('💥 Error de Conexión', `**Host:** \`${serverConfig.host}\` -> \`${err.message}\``, COLORES.ERROR);
      finalizarSesion();
    });
  });
}

// --- SERVIDOR HTTP Y ANTI-CRASH PARA RAILWAY ---
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Bot de Minecraft activo y corriendo');
}).listen(PORT, () => {
  console.log(`Servidor de estado escuchando en puerto ${PORT}`);
});

process.on('uncaughtException', async (err) => {
  console.error('Error no capturado:', err.message);
  await logEmbed('⚠️ Error Interno Recuperado', `\`${err.message}\``, COLORES.ALERTA);
});

process.on('unhandledRejection', async (reason) => {
  console.error('Promesa rechazada:', reason);
});

// --- ARRANQUE ---
async function iniciarAgente() {
  iniciarControlRemotoDiscord();
  await logEmbed('🚀 Piloto Automático Iniciado', 'Navegación por IA activada. Escaneando servidores...', COLORES.EXITO);
  while (true) {
    const listaServidores = cargarServidores();
    for (const server of listaServidores) {
      await ejecutarEnServidor(server);
      await delay(4000);
    }
    await logEmbed('🔄 Ronda Completada', 'Reiniciando ciclo de servidores...', COLORES.INFO);
  }
}

iniciarAgente();
