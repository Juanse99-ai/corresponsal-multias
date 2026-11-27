// Puente del corresponsal (plugin de OpenClaw).
//
// Qué hace, sin IA de por medio:
// 1. Cada foto que el dueño manda en el grupo Corresponsal se reenvía a la App
//    Corresponsal (/api/agente/comprobante). La app la lee y decide: lo seguro
//    queda como consignación del Sr. Luis; lo dudoso, pendiente con aviso.
//    Las fotos que manda el Sr. Luis (config.luis) van con su texto ("21.8
//    palos") a /api/agente/compensacion: son compensaciones.
//    Las fotos de las operadoras (config.operadoras) van igual que las del dueño.
// 2. Ningún mensaje de ese grupo llega al agente (before_dispatch lo reclama).
// 3. Ningún envío hacia ese grupo sale (message_sending y reply_payload_sending
//    lo cancelan). En el grupo hay clientes: el agente nunca habla ahí.
//
// Configuración en ~/.openclaw/openclaw.json, plugins.entries.corresponsal-puente.config:
//   grupo, dueno, operadoras, luis, url, urlCompensacion, token, diagnostico
//   (ver openclaw.plugin.json y README.md).
import { appendFile, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const soloDigitos = (s) => String(s ?? "").replace(/\D/g, "");

const IMAGEN = /^image\/(jpeg|png|webp|gif)$/;

function tipoDeFoto(m) {
  const t = String(m?.contentType ?? "").toLowerCase().split(";")[0].trim();
  if (IMAGEN.test(t)) return t;
  if (m?.kind === "image") {
    const ruta = String(m.path ?? "").toLowerCase();
    if (ruta.endsWith(".png")) return "image/png";
    if (ruta.endsWith(".webp")) return "image/webp";
    return "image/jpeg";
  }
  return null;
}

/** Hora del mensaje en milisegundos (algunos canales la dan en segundos). */
function enMs(t) {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n;
}

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Bandeja de mensajes para las operadoras (12 nov 2026): el puente anota aquí
 * cómo quedó cada foto que mandó una operadora y `operadoras.js` (una tarea de
 * OpenClaw) se los manda por WhatsApp. El puente no escribe directo: así el
 * envío pasa por la misma vía probada del resumen.
 */
export function rutaBandeja() {
  return join(process.env.OPENCLAW_HOME ?? join(homedir(), ".openclaw"), "corresponsal-operadoras.jsonl");
}

/**
 * Diario del grupo (19 nov 2026, lo pidió el dueño): el puente anota aquí cada
 * mensaje del dueño, las operadoras y el Sr. Luis (fotos con su resultado y
 * textos) y `grupo.js` arma con eso el resumen del día. Nada de los clientes
 * del grupo se anota.
 */
export function rutaDiario() {
  return join(process.env.OPENCLAW_HOME ?? join(homedir(), ".openclaw"), "corresponsal-grupo.jsonl");
}

/** Quién mandó el mensaje, como se lee en el resumen. */
export function nombreDe({ deLuis, operadora }, nombres) {
  if (deLuis) return "Sr. Luis";
  if (!operadora) return "Tú";
  const n = nombres && typeof nombres === "object" ? nombres[operadora.slice(-4)] : null;
  return typeof n === "string" && n.trim() ? n.trim() : `Operadora …${operadora.slice(-4)}`;
}

const pesos = (n) => "$" + Math.round(Math.abs(Number(n) || 0)).toLocaleString("es-CO");

/** Hora (HH:MM) de un instante en Bogotá. */
export function horaBogota(ms) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Bogota",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
}

/**
 * Cuántas fotos del mensaje no se pudieron descargar (17 nov 2026: a una foto
 * de Lucy le falló la descarga en OpenClaw, "fetch failed", llegó como
 * "[whatsapp attachment unavailable]" sin archivo y el puente la saltó sin
 * decir nada). Cuenta las imágenes sin archivo, el mensaje aún sin descargar y
 * el aviso de adjunto no disponible.
 */
