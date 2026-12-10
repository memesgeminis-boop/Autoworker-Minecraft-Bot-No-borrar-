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

// Estado global para control remoto desde Discord
let botActivoMC = null;
let serverActualNombre = 'Ninguno';
let forzarSaltoServer = null;
let espejoChatGeneral = false;
let controlManualActivo = false;
let listaNPCsCache = [];

// --- LIMPIADOR DE TEXTO/JSON DE MINECRAFT ---
function limpiarTextoMC(raw) {
  if (!raw) return 'Sin detalles';
  let texto = typeof raw === 'string' ? raw : JSON.stringify(raw);

  if (texto.trim().startsWith('{') || texto.trim().startsWith('[')) {
    try {
      const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const extraer = (nodo) => {
        if (!nodo) return '';
        if (typeof nodo === 'string') return nodo;
        let res = nodo.text || '';
        if (Array.isArray(nodo.extra)) {
          res += nodo.extra.map(extraer).join('');
        }
        return res;
      };
      const limpio = extraer(obj);
      if (limpio.trim()) texto = limpio;
    } catch (_) {}
  }

  return texto
    .replace(/§[0-9a-fk-or]/gi, '')
    .replace(/https?:\/\/\S+/gi, '[link oculto]')
    .replace(/\n{2,}/g, '\n')
    .trim()
    .slice(0, 1000);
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
  INFO: 0x3498db,    // Azul
  EXITO: 0x2ecc71,   // Verde
  CHAT: 0x1abc9c,    // Turquesa
  PVP: 0x9b59b6,     // Morado
  ALERTA: 0xf1c40f,  // Amarillo
  ERROR: 0xe74c3c    // Rojo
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
            footer: { text: `🕒 ${hora} • Agente MC` }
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

// --- FUNCIONES DE BRÚJULA Y NPCs ---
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
        const nombreRaw = ent.username || ent.displayName || ent.name || '';
        const nombreLimpio = limpiarTextoMC(nombreRaw);
        // Filtrar ítems tirados o flechas sin nombre
        if (nombreLimpio && nombreLimpio !== 'item' && nombreLimpio !== 'arrow' && nombreLimpio !== 'experience_orb') {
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

async function irYTocarNPC(bot, npcObj) {
  try {
    await logEmbed('🚶 Caminando hacia NPC', `Yendo hacia **${npcObj.nombre}** (${npcObj.distancia}m)...`, COLORES.INFO);
    const goal = new goals.GoalNear(npcObj.entity.position.x, npcObj.entity.position.y, npcObj.entity.position.z, 2);
    bot.pathfinder.setGoal(goal);

    // Esperar hasta llegar o máximo 7 segundos
    for (let i = 0; i < 14; i++) {
      await delay(500);
      if (!bot.entity) return;
      if (bot.entity.position.distanceTo(npcObj.entity.position) <= 3.2) break;
    }

    bot.pathfinder.setGoal(null);
    await bot.lookAt(npcObj.entity.position.offset(0, 1.5, 0));
    await delay(300);
    await bot.activateEntity(npcObj.entity);
    await logEmbed('👆 NPC Tocado', `Se interactuó con **${npcObj.nombre}**`, COLORES.EXITO);
  } catch (err) {
    await logEmbed('⚠️ Error tocando NPC', `\`${err.message}\``, COLORES.ALERTA);
  }
}

async function usarBrujulaAutomatica(bot) {
  for (let i = 0; i <= 8; i++) {
    const item = bot.inventory.slots[36 + i];
    if (item && (item.name.includes('compass') || item.name.includes('watch') || item.name.includes('star') || item.name.includes('sword'))) {
      bot.setQuickBarSlot(i);
      await delay(400);
      bot.activateItem();
      await logEmbed('🧭 Brújula Activada', `Abriendo selector del slot **${i}** (\`${item.name}\`)...`, COLORES.INFO);
      return true;
    }
  }
  return false;
}

// --- CONTROL REMOTO DESDE DISCORD (!help, !npcs, !npc, !usar, etc.) ---
function iniciarControlRemotoDiscord() {
  if (!process.env.DISCORD_TOKEN) {
    console.log('Sin DISCORD_TOKEN: modo solo monitoreo por webhook.');
    return;
  }

  const dcClient = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ]
  });

  dcClient.once('ready', () => {
    console.log(`Control remoto Discord conectado como ${dcClient.user.tag}`);
  });

  dcClient.on('messageCreate', async (msg) => {
    if (msg.author.bot) return;
    if (process.env.DISCORD_CHANNEL_ID && msg.channel.id !== process.env.DISCORD_CHANNEL_ID) return;
    if (!msg.content.startsWith('!')) return;

    // Pausar el salto automático por sala vacía mientras tú maniobras
    controlManualActivo = true;

    const partes = msg.content.trim().split(' ');
    const cmd = partes[0].toLowerCase();
    const arg = partes.slice(1).join(' ');

    if (cmd === '!help') {
      await logEmbed(
        '🎮 Teclado Remoto del Bot',
        `Servidor actual: **${serverActualNombre}** | Estado: ${botActivoMC ? '🟢 Conectado' : '🔴 Desconectado'}`,
        COLORES.INFO,
        [
          { name: '`!npcs`', value: 'Lista los NPCs/personajes cercanos en el lobby con su número' },
          { name: '`!npc <num>`', value: 'Camina hasta ese NPC y lo toca para entrar a la modalidad' },
          { name: '`!inv`', value: 'Muestra los ítems en la barra rápida (slots 0-8)' },
          { name: '`!slot <0-8>` / `!usar`', value: 'Selecciona una casilla (ej. brújula) y da clic derecho' },
          { name: '`!click <casilla>`', value: 'Hace clic dentro del menú abierto (ej. `!click 13`)' },
          { name: '`!say <texto>`', value: 'Escribe un mensaje o comando en el chat' },
          { name: '`!chat on / off`', value: 'Activa o apaga el chat público en vivo en Discord' },
          { name: '`!next`', value: 'Salta inmediatamente al siguiente servidor' }
        ]
      );
      return;
    }

    if (!botActivoMC) {
      await logEmbed('⚠️ Bot Desconectado', 'Espera unos segundos a que entre a un servidor para usar comandos.', COLORES.ALERTA);
      return;
    }

    if (cmd === '!npcs') {
      listaNPCsCache = obtenerNPCsCercanos(botActivoMC);
      if (listaNPCsCache.length === 0) {
        await logEmbed('🧍 Sin NPCs Cercanos', 'No se detectaron NPCs alrededor. Prueba con `!inv` y `!usar` por si usan brújula.', COLORES.ALERTA);
        return;
      }
      const texto = listaNPCsCache
        .slice(0, 15)
        .map((n, idx) => `**[${idx}]** ${n.nombre} _(${n.distancia}m)_`)
        .join('\n');
      await logEmbed('🧍 NPCs Detectados en el Lobby', `${texto}\n\n_Usa \`!npc <num>\` para caminar y tocar uno._`, COLORES.INFO);
    } else if (cmd === '!npc') {
      const idx = parseInt(arg, 10);
      if (isNaN(idx) || !listaNPCsCache[idx]) {
        await logEmbed('⚠️ Número Inválido', 'Primero usa `!npcs` para ver la lista numerada.', COLORES.ALERTA);
        return;
      }
      await irYTocarNPC(botActivoMC, listaNPCsCache[idx]);
    } else if (cmd === '!say') {
      if (!arg) return;
      botActivoMC.chat(arg);
      await logEmbed('⌨️ Comando Enviado', `El bot escribió: \`${arg}\``, COLORES.EXITO);
    } else if (cmd === '!inv') {
      const items = [];
      for (let i = 0; i <= 8; i++) {
        const item = botActivoMC.inventory.slots[36 + i];
        const nombre = item ? limpiarTextoMC(item.customName || item.displayName || item.name) : 'Vacío';
        items.push(`**[${i}]** ${nombre}`);
      }
      await logEmbed('🎒 Barra Rápida (Hotbar)', items.join('\n'), COLORES.INFO);
    } else if (cmd === '!slot') {
      const num = parseInt(arg, 10);
      if (isNaN(num) || num < 0 || num > 8) return;
      botActivoMC.setQuickBarSlot(num);
      await logEmbed('🖐️ Slot Cambiado', `Mano puesta en casilla **${num}**`, COLORES.EXITO);
    } else if (cmd === '!usar') {
      botActivoMC.activateItem();
      await logEmbed('🖱️ Clic Derecho Ejecutado', 'Se usó el ítem de la mano.', COLORES.EXITO);
    } else if (cmd === '!click') {
      const slot = parseInt(arg, 10);
      if (isNaN(slot)) return;
      if (!botActivoMC.currentWindow) {
        await logEmbed('⚠️ Sin Menú Abierto', 'Primero usa `!usar` sobre una brújula para abrir un menú.', COLORES.ALERTA);
        return;
      }
      await botActivoMC.clickWindow(slot, 0, 0);
      await logEmbed('🖱️ Clic en Menú', `Clic ejecutado en la casilla **${slot}**`, COLORES.EXITO);
    } else if (cmd === '!chat') {
      espejoChatGeneral = arg.toLowerCase() === 'on';
      await logEmbed('👁️ Espejo de Chat Público', `Modo chat en vivo: **${espejoChatGeneral ? 'ACTIVADO' : 'DESACTIVADO'}**`, COLORES.INFO);
    } else if (cmd === '!next') {
      await logEmbed('⏭️ Saltando Servidor', `Forzando salida de **${serverActualNombre}**...`, COLORES.ALERTA);
      if (forzarSaltoServer) forzarSaltoServer();
    }
  });

  dcClient.login(process.env.DISCORD_TOKEN).catch((err) => {
    console.error('Error iniciando bot de Discord:', err.message);
  });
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

