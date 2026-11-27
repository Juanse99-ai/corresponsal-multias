"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireSession } from "@/lib/auth";
import { diaEstaCerrado, SOPORTES_BUCKET } from "@/lib/queries";
import {
  leerComprobante,
  lecturaDisponible,
  lecturaFotoSchema,
  type Tirilla,
} from "@/lib/leer-comprobante";
import { lecturaGuardada, datosDeLectura, tirillasUnicas } from "@/lib/comprobante-auto";
import { formatFecha } from "@/lib/format";
import { fechaDeTirilla, fechasCercanas } from "@/lib/fecha-tirilla";
import { CONTEXTO_COMPENSACION } from "@/lib/compensacion";

const CERRADO = "El día está cerrado. Solo Juan puede reabrirlo para editar.";

/** True si un operador intenta tocar un día ya cerrado (el admin sí puede). */
async function diaBloqueado(rol: string, fecha: string): Promise<boolean> {
  return rol !== "admin" && (await diaEstaCerrado(fecha));
}

/**
 * Hora del movimiento. Se aceptan segundos porque así los devuelve Postgres
 * ("09:27:00") y es fácil que vuelvan tal cual desde un formulario de edición;
 * se recortan antes de guardar.
 */
const horaSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/)
  .transform((h) => h.slice(0, 5))
  .nullable()
  .optional();

const addSchema = z.object({
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  monto: z.number().int().positive(),
  hora: horaSchema,
  nota: z.string().max(200).nullable().optional(),
});

export async function agregarConsignacion(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  const p = addSchema.safeParse(raw);
  if (!p.success) return { ok: false, error: "Ingresa un monto válido." };
  if (await diaBloqueado(session.rol, p.data.fecha)) return { ok: false, error: CERRADO };

  const sb = await createClient();
  const { error } = await sb.from("corr_consignaciones_luis").insert({
    fecha: p.data.fecha,
    monto: p.data.monto,
    hora: p.data.hora ?? null,
    nota: p.data.nota?.trim() || null,
    created_by: session.id,
  });
  if (error) return { ok: false, error: "No se pudo registrar la consignación." };

  revalidatePath("/luis");
  revalidatePath("/cuadre");
  revalidatePath("/panel");
  return { ok: true };
}

export async function eliminarConsignacion(id: string): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  const sb = await createClient();
  const { data: row } = await sb.from("corr_consignaciones_luis").select("fecha").eq("id", id).maybeSingle();
  if (row?.fecha && (await diaBloqueado(session.rol, row.fecha))) return { ok: false, error: CERRADO };
  const { error } = await sb.from("corr_consignaciones_luis").delete().eq("id", id);
  if (error) return { ok: false, error: "No se pudo eliminar." };

  revalidatePath("/luis");
  revalidatePath("/cuadre");
  revalidatePath("/panel");
  return { ok: true };
}

export async function agregarCompensacion(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  const p = addSchema.safeParse(raw);
  if (!p.success) return { ok: false, error: "Ingresa un monto válido." };
  if (await diaBloqueado(session.rol, p.data.fecha)) return { ok: false, error: CERRADO };

  const sb = await createClient();
  const { error } = await sb.from("corr_compensaciones_luis").insert({
    fecha: p.data.fecha,
    monto: p.data.monto,
    hora: p.data.hora ?? null,
    nota: p.data.nota?.trim() || null,
    created_by: session.id,
  });
  if (error) return { ok: false, error: "No se pudo registrar la compensación." };

  revalidatePath("/luis");
  revalidatePath("/cuadre");
  revalidatePath("/panel");
  return { ok: true };
}

export async function eliminarCompensacion(id: string): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  const sb = await createClient();
  const { data: row } = await sb.from("corr_compensaciones_luis").select("fecha").eq("id", id).maybeSingle();
  if (row?.fecha && (await diaBloqueado(session.rol, row.fecha))) return { ok: false, error: CERRADO };
  const { error } = await sb.from("corr_compensaciones_luis").delete().eq("id", id);
  if (error) return { ok: false, error: "No se pudo eliminar." };

  revalidatePath("/luis");
  revalidatePath("/cuadre");
  revalidatePath("/panel");
  return { ok: true };
}