export function fotosSinDescargar(event) {
  const media = Array.isArray(event?.media) ? event.media : [];
  if (event?.mediaStagingPending) return Math.max(media.length, 1);
  const sinArchivo = media.filter((m) => tipoDeFoto(m) && !(typeof m?.path === "string" && m.path)).length;
  if (sinArchivo > 0) return sinArchivo;
  const texto = String(event?.content ?? event?.body ?? event?.text ?? "");
  const conArchivo = media.filter((m) => typeof m?.path === "string" && m.path).length;
  return /attachment unavailable/i.test(texto) && conArchivo === 0 ? 1 : 0;
}

/**
 * ¿Sigue puesto el reintento de descarga de fotos dentro de OpenClaw? (17 nov
 * 2026: OpenClaw baja cada foto una sola vez; se le agregó a mano un reintento
 * marcado "corresponsal-reintento" y una actualización lo borra.)
 * @param textos los archivos del módulo de WhatsApp que descargan fotos
 * @returns "puesto", "falta" o "desconocido" (no se encontró el módulo)
 */
export function estadoReintento(textos) {
  const descargan = textos.filter((t) => t.includes("downloadInboundMedia("));
  if (descargan.length === 0) return "desconocido";
  return descargan.every((t) => t.includes("corresponsal-reintento")) ? "puesto" : "falta";
}

/** Lee los archivos del módulo de WhatsApp de OpenClaw instalado. */
async function archivosWhatsApp(base) {
  const proyectos = join(base, "npm", "projects");
  const textos = [];
  for (const p of await readdir(proyectos).catch(() => [])) {
    if (!p.startsWith("openclaw-whatsapp")) continue;
    const dir = join(proyectos, p, "node_modules", "@openclaw", "whatsapp", "dist", ".setup");
    for (const f of await readdir(dir).catch(() => [])) {
      if (f.endsWith(".mjs")) textos.push(await readFile(join(dir, f), "utf8").catch(() => ""));
    }
  }
  return textos;
}

/** Lo que se le dice a la operadora según lo que respondió la app (null si nada). */
export function mensajeParaOperadora(cuerpo) {
  if (!cuerpo) return "Tu foto no llegó a la app. Súbela a mano.";
  // Una foto puede traer varias tirillas: la app manda todas en `consignaciones`
  // (27 nov 2026); las versiones de antes solo mandaban `consignacion`.
  const guardadas = Array.isArray(cuerpo.consignaciones)
    ? cuerpo.consignaciones
    : cuerpo.consignacion
      ? [cuerpo.consignacion]
      : [];
  const lista = guardadas
    .map((c) => `${pesos(c?.monto)}${typeof c?.hora === "string" && c.hora ? ` de las ${c.hora.slice(0, 5)}` : ""}`)
    .join(", ");
  if (cuerpo.resultado === "guardado") {
    return guardadas.length > 1
      ? `Consignaciones registradas: ${lista}. No hay que subirlas a mano.`
      : `Consignación registrada: ${lista || pesos(undefined)}. No hay que subirla a mano.`;
  }
  if (cuerpo.resultado === "revisar") {
    const motivo = String(cuerpo.motivo ?? "").replace(/\.$/, "");
    const yaEntro = guardadas.length > 0 ? `Registré ${lista}. ` : "";
    return `${yaEntro}Tu foto quedó por revisar${motivo ? ` (${motivo})` : ""}. No la mandes otra vez.`;
  }
  return null;
}

/**
 * Encabezado que OpenClaw le pone al mensaje cuando la foto llega sin texto:
 * "[WhatsApp 1203...@g.us +24h Thu 2026-11-12 09:27:45 GMT-5] Nombre (+599...):".
 * No lo escribió nadie y trae el nombre y el número: no va a la app.
 */
const ENCABEZADO = /^\s*\[WhatsApp\b[^\]]*\]\s*(?:[^:]{0,120}:)?/i;

