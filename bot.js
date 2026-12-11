require('dotenv').config();
const fs = require('fs');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const pvp = require('mineflayer-pvp').plugin;
const { mineflayer: mineflayerViewer } = require('prismarine-viewer');
const { GoogleGenAI } = require('@google/genai');
const {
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
} = require('./discordUI');

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const delay = (ms) => new Promise((res) => setTimeout(res, ms));

const cachePremium = new Map();
const contactadosGlobal = new Set();

let botActivoMC = null;
let forzarSaltoServer = null;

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

  return `${nombre}${loreTexto}`.slice(0, 85);
}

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

function analizarConcienciaBot(bot) {
  const hotbar = [];
  let slotSelector = -1;
  let tieneEquipoJuego = false;

  for (let i = 0; i <= 8; i++) {
    const item = bot.inventory.slots[36 + i];
    const desc = extraerNombreItem(item);
    if (desc) {
      hotbar.push(`[Slot ${i}] ${desc}`);
      const low = desc.toLowerCase();
      const itemName = (item.name || '').toLowerCase();

      if (
        slotSelector === -1 &&
        (itemName.includes('compass') ||
          low.includes('menú') ||
          low.includes('menu') ||
          low.includes('modalidad') ||
          low.includes('servidor') ||
          low.includes('selector') ||
          low.includes('juegos') ||
          low.includes('games'))
      ) {
        slotSelector = i;
      }

      if (
        itemName.includes('sword') ||
        itemName.includes('pickaxe') ||
        itemName.includes('axe') ||
        itemName.includes('bow') ||
        itemName.includes('bread') ||
        itemName.includes('apple') ||
        low.includes('espada') ||
        low.includes('kit') ||
        low.includes('proteccion')
      ) {
        tieneEquipoJuego = true;
      }
    }
  }

  let menuAbierto = 'Ninguno';
  let hayMenu = false;
  let casillasMenu = [];

  if (bot.currentWindow) {
    hayMenu = true;
    const titulo = limpiarTextoMC(bot.currentWindow.title) || 'Menú';
    const opciones = [];
    const limiteSlots = Math.max(0, bot.currentWindow.slots.length - 36);
    for (let i = 0; i < limiteSlots; i++) {
      const desc = extraerNombreItem(bot.currentWindow.slots[i]);
      if (desc) {
        opciones.push(`[Casilla ${i}] ${desc}`);
        casillasMenu.push({ slot: i, texto: desc });
      }
    }
    menuAbierto = `Ventana "${titulo}": ${opciones.length > 0 ? opciones.join(', ') : 'Vacía'}`;
  }

  const npcs = obtenerNPCsCercanos(bot)
    .slice(0, 10)
    .map((n, idx) => `[NPC ${idx}] ${n.nombre} (${n.distancia}m)`);

  const jugadores = Object.keys(bot.players).filter((n) => n !== bot.username && !n.startsWith('CIT-'));

  let estadoSituacional = 'EN_MODALIDAD_JUGANDO';
  if (hayMenu) {
    estadoSituacional = 'MENU_ABIERTO_ESPERANDO_CLIC';
  } else if (slotSelector !== -1 && !tieneEquipoJuego) {
    estadoSituacional = 'EN_LOBBY_CON_BRUJULA';
  } else if (npcs.length > 0 && !tieneEquipoJuego && jugadores.length <= 2) {
    estadoSituacional = 'EN_LOBBY_CON_NPCS';
  }

  return {
    estadoSituacional,
    slotSelector,
    hayMenu,
    casillasMenu,
    hotbar: hotbar.length > 0 ? hotbar.join(', ') : 'Vacía',
    menuAbierto,
    npcs: npcs.length > 0 ? npcs.join(', ') : 'Ninguno',
    jugadoresCount: jugadores.length
  };
}
async function pedirDecisionConscienteIA(serverHost, conciencia, historialPasos) {
  if (conciencia.estadoSituacional === 'EN_MODALIDAD_JUGANDO') {
    return 'LISTO';
  }

  const prompt = `Eres el módulo de visión de un bot de Minecraft en "${serverHost}".
Estado detectado por el sistema: ${conciencia.estadoSituacional}
Hotbar actual: ${conciencia.hotbar}
Menú abierto en pantalla: ${conciencia.menuAbierto}
NPCs cercanos: ${conciencia.npcs}
Pasos anteriores: ${historialPasos.length > 0 ? historialPasos.join(' -> ') : 'Ninguno'}

Indicaciones exactas que debes seguir según lo que ves:
- Si el estado es MENU_ABIERTO_ESPERANDO_CLIC: observa las casillas del menú y elige la mejor modalidad con gente (Practice, PvP, SkyWars, Survival, BoxPvP, Skyblock) o el primer Lobby disponible. Responde CLICK_MENU:<numero> (nunca repitas una casilla ya usada).
- Si el estado es EN_LOBBY_CON_BRUJULA: responde exactamente USAR_SLOT:${conciencia.slotSelector} para abrir el selector.
- Si el estado es EN_LOBBY_CON_NPCS: observa los NPCs y elige el que lleve a jugar (Survival, PvP, Practice, Modalidades). Responde TOCAR_NPC:<numero>.
- Si no hay ninguna opción válida para avanzar, responde LISTO.

Responde ÚNICAMENTE con una línea exacta (ej. CLICK_MENU:20 o USAR_SLOT:4 o TOCAR_NPC:0 o LISTO):`;

  try {
    const res = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt
    });
    return res.text.trim().split('\n')[0].trim();
  } catch (_) {
    try {
      const resLite = await ai.models.generateContent({
        model: 'gemini-2.5-flash-lite',
        contents: prompt
      });
      return resLite.text.trim().split('\n')[0].trim();
    } catch (_) {
      return conciencia.slotSelector !== -1 ? `USAR_SLOT:${conciencia.slotSelector}` : 'LISTO';
    }
  }
}