// ===== Por lote: el chat que Luis manda por WhatsApp, ya leído y revisado =====
// El chat es un grupo y trae varios días, así que cada movimiento viaja con su
// propia fecha; `fecha` es solo el día abierto, para los que no traen encabezado.
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const loteSchema = z.object({
  fecha: z.string().regex(ISO),
  items: z
    .array(
      z.object({
        fecha: z.string().regex(ISO).optional(),
        monto: z.number().int().positive(),
        hora: horaSchema,
        nota: z.string().max(200).nullable().optional(),
      }),
    )
    .min(1)
    .max(500),
});

export interface ResultadoLote {
  ok: boolean;
  error?: string;
  insertados?: number;
  /** Los que ya estaban guardados con el mismo día, monto y hora. */
  repetidos?: number;
  /** Cuántos días distintos recibieron movimientos. */
  dias?: number;
}

async function agregarLote(
  tabla: "corr_consignaciones_luis" | "corr_compensaciones_luis",
  raw: unknown,
): Promise<ResultadoLote> {
  const session = await requireSession();
  const p = loteSchema.safeParse(raw);
  if (!p.success) return { ok: false, error: "La lista trae un monto que no se entiende." };

  const items = p.data.items.map((it) => ({ ...it, fecha: it.fecha ?? p.data.fecha }));
  const fechas = [...new Set(items.map((it) => it.fecha))];

  // Un día cerrado bloquea todo el lote: es más claro que guardar a medias.
  for (const f of fechas) {
    if (await diaBloqueado(session.rol, f)) {
      return { ok: false, error: `${CERRADO} (${formatFecha(f)})` };
    }
  }

  const sb = await createClient();

  // Descartar lo que ya está: mismo día, monto y hora. Es la única defensa si
  // se sube el mismo chat exportado dos veces.
  const { data: existentes } = await sb.from(tabla).select("fecha, monto, hora").in("fecha", fechas);
  const clave = (f: string, monto: number, hora: string | null) => `${f}|${monto}|${(hora ?? "").slice(0, 5)}`;
  const yaEstan = new Set((existentes ?? []).map((r) => clave(r.fecha, r.monto, r.hora)));

  const filas: {
    fecha: string;
    monto: number;
    hora: string | null;
    nota: string | null;
    created_by: string;
  }[] = [];
  for (const it of items) {
    const k = clave(it.fecha, it.monto, it.hora ?? null);
    if (yaEstan.has(k)) continue;
    yaEstan.add(k); // dos idénticos dentro del mismo lote tampoco se duplican
    filas.push({
      fecha: it.fecha,
      monto: it.monto,
      hora: it.hora ?? null,
      nota: it.nota?.trim() || null,
      created_by: session.id,
    });
  }

  const repetidos = items.length - filas.length;
  if (filas.length === 0) return { ok: true, insertados: 0, repetidos, dias: 0 };

  // Un solo insert: o entran todos o no entra ninguno.
  const { error, data } = await sb.from(tabla).insert(filas).select("id");
  if (error) return { ok: false, error: "No se pudieron guardar los movimientos." };

  revalidatePath("/luis");
  revalidatePath("/cuadre");
  revalidatePath("/panel");
  revalidatePath("/historial");
  return {
    ok: true,
    insertados: data?.length ?? filas.length,
    repetidos,
    dias: new Set(filas.map((f) => f.fecha)).size,
  };
}

export async function agregarConsignacionesLote(raw: unknown) {
  return agregarLote("corr_consignaciones_luis", raw);
}

const desdeFotosSchema = z.object({
  // Puede ir vacía: de una foto con dos tirillas, si se guarda una sola, la foto se queda.
  soporteIds: z.array(z.string().uuid()).max(500),
});

/**
 * Guarda las consignaciones leídas de las fotos y, si entran (o ya estaban),
 * borra esas fotos: ya cumplieron su función y no deben quedar para leerse
 * otra vez. Las que el usuario no marcó se quedan.
 */