/** El texto del mensaje sin las marcas de adjunto ("<media:image>") ni el encabezado que pone OpenClaw. */
export function textoDelMensaje(event) {
  const t = event?.content ?? event?.body ?? event?.text ?? "";
  return String(typeof t === "string" ? t : "")
    .replace(/<media:[^>]*>/gi, "")
    .replace(ENCABEZADO, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** La entrada de compensaciones, al lado de la de comprobantes. */
export function urlDeCompensacion(url) {
  return String(url ?? "").replace(/\/comprobante\/?$/, "/compensacion");
}

/** El remitente es ese número: compara los últimos 10 dígitos (o todos, si tiene menos). */
function esNumero(remitente, numero) {
  if (!numero) return false;
  return soloDigitos(remitente).endsWith(numero.slice(-10));
}

export const puente = {
  id: "corresponsal-puente",
  name: "Puente del corresponsal",
  description: "Reenvía las fotos del grupo Corresponsal a la App Corresponsal y bloquea cualquier mensaje al grupo.",
  register(api) {
    const cfg = api.pluginConfig ?? {};
    const log = api.logger ?? console;
    const grupo = String(cfg.grupo ?? "").trim();
    const dueno = soloDigitos(cfg.dueno);
    const luis = soloDigitos(cfg.luis);
    // Operadoras del punto: sus fotos son comprobantes, como las del dueño.
    // Un número incompleto coincidiría con cualquiera: se ignora.
    const operadoras = (Array.isArray(cfg.operadoras) ? cfg.operadoras : [])
      .map(soloDigitos)
      .filter((n) => n.length >= 10);
    const url = String(cfg.url ?? "").trim();
    const urlComp = String(cfg.urlCompensacion ?? "").trim() || urlDeCompensacion(url);
    const token = String(cfg.token ?? "").trim();
    const diagnostico = cfg.diagnostico === true;
    const nombres = cfg.nombres;

    if (!grupo) {
      log.error?.("[corresponsal-puente] Falta config.grupo: el puente no hace nada.");
      return;
    }
    // Sin grupo no hay nada que bloquear; con grupo, el bloqueo va siempre,
    // aunque falte la url o el token del reenvío.
    const esDelGrupo = (...valores) => valores.some((v) => typeof v === "string" && v.includes(grupo));

    // ---- 1. Bloqueo: nada sale hacia el grupo ----
    api.on(
      "message_sending",
      (event, ctx) => {
        if (esDelGrupo(event?.to, ctx?.conversationId, ctx?.sessionKey)) {
          log.warn?.("[corresponsal-puente] Envío al grupo cancelado.");
          return { cancel: true, cancelReason: "corresponsal-puente: el agente no escribe en el grupo" };
        }
      },
      { priority: 1000 },
    );
    api.on(
      "reply_payload_sending",
      (event, ctx) => {
        if (esDelGrupo(ctx?.conversationId, ctx?.sessionKey, event?.sessionKey)) {
          log.warn?.("[corresponsal-puente] Respuesta al grupo cancelada.");
          return { cancel: true, reason: "corresponsal-puente: el agente no escribe en el grupo" };
        }
      },
      { priority: 1000 },
    );

    // Chat privado con una operadora (12 nov 2026): está en allowFrom solo para
    // que le lleguen los avisos; lo que ella le escriba al dueño no es para el agente.
    const esPrivadoDeOperadora = (...valores) =>
      operadoras.length > 0 &&
      valores.some(
        (v) => typeof v === "string" && !v.includes("@g.us") && operadoras.some((n) => esNumero(v, n)),
      );

    // ---- 2. El agente no procesa nada del grupo ni los privados de las operadoras ----
    api.on(
      "before_dispatch",
      (event, ctx) => {
        if (esDelGrupo(ctx?.conversationId, ctx?.sessionKey, event?.sessionKey)) return { handled: true };
        if (esPrivadoDeOperadora(ctx?.senderId, event?.senderId, event?.from, ctx?.conversationId)) {
          return { handled: true };
        }
      },
      { priority: 1000 },
    );

    // ---- 3. Reenvío de las fotos del dueño, las operadoras y el Sr. Luis ----
    if (!url || !token || !dueno) {
      log.error?.("[corresponsal-puente] Falta config.url, config.token o config.dueno: no se reenvían fotos (el bloqueo sí está activo).");
      return;
    }

    async function enviar(foto, tipo, mensajeId, enviado, destino, texto, quien) {
      const datos = await readFile(foto.path);
      const que = destino === urlComp ? "Compensación" : "Foto";
      for (let intento = 1; intento <= 3; intento++) {
        try {
          const form = new FormData();
          form.append("foto", new Blob([datos], { type: tipo }), `comprobante.${tipo.split("/")[1]}`);
          if (mensajeId) form.append("mensajeId", mensajeId);
          if (texto) form.append("texto", texto);
          if (quien) form.append("quien", quien);
          if (enviado) form.append("enviado", String(enviado));
          const res = await fetch(destino, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
            body: form,
            // La entrada nunca redirige. Si hay redirección es que la versión
            // publicada no la tiene y la app manda a la pantalla de entrar
            // (pasó el 11 nov 2026): seguirla terminaba en un 500 confuso.
            redirect: "manual",
            signal: AbortSignal.timeout(90_000),
          });
          if (res.status >= 300 && res.status < 400) {
            log.error?.(
              `[corresponsal-puente] La app publicada no tiene la entrada del agente (redirige a ${res.headers.get("location") ?? "otra página"}). ` +
                "Revisa en Vercel que producción tenga la última versión de main. Sube esta foto a mano.",
            );
            return null;
          }
          const cuerpo = await res.json().catch(() => ({}));
          if (res.ok) {
            const seg = (ms) => (typeof ms === "number" ? `${(ms / 1000).toFixed(1)} s` : "-");
            const tiempo = cuerpo.ms ? `, ${seg(cuerpo.ms.total)} en la app (lectura ${seg(cuerpo.ms.lectura)})` : "";
            log.info?.(
              `[corresponsal-puente] ${que} ${mensajeId ?? ""}: ${cuerpo.resultado ?? "ok"}${cuerpo.motivo ? ` (${cuerpo.motivo})` : ""}${tiempo}`,
            );
            return cuerpo;
          }
          if (res.status === 401) {
            log.error?.(
              "[corresponsal-puente] La app no aceptó la clave: config.token del plugin no coincide con AGENTE_TOKEN de Vercel " +
                "(o falta volver a desplegar después de cambiarla). Sube esta foto a mano.",
            );
            return null;
          }
          if (res.status === 503) {
            log.error?.(
              "[corresponsal-puente] La entrada del agente está apagada: falta AGENTE_TOKEN o SUPABASE_SERVICE_ROLE_KEY en Vercel. Sube esta foto a mano.",
            );
            return null;
          }
          // 4xx no se arregla reintentando (token malo, foto rara).
          if (res.status < 500) {
            log.error?.(`[corresponsal-puente] La app rechazó la foto (${res.status}): ${cuerpo.error ?? ""}`);
            return null;
          }
          log.warn?.(`[corresponsal-puente] La app respondió ${res.status}, intento ${intento} de 3.`);
        } catch (e) {
          log.warn?.(`[corresponsal-puente] Sin respuesta de la app, intento ${intento} de 3: ${e?.message ?? e}`);
        }
        if (intento < 3) await espera(intento * 5_000);
      }
      log.error?.(`[corresponsal-puente] No se pudo entregar la foto ${mensajeId ?? ""}. Súbela a mano en la app.`);
      return null;
    }

    /** Deja un mensaje en la bandeja; una tarea de OpenClaw (operadoras.js) se lo manda a ese número. */
    async function anotar(numero, texto) {
      if (!numero || !texto) return;
      try {
        await appendFile(rutaBandeja(), JSON.stringify({ para: numero, texto, ts: Date.now() }) + "\n");
      } catch (e) {
        log.warn?.(`[corresponsal-puente] No se pudo anotar un aviso: ${e?.message ?? e}`);
      }
    }

    /** Deja en la bandeja el mensaje para la operadora que mandó la foto. */
    function anotarParaOperadora(numero, cuerpo) {
      return anotar(numero, mensajeParaOperadora(cuerpo));
    }

    /**
     * Una foto que no se pudo descargar: se le avisa al dueño (y a la operadora
     * que la mandó). Nunca se pide reenviarla al grupo: ahí hay clientes.
     */
    async function avisarFotoPerdida({ cuantas, deLuis, operadora, enviado }) {
      const hora = horaBogota(enviado ?? Date.now());
      const fotos = cuantas === 1 ? "una foto" : `${cuantas} fotos`;
      const de = deLuis ? " del Sr. Luis" : operadora ? ` de la operadora que termina en ${operadora.slice(-4)}` : " tuya";
      log.error?.(`[corresponsal-puente] No se pudo descargar ${fotos}${de} de las ${hora}: no se reenvió a la app.`);
      if (operadora) {
        await anotar(operadora, `Tu foto de las ${hora} no se pudo leer sola. No la mandes otra vez al grupo: ya le avisé a Juan.`);
      }
      const que = "Regístrala a mano en la app desde la foto del grupo.";
      await anotar(dueno, `No se pudo descargar ${fotos}${de} de las ${hora}. ${que}`);
    }

    /** Anota un mensaje del grupo en el diario del día. */
    async function anotarDia(datos) {
      try {
        await appendFile(rutaDiario(), JSON.stringify({ ts: Date.now(), ...datos }) + "\n");
      } catch (e) {
        log.warn?.(`[corresponsal-puente] No se pudo anotar en el diario del grupo: ${e?.message ?? e}`);
      }
    }

    api.on("message_received", async (event, ctx) => {
      if (!esDelGrupo(ctx?.conversationId, ctx?.sessionKey, event?.sessionKey, event?.from)) return;

      const remitente = ctx?.senderId ?? event?.senderId ?? event?.from;
      const media = Array.isArray(event?.media) ? event.media : [];
      if (diagnostico) {
        // Sin contenido ni números completos: solo lo necesario para ajustar el puente.
        log.info?.(
          `[corresponsal-puente] diagnóstico: conversationId=${ctx?.conversationId ?? "-"} ` +
            `remitente termina en ${soloDigitos(remitente).slice(-4) || "-"} ` +
            `fotos=${media.length} pendiente=${event?.mediaStagingPending === true} ` +
            `tipos=${media.map((m) => m?.contentType ?? m?.kind ?? "?").join(",") || "-"}`,
        );
      }

      const deLuis = esNumero(remitente, luis);
      const operadora = esNumero(remitente, dueno) ? null : operadoras.find((n) => esNumero(remitente, n)) ?? null;
      const deOperadora = operadora !== null;
      const delPunto = esNumero(remitente, dueno) || deOperadora;
      if (!deLuis && !delPunto) return;
      const destino = deLuis ? urlComp : url;
      const textoLimpio = textoDelMensaje(event);
      const texto = deLuis ? textoLimpio : null;
      const quien = nombreDe({ deLuis, operadora }, nombres);
      const enviadoMs = enMs(event?.timestamp) ?? Date.now();
      if (textoLimpio && !/attachment unavailable/i.test(textoLimpio)) {
        await anotarDia({ ts: enviadoMs, quien, tipo: "texto", texto: textoLimpio.slice(0, 200) });
      }
      // Fotos que OpenClaw no pudo descargar: no se reenvían, pero nunca en silencio.
      const perdidas = fotosSinDescargar(event);
      if (perdidas > 0) {
        await avisarFotoPerdida({ cuantas: perdidas, deLuis, operadora, enviado: enMs(event?.timestamp) });
        await anotarDia({ ts: enviadoMs, quien, tipo: "perdida", cuantas: perdidas });
        if (event?.mediaStagingPending) return;
      }

      const mensajeId = event?.messageId ?? ctx?.messageId ?? null;
      const enviado = enMs(event?.timestamp);
      const fotos = media
        .map((m, i) => ({ m, i, tipo: tipoDeFoto(m) }))
        .filter((f) => f.tipo && typeof f.m?.path === "string" && f.m.path);
      for (const f of fotos) {
        const id = mensajeId ? (fotos.length > 1 ? `${mensajeId}-${f.i}` : mensajeId) : null;
        let cuerpo = null;
        try {
          cuerpo = await enviar(f.m, f.tipo, id, enviado, destino, texto, deLuis ? null : deOperadora ? "operadora" : "dueno");
        } catch (e) {
          log.error?.(`[corresponsal-puente] No se pudo leer la foto del disco: ${e?.message ?? e}`);
        }
        await anotarDia({
          ts: enviadoMs,
          quien,
          tipo: deLuis ? "compensacion" : "foto",
          resultado: cuerpo?.resultado ?? "no_llego",
          motivo: typeof cuerpo?.motivo === "string" ? cuerpo.motivo : null,
          monto: deLuis ? (cuerpo?.suma ?? null) : (cuerpo?.consignacion?.monto ?? null),
        });
        if (operadora && !deLuis) await anotarParaOperadora(operadora, cuerpo);
      }
    });

    // Latido (17 nov 2026): cada 5 minutos la app se entera de que el puente
    // sigue vivo; si deja de llegar en horario, avisa a todos (app/api/cron/latido).
    // Al recargar el plugin se apaga el latido anterior para no duplicarlo.
    const urlLatido = String(url).replace(/\/comprobante\/?$/, "/latido");
    let estadoUltimo = "desconocido";
    const latir = async () => {
      if (process.env.CORRESPONSAL_SIN_LATIDO === "1") return; // solo en las pruebas
      try {
        await fetch(urlLatido, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ reintento: estadoUltimo }),
          redirect: "manual",
          signal: AbortSignal.timeout(20_000),
        });
      } catch (e) {
        log.warn?.(`[corresponsal-puente] El latido no llegó a la app: ${e?.message ?? e}`);
      }
    };
    clearInterval(globalThis.__corresponsalLatido);
    globalThis.__corresponsalLatido = setInterval(latir, 5 * 60_000);
    globalThis.__corresponsalLatido.unref?.();

    // Si una actualización de OpenClaw quitó el reintento de fotos, el dueño se
    // entera una vez (no en cada recarga del plugin).
    (async () => {
      const base = process.env.OPENCLAW_HOME ?? join(homedir(), ".openclaw");
      const estado = estadoReintento(await archivosWhatsApp(base));
      estadoUltimo = estado;
      await latir();
      const marca = join(base, "corresponsal-reintento-avisado");
      if (estado === "puesto") {
        log.info?.("[corresponsal-puente] Reintento de descarga de fotos: puesto.");
        await writeFile(marca, "").catch(() => {});
        return;
      }
      if (estado !== "falta") return;
      log.error?.("[corresponsal-puente] OpenClaw ya no tiene el reintento de descarga de fotos (¿se actualizó?).");
      const ya = await readFile(marca, "utf8").catch(() => "");
      if (ya.trim() === "falta") return;
      await anotar(
        dueno,
        "OpenClaw se actualizó y se perdió el reintento de descarga de fotos. Si una foto falla al bajar, no se vuelve a intentar. Para volver a ponerlo: node reintento.js (en la carpeta del plugin) y openclaw gateway restart.",
      );
      await writeFile(marca, "falta").catch(() => {});
    })().catch((e) => log.warn?.(`[corresponsal-puente] No se pudo revisar el reintento: ${e?.message ?? e}`));

    log.info?.(
      `[corresponsal-puente] Activo: bloqueo del grupo y reenvío de fotos${luis ? " (y compensaciones del Sr. Luis)" : ""}` +
        `${operadoras.length ? `, con ${operadoras.length} ${operadoras.length === 1 ? "operadora" : "operadoras"}` : ""}.`,
    );
  },
};