async function irYTocarNPC(bot, npcObj) {
  try {
    const goal = new goals.GoalNear(npcObj.entity.position.x, npcObj.entity.position.y, npcObj.entity.position.z, 2);
    bot.pathfinder.setGoal(goal);
    for (let i = 0; i < 10; i++) {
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

async function pensarRespuesta(nickObjetivo, historial, idioma) {
  const instrucciones = idioma === 'en'
    ? `You are a normal, friendly Minecraft player looking for someone to play together and add on Discord. You are DMing (/msg) ${nickObjetivo}.
Chat history:
${historial.join('\n')}

Rules:
1. Write like a real normal gamer: lowercase, short (max 10 words), casual ("yo", "bro", "gg", "bet", "sure"). NEVER use the word "chill" and NEVER mention tournaments or send links.
2. Build quick rapport first (ask if they play solo, if they do pvp, or how the server is) before asking for their Discord.
3. If they want to 1v1 or play first (e.g. "1v1", "fist only", "to 5 hearts"), accept naturally and add AT THE END: [DUELO:puño=true/false:corazones=NUMBER] (0 if no heart limit).
4. Once they reply friendly (after 1 or 2 messages), ask casually for their Discord ("drop ur discord so i can add u to play").
5. When they give their Discord username, start with [CAPTURADO] + short bye (e.g. "[CAPTURADO] bet bro adding u rn").
6. If they say no/not interested, start with [DESCARTAR] + short bye.`
    : `Eres un jugador normal y buena onda de Minecraft buscando gente para jugar juntos y agregar en Discord. Hablas por /msg con ${nickObjetivo}.
Historial de charla:
${historial.join('\n')}

Reglas:
1. Habla como un jugador joven normal: minúsculas, corto (máximo 10 palabras), sin signos ¿ ¡, natural ("ey", "bro", "va", "dale", "gg", "xd"). NUNCA uses la palabra "chill" y NUNCA menciones torneos ni mandes links para no asustar a la gente.
2. Primero haz plática natural (pregúntale si juega solo, si le da al pvp o qué tal el server) antes de pedirle el Discord de golpe.
3. Si quiere echar un 1v1 primero (ej. "dale 1v1", "a puño", "hasta 5 corazones"), acepta natural y añade AL FINAL: [DUELO:puño=true/false:corazones=NUMERO] (usa 0 si no puso límite).
4. Cuando responda buena onda (en el 2do o 3er mensaje), pídele su Discord de forma relajada ("pasa tu ds y te agrego para jugar").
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
        return historial.length <= 2 ? 'bet bro, drop ur discord so we can play together' : '[CAPTURADO] alright bro got it, adding u soon';
      }
      return historial.length <= 2 ? 'va bro, pasa tu ds y te agrego para jugar' : '[CAPTURADO] listo bro ya te mando soli en un toque';
    }
  }
}
function ejecutarEnServidor(serverConfig) {
  return new Promise(async (resolve) => {
    estadoChatGlobal.servidor = serverConfig.host;
    estadoChatGlobal.lineasPublicas = [`--- Conectado a ${serverConfig.host} ---`];
    programarEdicionGlobal();

    await actualizarEmbedProceso({
      servidor: serverConfig.host,
      fase: '🌐 Conectando...',
      detalle: `Intentando entrar en versión \`${serverConfig.version}\` (${serverConfig.lang.toUpperCase()})`,
      lecturaEntorno: 'Esperando entrar al servidor...',
      jugadoresSala: 0,
      premiumsVistos: 0,
      color: COLORES.INFO
    });

    const bot = mineflayer.createBot({
      host: serverConfig.host,
      username: process.env.MC_USERNAME || 'zNoxus_',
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

    const enviarChatConRegistro = (texto) => {
      const miNick = bot.username || process.env.MC_USERNAME || 'zNoxus_';
      bot.chat(texto);
      if (texto.startsWith('/login') || texto.startsWith('/register')) {
        agregarLineaChatGlobal(`[Yo • ${miNick}]: /login ********`);
      } else {
        agregarLineaChatGlobal(`[Yo • ${miNick}]: ${texto}`);
      }
    };

    const finalizarSesion = () => {
      if (terminado) return;
      terminado = true;
      activo = false;
      botActivoMC = null;
      forzarSaltoServer = null;
      clearTimeout(timerConexion);
      if (timerRotacion) clearTimeout(timerRotacion);
      try { if (bot.viewer) bot.viewer.close(); } catch (_) {}
      try { bot.end(); } catch (_) {}
      resolve();
    };

    forzarSaltoServer = finalizarSesion;

    const timerConexion = setTimeout(() => {
      if (!entroAlMundo && !terminado) {
        registrarEventoServidor(`Timeout 15s en ${serverConfig.host}`);
        finalizarSesion();
      }
    }, 15000);

    bot.once('spawn', async () => {
      if (terminado) return;
      entroAlMundo = true;
      clearTimeout(timerConexion);

      // Iniciar vista 3D en vivo en el navegador usando el puerto de Railway
      try {
        const puertoWeb = parseInt(process.env.PORT || '8080', 10);
        mineflayerViewer(bot, { port: puertoWeb, firstPerson: true });
        console.log(`Vista 3D activa en el puerto ${puertoWeb}`);
      } catch (err) {
        console.error('No se pudo abrir vista 3D:', err.message);
      }

      const minutos = parseInt(process.env.MINUTOS_POR_SERVER || '10', 10);
      timerRotacion = setTimeout(() => {
        registrarEventoServidor(`Tiempo cumplido (${minutos}m) en ${serverConfig.host}`);
        finalizarSesion();
      }, minutos * 60 * 1000);

      bot.pathfinder.setMovements(new Movements(bot));

      await actualizarEmbedProceso({
        fase: '🔐 Autenticando en Lobby',
        detalle: 'Moviéndose y enviando `/register` y `/login`...',
        color: COLORES.INFO
      });

      await delay(1000);
      bot.setControlState('forward', true);
      bot.setControlState('jump', true);
      await delay(900);
      bot.setControlState('forward', false);
      bot.setControlState('jump', false);

      await delay(1500);
      enviarChatConRegistro(`/register ${process.env.MC_PASSWORD} ${process.env.MC_PASSWORD}`);
      await delay(1500);
      enviarChatConRegistro(`/login ${process.env.MC_PASSWORD}`);
      await delay(2500);

      const historialNavegacion = [];
      for (let paso = 1; paso <= 5; paso++) {
        if (!activo) return;
        const conciencia = analizarConcienciaBot(bot);
        const lecturaResumen = `Estado: ${conciencia.estadoSituacional}\nHotbar: ${conciencia.hotbar}\nMenú: ${conciencia.menuAbierto}\nNPCs: ${conciencia.npcs}`;

        if (conciencia.estadoSituacional === 'EN_MODALIDAD_JUGANDO') {
          await actualizarEmbedProceso({
            fase: '✅ Dentro de la Modalidad',
            detalle: 'El bot detectó equipo/sala activa y empieza a buscar jugadores.',
            lecturaEntorno: lecturaResumen,
            jugadoresSala: conciencia.jugadoresCount,
            color: COLORES.EXITO
          });
          break;
        }

        await actualizarEmbedProceso({
          fase: `🧠 Conciencia Activa (Paso ${paso}/5)`,
          detalle: `Situación: **${conciencia.estadoSituacional}**. Consultando acción...`,
          lecturaEntorno: lecturaResumen,
          jugadoresSala: conciencia.jugadoresCount,
          color: COLORES.INFO
        });

        const decision = await pedirDecisionConscienteIA(serverConfig.host, conciencia, historialNavegacion);
        historialNavegacion.push(decision);

        await actualizarEmbedProceso({
          fase: `⚡ Ejecutando Orden (${paso}/5)`,
          detalle: `Acción: \`${decision}\``,
          lecturaEntorno: lecturaResumen,
          color: COLORES.EXITO
        });

        if (decision === 'LISTO') {
          break;
        } else if (decision.startsWith('USAR_SLOT:')) {
          const slot = parseInt(decision.split(':')[1], 10);
          if (!isNaN(slot) && slot >= 0 && slot <= 8) {
            bot.setQuickBarSlot(slot);
            await delay(400);
            bot.activateItem();
            await delay(2200);
          }
        } else if (decision.startsWith('CLICK_MENU:')) {
          const casilla = parseInt(decision.split(':')[1], 10);
          if (!isNaN(casilla) && bot.currentWindow) {
            try { await bot.clickWindow(casilla, 0, 0); } catch (_) {}
            await delay(3000);
          }
        } else if (decision.startsWith('TOCAR_NPC:')) {
          const idx = parseInt(decision.split(':')[1], 10);
          const npcs = obtenerNPCsCercanos(bot);
          if (!isNaN(idx) && npcs[idx]) {
            await irYTocarNPC(bot, npcs[idx]);
            await delay(2500);
          }
        } else if (decision.startsWith('COMANDO:')) {
          const cmd = decision.replace('COMANDO:', '').trim();
          if (cmd.startsWith('/')) {
            enviarChatConRegistro(cmd);
            await delay(2500);
          }
        }
      }

      bucleBusqueda();
      bucleAntiAFK();
    });

    async function bucleBusqueda() {
      let premiumsEnSala = 0;
      let rondasSinGente = 0;

      while (activo) {
        if (!objetivoActual && !modoCombate.activo) {
          const candidatos = Object.keys(bot.players).filter(
            (n) => n !== bot.username && !contactadosGlobal.has(n) && !n.startsWith('CIT-')
          );

          const concienciaAhora = analizarConcienciaBot(bot);
          await actualizarEmbedProceso({
            fase: '🔎 Escaneando Jugadores en Sala',
            detalle: `Revisando **${candidatos.length}** jugadores nuevos en busca de cuentas Premium...`,
            lecturaEntorno: `Estado: ${concienciaAhora.estadoSituacional}\nHotbar: ${concienciaAhora.hotbar}`,
            jugadoresSala: candidatos.length,
            premiumsVistos: premiumsEnSala,
            color: COLORES.INFO
          });

          if (candidatos.length === 0) {
            rondasSinGente++;
            if (rondasSinGente >= 2) {
              registrarEventoServidor(`Sala vacía en ${serverConfig.host}, rotando...`);
              finalizarSesion();
              return;
            }
            await delay(10000);
            continue;
          }

          rondasSinGente = 0;

          for (const candidato of candidatos) {
            if (!activo) break;
            contactadosGlobal.add(candidato);

            const premium = await esCuentaPremium(candidato);
            if (!premium) {
              await delay(250);
              continue;
            }

            premiumsEnSala++;
            objetivoActual = candidato;
            historialPrivado = [];

            const saludosES = [
              `ey ${candidato}, andas jugando solo o tienes equipo?`,
              `ey ${candidato}, llevas rato jugando en este server?`,
              `ey bro, le sabes al pvp o andas de tranquis?`
            ];
            const saludosEN = [
              `yo ${candidato}, u playing solo rn?`,
              `yo ${candidato}, u been playing on here long?`,
              `yo bro, u down to play together sometime?`
            ];
            const listaSaludos = serverConfig.lang === 'en' ? saludosEN : saludosES;
            const msgInicial = listaSaludos[Math.floor(Math.random() * listaSaludos.length)];

            enviarChatConRegistro(`/msg ${candidato} ${msgInicial}`);
            historialPrivado.push(`[Yo • ${bot.username}]: ${msgInicial}`);

            await actualizarEmbedProceso({
              fase: '💬 Conversación Activa',
              detalle: `Chateando en privado con el jugador Premium **${candidato}**`,
              jugadoresSala: candidatos.length,
              premiumsVistos: premiumsEnSala,
              color: COLORES.CHAT
            });

            await actualizarEmbedChat({
              servidor: serverConfig.host,
              jugadorObjetivo: `💎 ${candidato}`,
              lineasChat: [...historialPrivado]
            });

            setTimeout(async () => {
              if (activo && objetivoActual === candidato && historialPrivado.length === 1 && !modoCombate.activo) {
                historialPrivado.push(`💤 ${candidato} no respondió en 45s. Pasando al siguiente...`);
                await actualizarEmbedChat({ lineasChat: [...historialPrivado] });
                objetivoActual = null;
              }
            }, 45000);

            break;
          }

          if (!objetivoActual) {
            registrarEventoServidor(`Sin nuevos Premium en ${serverConfig.host}, rotando...`);
            await delay(4000);
            finalizarSesion();
            return;
          }
        }
        await delay(10000);
      }
    }

    async function iniciarDueloChill(rivalNick, soloPuno, corazonesLimite) {
      await actualizarEmbedProceso({
        fase: '⚔️ Duelo en Curso',
        detalle: `Peleando con **${rivalNick}** (${soloPuno ? 'Solo Puño' : 'Normal'}${corazonesLimite ? ` • Límite ${corazonesLimite} ❤️` : ''})`,
        color: COLORES.PVP
      });

      modoCombate = { activo: true, rival: rivalNick, corazonesLimite, soloPuno };
      enviarChatConRegistro(`/duel ${rivalNick}`);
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
          enviarChatConRegistro(`/msg ${rivalNick} ${msgParada}`);
          historialPrivado.push(`[Yo • ${bot.username}]: ${msgParada}`);
          await actualizarEmbedChat({ lineasChat: [...historialPrivado] });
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

      const miNick = bot.username || process.env.MC_USERNAME || 'zNoxus_';

      if (limpio.includes(miNick) && (limpio.includes(':') || limpio.includes('>') || limpio.includes('»'))) {
        return;
      } else if (limpio.includes(':') || limpio.includes('»') || limpio.includes('>')) {
        agregarLineaChatGlobal(`💬 ${limpio}`);
      } else {
        agregarLineaChatGlobal(`⚙️ [Sistema] ${limpio}`);
      }

      if (!objetivoActual || !activo) return;

      const esDeObjetivo =
        limpio.includes(objetivoActual) &&
        (limpio.includes('->') || limpio.includes('te susurra') || limpio.includes('whispers') || limpio.includes('msg'));

      if (!esDeObjetivo) return;

      historialPrivado.push(`[De ${objetivoActual}]: ${limpio}`);
      await actualizarEmbedChat({ lineasChat: [...historialPrivado] });

      await delay(2500 + Math.random() * 2500);

      const respuesta = await pensarRespuesta(objetivoActual, historialPrivado, serverConfig.lang);

      const matchDuelo = respuesta.match(/\[DUELO:puño=(true|false):corazones=(\d+)\]/);
      if (matchDuelo) {
        const textoLimpio = respuesta.replace(matchDuelo[0], '').trim();
        enviarChatConRegistro(`/msg ${objetivoActual} ${textoLimpio}`);
        historialPrivado.push(`[Yo • ${miNick}]: ${textoLimpio}`);
        await actualizarEmbedChat({ lineasChat: [...historialPrivado] });
        iniciarDueloChill(objetivoActual, matchDuelo[1] === 'true', parseInt(matchDuelo[2], 10));
        return;
      }

      if (respuesta.startsWith('[CAPTURADO]')) {
        const textoFinal = respuesta.replace('[CAPTURADO]', '').trim();
        enviarChatConRegistro(`/msg ${objetivoActual} ${textoFinal}`);
        historialPrivado.push(`[Yo • ${miNick}]: ${textoFinal}`);
        historialPrivado.push(`🎯 ¡DISCORD CAPTURADO DE ${objetivoActual}!`);
        await actualizarEmbedChat({ lineasChat: [...historialPrivado] });
        await notificarCapturado(serverConfig.host, objetivoActual, limpio);
        objetivoActual = null;
        modoCombate.activo = false;
      } else if (respuesta.startsWith('[DESCARTAR]')) {
        const textoFinal = respuesta.replace('[DESCARTAR]', '').trim();
        enviarChatConRegistro(`/msg ${objetivoActual} ${textoFinal}`);
        historialPrivado.push(`[Yo • ${miNick}]: ${textoFinal}`);
        historialPrivado.push(`❌ ${objetivoActual} descartado.`);
        await actualizarEmbedChat({ lineasChat: [...historialPrivado] });
        objetivoActual = null;
        modoCombate.activo = false;
      } else {
        enviarChatConRegistro(`/msg ${objetivoActual} ${respuesta}`);
        historialPrivado.push(`[Yo • ${miNick}]: ${respuesta}`);
        await actualizarEmbedChat({ lineasChat: [...historialPrivado] });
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
        enviarChatConRegistro(`/msg ${objetivoActual} ${msgPost}`);
        historialPrivado.push(`[Yo • ${bot.username}]: ${msgPost}`);
        await actualizarEmbedChat({ lineasChat: [...historialPrivado] });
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

    bot.on('kicked', (reason) => {
      const motivoLimpio = limpiarTextoMC(reason);
      registrarEventoServidor(`Expulsado de ${serverConfig.host}: ${motivoLimpio.slice(0, 60)}`);
      finalizarSesion();
    });

    bot.on('error', (err) => {
      registrarEventoServidor(`Error en ${serverConfig.host}: ${err.message.slice(0, 50)}`);
      finalizarSesion();
    });
  });
}

process.on('uncaughtException', (err) => {
  console.error('Error no capturado:', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('Promesa rechazada:', reason);
});

async function iniciarAgente() {
  await iniciarDiscordBot(() => botActivoMC, () => forzarSaltoServer);
  while (true) {
    const listaServidores = cargarServidores();
    for (const server of listaServidores) {
      await ejecutarEnServidor(server);
      await delay(3500);
    }
    registrarEventoServidor('Ronda completa, reiniciando lista...');
  }
}

iniciarAgente();