export async function agregarConsignacionesDesdeFotos(raw: unknown): Promise<ResultadoLote & { fotosBorradas?: number }> {
  const ids = desdeFotosSchema.safeParse(raw);
  if (!ids.success) return { ok: false, error: "No se sabe de qué fotos salieron." };

  // Freno de fechas (lib/fecha-tirilla.ts): una tirilla se carga en el día
  // abierto o a un día de diferencia. Una fecha más lejana es una lectura mala
  // (el "2020" del 10 nov 2026) y no se guarda aunque llegue marcada.
  const lote = loteSchema.safeParse(raw);
  if (lote.success) {
    const lejos = lote.data.items.find((it) => it.fecha && !fechasCercanas(it.fecha, lote.data.fecha));
    if (lejos?.fecha) {
      return {
        ok: false,
        error: `Una tirilla dice ${formatFecha(lejos.fecha)}, lejos del día que estás cargando. Revísala antes de guardar.`,
      };
    }
  }

  const res = await agregarLote("corr_consignaciones_luis", raw);
  if (!res.ok) return res;

  if (ids.data.soporteIds.length === 0) return { ...res, fotosBorradas: 0 };
  const sb = await createClient();
  const { data: fotos } = await sb
    .from("corr_soportes")
    .select("id, path")
    .in("id", ids.data.soporteIds)
    .eq("contexto", "luis");
  if (!fotos || fotos.length === 0) return { ...res, fotosBorradas: 0 };

  await sb.storage.from(SOPORTES_BUCKET).remove(fotos.map((f) => f.path));
  const { error } = await sb
    .from("corr_soportes")
    .delete()
    .in("id", fotos.map((f) => f.id));
  // Las consignaciones ya entraron: si falla el borrado no se echa atrás.
  if (error) console.error("Borrar fotos leídas:", error);

  revalidatePath("/luis");
  return { ...res, fotosBorradas: error ? 0 : fotos.length };
}

export async function agregarCompensacionesLote(raw: unknown) {
  return agregarLote("corr_compensaciones_luis", raw);
}

// ===== Leer los montos de las fotos de los comprobantes =====
export interface ComprobanteLeido {
  /** Una por tirilla: "soporteId:indice" (una foto puede traer varias). */
  clave: string;
  soporteId: string;
  nombre: string | null;
  monto: number | null;
  fecha: string | null;
  hora: string | null;
  transaccion: string | null;
  titular: string | null;
  destino: string | null;
  recibo: string | null;
  seguro: boolean;
  esComprobante: boolean;
  /** La fecha que se leyó en la tirilla cuando no se le creyó (ver lib/fecha-tirilla.ts). */
  fechaRara: string | null;
  error?: string;
}

/** Cuántas fotos se leen a la vez. */
const LECTURAS_EN_PARALELO = 3;

/**
 * Lee las tirillas del día que todavía no se han leído y guarda el resultado
 * en el soporte, para no volver a pagar la misma imagen. No guarda ningún
 * movimiento: eso lo decide el usuario en la revisión. Las fotos cuya
 * consignación ya está registrada (mismo día, monto y hora) se borran apenas
 * se leen y no vuelven en la lista (`quitadas`).
 */