// --- CEREBRO IA CON RESPALDO ---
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
    await logEmbed('⚠️ IA Respaldo', 'Gemini Flash ocupado, cambiando a **Flash-Lite**...', COLORES.ALERTA);
  }

  try {
    const resLite = await ai.models.generateContent({
      model: 'gemini-2.5-flash-lite',
      contents: instrucciones
    });
    return resLite.text.trim();
  } catch (_) {
    await logEmbed('⚠️ IA Offline', 'APIs sin respuesta, usando respuesta local.', COLORES.ALERTA);
  }

  if (idioma === 'en') {
    return historial.length <= 2 ? 'bet bro, drop ur discord so we can vc or play' : '[CAPTURADO] alright bro got it, adding u soon';
  }
  return historial.length <= 2 ? 'va bro, pasa tu ds y te agrego para coordinar' : '[CAPTURADO] listo bro ya te mando soli en un toque';
}
// --- SESIÓN EN UN SERVIDOR ---
function ejecutarEnServidor(serverConfig) {
  return new Promise(async (resolve) => {
    serverActualNombre = serverConfig.host;
    controlManualActivo = false;

    await logEmbed(
      '🌐 Conectando a Servidor',
      `Intentando entrar a **${serverConfig.host}**`,
      COLORES.INFO,
      [
        { name: 'Versión', value: `\`${serverConfig.version}\``, inline: true },
        { name: 'Idioma', value: `\`${serverConfig.lang.toUpperCase()}\``, inline: true }
      ]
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

    if (bot.pvp && bot.pvp.meleeAttackRate) {
      bot.pvp.meleeAttackRate.max = 12;
    }
    if (bot.pvp) {
      bot.pvp.viewDistance = 8;
    }

    let objetivoActual = null;
    let historialPrivado = [];
    let activo = true;
    let entroAlMundo = false;
    let terminado = false;
    let modoCombate = { activo: false, rival: null, corazonesLimite: 0, soloPuno: false };
    let mensajesIniciales = [];
    let capturandoInicial = true;
    let timerRotacion = null;
    let autoNavegandoMenu = false;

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
        await logEmbed(
          '⏳ Tiempo de Conexión Agotado',
          `**${serverConfig.host}** no respondió en 15s (posible bloqueo de IP nube). Saltando al siguiente...`,
          COLORES.ALERTA
        );
        finalizarSesion();
      }
    }, 15000);

    bot.once('spawn', async () => {
      if (terminado) return;
      entroAlMundo = true;
      clearTimeout(timerConexion);

      const minutos = parseInt(process.env.MINUTOS_POR_SERVER || '10', 10);
      timerRotacion = setTimeout(async () => {
        await logEmbed('⏱️ Rotación de Servidor', `Tiempo cumplido (${minutos} min) en **${serverConfig.host}**. Saltando al siguiente...`, COLORES.INFO);
        finalizarSesion();
      }, minutos * 60 * 1000);

      bot.pathfinder.setMovements(new Movements(bot));

      // Pequeño movimiento inicial para pasar filtros antibot de gravedad/posición
      await delay(1000);
      bot.setControlState('forward', true);
      bot.setControlState('jump', true);
      await delay(900);
      bot.setControlState('forward', false);
      bot.setControlState('jump', false);

      await delay(2000);
      bot.chat(`/register ${process.env.MC_PASSWORD} ${process.env.MC_PASSWORD}`);
      await delay(1500);
      bot.chat(`/login ${process.env.MC_PASSWORD}`);
      await delay(3500);

      // Ejecutar navegación según servers.txt (brujula, npc:nombre o /comando)
      if (serverConfig.comando) {
        const cmdLower = serverConfig.comando.toLowerCase();
        if (cmdLower === 'brujula') {
          autoNavegandoMenu = true;
          const usoOk = await usarBrujulaAutomatica(bot);
          if (!usoOk) {
            await logEmbed('⚠️ Sin Brújula', 'No se encontró brújula en la hotbar. Usa `!npcs` para ver personajes en el lobby.', COLORES.ALERTA);
          }
          await delay(4000);
          autoNavegandoMenu = false;
        } else if (cmdLower.startsWith('npc:')) {
          const filtro = cmdLower.replace('npc:', '').trim();
          const npcs = obtenerNPCsCercanos(bot);
          const objetivoNPC = npcs.find((n) => n.nombre.toLowerCase().includes(filtro) || n.nombre.toLowerCase().includes('pvp'));
          if (objetivoNPC) {
            await irYTocarNPC(bot, objetivoNPC);
            await delay(4000);
          } else {
            await logEmbed('⚠️ NPC no encontrado', `No se vio NPC de "${filtro}". Usa \`!npcs\` para ver la lista manual.`, COLORES.ALERTA);
          }
        } else {
          bot.chat(serverConfig.comando);
          await delay(4500);
        }
      }

      capturandoInicial = false;
      const logChatLobby = mensajesIniciales.length > 0
        ? mensajesIniciales.slice(-6).join('\n')
        : 'Sin mensajes del servidor al entrar';

      await logEmbed(
        `✅ Dentro de ${serverConfig.host}`,
        `Modo de entrada: \`${serverConfig.comando || 'ninguno'}\` (Usa \`!npcs\` o \`!inv\` si sigue en lobby)`,
        COLORES.EXITO,
        [{ name: '📜 Chat inicial del servidor', value: `\`\`\`${logChatLobby.slice(0, 900)}\`\`\`` }]
      );

      bucleBusqueda();
      bucleAntiAFK();
    });

    // Detector de menús abiertos (brújulas / selectores de lobby)
    bot.on('windowOpen', async (window) => {
      const titulo = limpiarTextoMC(window.title);
      const opciones = [];
      let slotElegido = -1;

      for (let i = 0; i < Math.min(window.slots.length, 54); i++) {
        const item = window.slots[i];
        if (item) {
          const nombre = limpiarTextoMC(item.customName || item.displayName || item.name);
          opciones.push(`\`[${i}]\` ${nombre}`);

          const low = nombre.toLowerCase();
          if (slotElegido === -1 && (low.includes('practice') || low.includes('pvp') || low.includes('duel') || low.includes('arena') || low.includes('lobby #1') || low.includes('sala 1'))) {
            slotElegido = i;
          }
        }
      }

      await logEmbed(
        `📦 Menú Abierto: ${titulo}`,
        opciones.length > 0 ? opciones.slice(0, 18).join('\n') : 'Menú vacío',
        COLORES.INFO
      );

      // Si está en modo brújula automática, clica la modalidad o sub-lobby automáticamente
      if (autoNavegandoMenu && slotElegido !== -1) {
        await delay(1000);
        try {
          await bot.clickWindow(slotElegido, 0, 0);
          await logEmbed('🖱️ Selección Automática', `Clic automático en casilla **[${slotElegido}]**`, COLORES.EXITO);
        } catch (_) {}
      }
    });

    async function bucleBusqueda() {
      let primerEscaneo = true;

      while (activo) {
        if (!objetivoActual && !modoCombate.activo) {
          const candidatos = Object.keys(bot.players).filter(
            (n) => n !== bot.username && !contactadosGlobal.has(n) && !n.startsWith('CIT-')
          );

          if (primerEscaneo) {
            primerEscaneo = false;
            await logEmbed(
              '🔎 Escaneando Sala',
              `Detectados **${candidatos.length}** jugadores nuevos en **${serverConfig.host}**. Filtrando cuentas Premium...`,
              COLORES.INFO
            );
          }

          if (candidatos.length === 0) {
            if (!controlManualActivo) {
              await logEmbed(
                '🏜️ Sala Vacía',
                `No hay jugadores disponibles en **${serverConfig.host}**. Saltando en 20s (escribe \`!npcs\` o \`!inv\` para cancelar el salto y moverlo)...`,
                COLORES.ALERTA
              );
              await delay(20000);
              if (activo && !objetivoActual && !controlManualActivo) {
                const nuevos = Object.keys(bot.players).filter((n) => n !== bot.username && !contactadosGlobal.has(n));
                if (nuevos.length === 0) {
                  finalizarSesion();
                  return;
                }
              }
            }
            await delay(10000);
            continue;
          }

          let descartadosEnRonda = 0;

          for (const candidato of candidatos) {
            if (!activo) break;
            contactadosGlobal.add(candidato);

            const premium = await esCuentaPremium(candidato);
            if (!premium) {
              descartadosEnRonda++;
              await delay(400);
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
              `Iniciando conversación privada con **${candidato}**`,
              COLORES.CHAT,
              [{ name: '📤 Bot envió', value: `\`${msgInicial}\`` }]
            );

            setTimeout(async () => {
              if (activo && objetivoActual === candidato && historialPrivado.length === 1 && !modoCombate.activo) {
                await logEmbed('💤 Sin Respuesta', `**${candidato}** no contestó en 45s. Buscando otro jugador...`, COLORES.ALERTA);
                objetivoActual = null;
              }
            }, 45000);

            break;
          }

          if (!objetivoActual && descartadosEnRonda > 0 && !controlManualActivo) {
            await logEmbed(
              '📊 Sala Sin Cuentas Premium',
              `Se revisaron **${descartadosEnRonda}** jugadores y ninguno era Premium. Saltando al siguiente servidor en 20s...`,
              COLORES.ALERTA
            );
            await delay(20000);
            if (activo && !objetivoActual && !controlManualActivo) {
              finalizarSesion();
              return;
            }
          }
        }
        await delay(10000);
      }
    }

    async function iniciarDueloChill(rivalNick, soloPuno, corazonesLimite) {
      await logEmbed(
        '⚔️ Duelo Chill Iniciado',
        `Peleando contra **${rivalNick}**`,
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
          await logEmbed('🛑 Parada Automática PvP', `Se detuvo el combate a **${corazonesLimite} corazones** contra **${rivalNick}**.`, COLORES.PVP);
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

      if (capturandoInicial) {
        mensajesIniciales.push(limpio);
        return;
      }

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
        await logEmbed('🏁 Duelo Finalizado', `Enviando mensaje post-pelea a **${objetivoActual}**`, COLORES.PVP, [{ name: '📤 Bot', value: `\`${msgPost}\`` }]);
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
      await logEmbed('🚫 Expulsado del Servidor', `**Host:** \`${serverConfig.host}\`\n**Motivo:**\n\`\`\`${motivoLimpio}\`\`\``, COLORES.ERROR);
      finalizarSesion();
    });

    bot.on('error', async (err) => {
      await logEmbed('💥 Error de Conexión', `**Host:** \`${serverConfig.host}\`\n**Detalle:** \`${err.message}\``, COLORES.ERROR);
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
  await logEmbed('🚀 Agente Reclutador Iniciado', 'Leyendo lista de servidores y comenzando búsqueda...', COLORES.EXITO);
  while (true) {
    const listaServidores = cargarServidores();
    for (const server of listaServidores) {
      await ejecutarEnServidor(server);
      await delay(5000);
    }
    await logEmbed('🔄 Ronda Completada', 'Se recorrieron todos los servidores. Reiniciando ciclo...', COLORES.INFO);
  }
}

iniciarAgente();