export async function leerComprobantesDelDia(
  fecha: string,
): Promise<{ ok: boolean; error?: string; items?: ComprobanteLeido[]; quitadas?: number }> {
  await requireSession();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { ok: false, error: "Fecha inválida." };
  if (!lecturaDisponible()) {
    return { ok: false, error: "La lectura de fotos no está activada." };
  }

  const sb = await createClient();
  const { data: soportes } = await sb
    .from("corr_soportes")
    .select("id, path, nombre, mime, datos")
    .eq("fecha", fecha)
    .eq("contexto", "luis")
    .order("created_at", { ascending: true });

  if (!soportes || soportes.length === 0) {
    return { ok: false, error: "No hay fotos de comprobantes en este día." };
  }

  // Una foto puede traer varias tirillas: cada una sale como su propio renglón.
  const porFoto: ComprobanteLeido[][] = new Array(soportes.length);

  const deTirilla = (id: string, nombre: string | null, d: Tirilla, i: number): ComprobanteLeido => {
    // Una fecha leída lejos del día abierto no se cree: queda en el día y entra
    // desmarcada para revisar.
    const f = fechaDeTirilla(d.fecha, fecha);
    return {
      clave: `${id}:${i}`,
      soporteId: id,
      nombre,
      monto: d.monto,
      fecha: f.fecha,
      hora: d.hora,
      transaccion: d.transaccion,
      titular: d.titular,
      destino: d.destino,
      recibo: d.recibo,
      seguro: d.seguro && !f.rara,
      esComprobante: true,
      fechaRara: f.rara,
    };
  };
  const fallida = (id: string, nombre: string | null, error?: string): ComprobanteLeido => ({
    clave: `${id}:0`,
    soporteId: id,
    nombre,
    monto: null,
    fecha: null,
    hora: null,
    transaccion: null,
    titular: null,
    destino: null,
    recibo: null,
    seguro: false,
    esComprobante: false,
    fechaRara: null,
    error,
  });
  const deFoto = (id: string, nombre: string | null, tirillas: Tirilla[]): ComprobanteLeido[] => {
    const unicas = tirillasUnicas(tirillas);
    return unicas.length > 0 ? unicas.map((t, i) => deTirilla(id, nombre, t, i)) : [fallida(id, nombre)];
  };

  const cola = soportes.map((s, i) => ({ s, i }));
  async function trabajador() {
    for (;;) {
      const item = cola.shift();
      if (!item) return;
      const { s, i } = item;

      // Ya leída antes con el lector de varias tirillas: se reusa y no se vuelve
      // a cobrar. Las lecturas viejas (una sola tirilla por foto) se leen otra vez.
      const cacheada = lecturaFotoSchema.safeParse(lecturaGuardada(s.datos));
      if (cacheada.success) {
        porFoto[i] = deFoto(s.id, s.nombre, cacheada.data.tirillas);
        continue;
      }

      try {
        const { data: archivo, error } = await sb.storage.from(SOPORTES_BUCKET).download(s.path);
        if (error || !archivo) throw new Error("No se pudo abrir la foto.");
        const buffer = Buffer.from(await archivo.arrayBuffer());
        const leido = await leerComprobante(buffer, s.mime || archivo.type || "image/jpeg");
        await sb.from("corr_soportes").update({ datos: datosDeLectura(leido) }).eq("id", s.id);
        porFoto[i] = deFoto(s.id, s.nombre, leido.tirillas);
      } catch (e) {
        // Los errores propios vienen en español; los del servicio de lectura (en
        // inglés) no se muestran tal cual: quedan en el log del servidor.
        const propio = e instanceof Error && /^(No se |Formato no admitido)/.test(e.message);
        if (!propio) console.error("Lectura de comprobante:", e);
        porFoto[i] = [fallida(s.id, s.nombre, propio ? (e as Error).message : "No se pudo leer la foto.")];
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(LECTURAS_EN_PARALELO, soportes.length) }, trabajador),
  );
  const salida = porFoto.flat();

  // Las ya registradas se quitan. Misma clave que agregarLote (día, monto y
  // hora HH:MM), y con cupo: si hay dos consignaciones iguales registradas,
  // se quitan a lo sumo dos tirillas con esa clave.
  const clave = (f: string, monto: number, hora: string) => `${f}|${monto}|${hora.slice(0, 5)}`;
  const leidas = salida.filter(
    (c) => c.esComprobante && typeof c.monto === "number" && c.monto > 0 && !!c.hora,
  );
  const fechas = [...new Set(leidas.map((c) => c.fecha ?? fecha))];
  const yaRegistradas = new Set<string>();
  if (fechas.length > 0) {
    const { data: existentes } = await sb
      .from("corr_consignaciones_luis")
      .select("fecha, monto, hora")
      .in("fecha", fechas);
    const cupo = new Map<string, number>();
    for (const r of existentes ?? []) {
      if (!r.hora) continue;
      const k = clave(r.fecha, r.monto, r.hora);
      cupo.set(k, (cupo.get(k) ?? 0) + 1);
    }
    // La misma tirilla fotografiada dos veces (mismo recibo) es una sola
    // consignación: la copia también se quita, sin gastar cupo.
    const recibosQuitados = new Set<string>();
    for (const c of leidas) {
      const k = clave(c.fecha ?? fecha, c.monto as number, c.hora as string);
      const kr = c.recibo ? `${k}|${c.recibo}` : null;
      if (kr && recibosQuitados.has(kr)) {
        yaRegistradas.add(c.clave);
        continue;
      }
      const n = cupo.get(k) ?? 0;
      if (n > 0) {
        cupo.set(k, n - 1);
        yaRegistradas.add(c.clave);
        if (kr) recibosQuitados.add(kr);
      }
    }
  }

  // Una foto se borra solo si TODAS sus tirillas ya están registradas: con dos
  // tirillas en la foto, la que falta tiene que seguir a la vista.
  let quitadas = 0;
  const fotos = soportes.filter((s, i) => porFoto[i].every((c) => yaRegistradas.has(c.clave)));
  if (fotos.length > 0) {
    await sb.storage.from(SOPORTES_BUCKET).remove(fotos.map((f) => f.path));
    const { error } = await sb
      .from("corr_soportes")
      .delete()
      .in("id", fotos.map((f) => f.id));
    if (error) {
      // Si no se pudieron borrar, se muestran como siempre (salen como repetidas al guardar).
      console.error("Quitar fotos ya registradas:", error);
      yaRegistradas.clear();
    } else {
      quitadas = fotos.length;
      revalidatePath("/luis");
    }
  }

  return { ok: true, items: salida.filter((c) => !yaRegistradas.has(c.clave)), quitadas };
}

// ===== Corregir (monto / hora / nota) sin borrar =====
const editLuisSchema = z.object({
  id: z.string().uuid(),
  monto: z.number().int().positive().optional(),
  hora: horaSchema,
  nota: z.string().max(200).nullable().optional(),
});

function patchLuis(p: z.infer<typeof editLuisSchema>): { monto?: number; hora?: string | null; nota?: string | null } {
  const patch: { monto?: number; hora?: string | null; nota?: string | null } = {};
  if (p.monto !== undefined) patch.monto = p.monto;
  if (p.hora !== undefined) patch.hora = p.hora ?? null;
  if (p.nota !== undefined) patch.nota = p.nota?.trim() || null;
  return patch;
}

async function editarLuis(
  tabla: "corr_consignaciones_luis" | "corr_compensaciones_luis",
  raw: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const session = await requireSession();
  const p = editLuisSchema.safeParse(raw);
  if (!p.success) return { ok: false, error: "Datos inválidos." };
  const patch = patchLuis(p.data);
  if (Object.keys(patch).length === 0) return { ok: true };

  const sb = await createClient();
  const { data: row } = await sb.from(tabla).select("fecha").eq("id", p.data.id).maybeSingle();
  if (row?.fecha && (await diaBloqueado(session.rol, row.fecha))) return { ok: false, error: CERRADO };

  const { error } = await sb.from(tabla).update(patch).eq("id", p.data.id);
  if (error) return { ok: false, error: "No se pudo editar." };

  revalidatePath("/luis");
  revalidatePath("/cuadre");
  revalidatePath("/panel");
  return { ok: true };
}

export async function editarConsignacion(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  return editarLuis("corr_consignaciones_luis", raw);
}

export async function editarCompensacion(raw: unknown): Promise<{ ok: boolean; error?: string }> {
  return editarLuis("corr_compensaciones_luis", raw);
}

// ===== Compensaciones que llegaron solas por el grupo (app/api/agente/compensacion) =====
const confirmarCompSchema = z.object({
  soporteId: z.string().uuid(),
  filas: z
    .array(
      z.object({
        monto: z.number().int().positive(),
        hora: horaSchema,
        nota: z.string().max(200).nullable().optional(),
      }),
    )
    .min(1)
    .max(30),
});

/**
 * Registra las compensaciones de una foto del Sr. Luis que quedó por confirmar.
 * El día es el de la foto (el día en que Luis la mandó), nunca el del cliente.
 * La foto se quita primero: si dos personas confirman a la vez, solo una
 * registra. Si el registro falla, la foto vuelve a quedar pendiente.
 */
export async function confirmarCompensacionFoto(
  raw: unknown,
): Promise<{ ok: boolean; error?: string; insertados?: number }> {
  const session = await requireSession();
  const p = confirmarCompSchema.safeParse(raw);
  if (!p.success) return { ok: false, error: "Revisa los montos." };

  const sb = await createClient();
  const { data: foto } = await sb
    .from("corr_soportes")
    .select("*")
    .eq("id", p.data.soporteId)
    .eq("contexto", CONTEXTO_COMPENSACION)
    .maybeSingle();
  if (!foto) return { ok: false, error: "Esa foto ya no está: alguien la registró o la quitó." };
  if (await diaBloqueado(session.rol, foto.fecha)) return { ok: false, error: CERRADO };

  const { data: tomada } = await sb.from("corr_soportes").delete().eq("id", foto.id).select("id");
  if (!tomada || tomada.length === 0) return { ok: false, error: "Esa foto ya no está: alguien la registró o la quitó." };

  const { error } = await sb.from("corr_compensaciones_luis").insert(
    p.data.filas.map((f) => ({
      fecha: foto.fecha,
      monto: f.monto,
      hora: f.hora ?? null,
      nota: f.nota?.trim() || null,
      created_by: session.id,
    })),
  );
  if (error) {
    // La foto vuelve a quedar pendiente para intentarlo otra vez.
    await sb.from("corr_soportes").insert(foto);
    return { ok: false, error: "No se pudo registrar la compensación." };
  }
  await sb.storage.from(SOPORTES_BUCKET).remove([foto.path]);

  revalidatePath("/luis");
  revalidatePath("/cuadre");
  revalidatePath("/panel");
  revalidatePath("/historial");
  return { ok: true, insertados: p.data.filas.length };
}
