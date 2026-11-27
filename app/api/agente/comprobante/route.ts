import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { crearClienteAdmin } from "@/lib/supabase/admin";
import { SOPORTES_BUCKET } from "@/lib/queries";
import { leerComprobante, lecturaDisponible, type LecturaFoto, type Tirilla } from "@/lib/leer-comprobante";
import {
  datosDeLectura,
  decidirComprobante,
  fotoEsReporte,
  tirillasUnicas,
  yaRegistradaIgual,
  type FilaConsignacion,
} from "@/lib/comprobante-auto";
import { fechaDeTirilla } from "@/lib/fecha-tirilla";
import { avisarAdmins, avisarOperadoras } from "@/lib/avisos";
import { tokenValido, diaBogota } from "@/lib/agente";
import { formatCOP, hoyISO } from "@/lib/format";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Entrada del agente: recibe la foto de un comprobante que el dueño mandó en el
 * grupo de WhatsApp del corresponsal (la reenvía el puente de OpenClaw, ver
 * openclaw/corresponsal-puente) y la convierte en consignación del Sr. Luis.
 *
 * Opción A (11 nov 2026): lo seguro se guarda solo; lo dudoso queda como foto
 * pendiente del día en "Llenar desde fotos" y avisa a los administradores.
 * La decisión está en lib/comprobante-auto.ts (probada en test/).
 *
 * Seguridad: sin sesión; se entra con `Authorization: Bearer <AGENTE_TOKEN>`
 * (variable de Vercel). Sin AGENTE_TOKEN o sin SUPABASE_SERVICE_ROLE_KEY la
 * entrada queda apagada.
 *
 * Cuerpo multipart:
 * - foto: la imagen (jpeg, png, webp o gif; hasta 10 MB)
 * - mensajeId: id del mensaje de WhatsApp (queda como nombre de la foto)
 * - enviado: hora del mensaje en milisegundos (opcional; decide el día)
 */

const MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
const MAX_BYTES = 10 * 1024 * 1024;

function refrescar() {
  revalidatePath("/luis");
  revalidatePath("/cuadre");
  revalidatePath("/panel");
  revalidatePath("/historial");
}

export async function POST(req: Request) {
  if (!tokenValido(req)) return NextResponse.json({ ok: false, error: "No autorizado" }, { status: 401 });

  const sb = crearClienteAdmin();
  if (!sb) return NextResponse.json({ ok: false, error: "Entrada apagada" }, { status: 503 });
  const inicio = Date.now();

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ ok: false, error: "Se esperaba multipart" }, { status: 400 });
  }

  const foto = form.get("foto");
  if (!(foto instanceof File)) return NextResponse.json({ ok: false, error: "Falta la foto" }, { status: 400 });
  const mime = (MIMES as readonly string[]).includes(foto.type) ? foto.type : null;
  if (!mime) return NextResponse.json({ ok: false, error: "La foto no es una imagen" }, { status: 415 });
  if (foto.size === 0 || foto.size > MAX_BYTES) {
    return NextResponse.json({ ok: false, error: "La foto pesa demasiado" }, { status: 413 });
  }

  const mensajeId = String(form.get("mensajeId") ?? "").slice(0, 120) || null;
  // La mandó una operadora (no el dueño): a ella le llega cómo quedó (12 nov 2026).
  const deOperadora = form.get("quien") === "operadora";
  const enviadoMs = Number(form.get("enviado"));
  const dia = Number.isFinite(enviadoMs) && enviadoMs > 0 ? diaBogota(enviadoMs) : hoyISO();
  const nombre = mensajeId ? `WhatsApp ${mensajeId}` : "WhatsApp";

  // La misma foto reenviada (reintento del puente) no se procesa dos veces
  // mientras siga pendiente. Si ya se guardó, la revisión la marca como repetida.
  if (mensajeId) {
    const { data: ya } = await sb.from("corr_soportes").select("id").eq("nombre", nombre).limit(1);
    if (ya && ya.length > 0) return NextResponse.json({ ok: true, resultado: "ya_recibida" });
  }

  const buffer = Buffer.from(await foto.arrayBuffer());

  // La lectura es lo que más tarda: arranca ya, mientras la foto se guarda.
  let msLectura: number | null = null;
  const lectura: Promise<LecturaFoto | Error | null> = lecturaDisponible()
    ? (() => {
        const t = Date.now();
        return leerComprobante(buffer, mime).then(
          (r) => ((msLectura = Date.now() - t), r),
          (e: unknown) => ((msLectura = Date.now() - t), e instanceof Error ? e : new Error(String(e))),
        );
      })()
    : Promise.resolve(null);
  const tiempos = () => ({ total: Date.now() - inicio, lectura: msLectura });

  // 1. La foto queda como soporte del día: si algo falla después, ahí está para cargarla a mano.
  const ext = mime.split("/")[1].replace("jpeg", "jpg");
  const path = `luis/${dia}/${randomUUID()}.${ext}`;
  const { error: upErr } = await sb.storage.from(SOPORTES_BUCKET).upload(path, buffer, { contentType: mime, upsert: false });
  if (upErr) return NextResponse.json({ ok: false, error: "No se pudo guardar la foto" }, { status: 502 });

  const { data: soporte, error: soErr } = await sb
    .from("corr_soportes")
    .insert({ fecha: dia, path, tipo: "tirilla", contexto: "luis", nombre, mime, tamano: buffer.length, created_by: null })
    .select("id")
    .single();
  if (soErr || !soporte) {
    await sb.storage.from(SOPORTES_BUCKET).remove([path]);
    return NextResponse.json({ ok: false, error: "No se pudo registrar la foto" }, { status: 502 });
  }

  /**
   * La foto queda pendiente en "Llenar desde fotos" con la lectura y el motivo.
   * @param guardadas las tirillas de la misma foto que sí se guardaron solas
   */
  async function aRevisar(
    motivo: string,
    leido: LecturaFoto | null,
    porRevisar: Tirilla[] = [],
    guardadas: FilaConsignacion[] = [],
  ) {
    refrescar();
    const suma = porRevisar.reduce((t, x) => t + (typeof x.monto === "number" ? x.monto : 0), 0);
    // El motivo y el monto quedan en la foto para el aviso por WhatsApp (app/api/agente/avisos).
    await sb!
      .from("corr_soportes")
      .update({
        datos: datosDeLectura(leido ?? { es_reporte: false, tirillas: [] }, {
          motivoRevision: motivo,
          monto: suma > 0 ? suma : null,
        }),
      })
      .eq("id", soporte!.id);
    const primera = porRevisar[0];
    const monto = suma > 0 ? `${formatCOP(suma)} ` : "";
    const tipo = porRevisar.length === 1 ? (primera?.transaccion ?? "") : "";
    const aviso = {
      title: "Comprobante por revisar",
      body: `${monto}${tipo}`.trim() + (monto || tipo ? ". " : "") + motivo,
      url: `/luis?fecha=${dia}`,
      tag: `comprobante-${soporte!.id}`,
    };
    await Promise.all([avisarAdmins(sb!, aviso), deOperadora ? avisarOperadoras(sb!, aviso) : Promise.resolve(0)]);
    const ms = tiempos();
    console.info(
      `Agente, comprobante: revisar (${motivo}), guardadas ${guardadas.length}, total ${ms.total} ms, lectura ${ms.lectura ?? "-"} ms`,
    );
    return NextResponse.json({
      ok: true,
      resultado: "revisar",
      motivo,
      consignaciones: guardadas,
      ...(guardadas[0] ? { consignacion: guardadas[0] } : {}),
      ms,
    });
  }

  // 2. Esperar la lectura (ya iba corriendo).
  const resultado = await lectura;
  if (resultado === null) return aRevisar("La lectura de fotos no está activada", null);
  if (resultado instanceof Error) {
    console.error("Agente, lectura de comprobante:", resultado);
    return aRevisar("No se pudo leer la foto", null);
  }
  const leido: LecturaFoto = { ...resultado, tirillas: tirillasUnicas(resultado.tirillas) };

  // El cierre que la operadora le manda al Sr. Luis no es una tirilla: se descarta.
  if (fotoEsReporte(leido)) {
    await Promise.all([
      sb.storage.from(SOPORTES_BUCKET).remove([path]),
      sb.from("corr_soportes").delete().eq("id", soporte.id),
    ]);
    const ms = tiempos();
    console.info(`Agente, comprobante: descartada (reporte de cierre), total ${ms.total} ms, lectura ${ms.lectura ?? "-"} ms`);
    return NextResponse.json({ ok: true, resultado: "descartada", motivo: "Es un reporte de cierre, no una tirilla", ms });
  }
  if (leido.tirillas.length === 0) return aRevisar("La foto no parece una tirilla", leido);

  // 3. Decidir cada tirilla de la foto (lib/comprobante-auto.ts). Guardar la
  // lectura en el soporte (la revisión en la app no vuelve a pagarla) y
  // consultar los días van a la vez.
  const fechaDe = (t: Tirilla) => fechaDeTirilla(t.fecha, dia).fecha;
  const fechas = [...new Set(leido.tirillas.map(fechaDe))];
  const [, { data: cuadres }, { data: registradas }] = await Promise.all([
    sb.from("corr_soportes").update({ datos: datosDeLectura(leido) }).eq("id", soporte.id),
    sb.from("corr_cuadres").select("fecha, estado").in("fecha", fechas),
    sb.from("corr_consignaciones_luis").select("fecha, monto, hora, nota").in("fecha", fechas),
  ]);
  const cerrados = new Set((cuadres ?? []).filter((c) => c.estado === "cerrado").map((c) => c.fecha));

  const filas: FilaConsignacion[] = [];
  const porRevisar: { tirilla: Tirilla; motivo: string }[] = [];
  for (const t of leido.tirillas) {
    const f = fechaDe(t);
    // Lo registrado del día con ese monto, más lo que esta misma foto ya va a guardar.
    const iguales = [...(registradas ?? []), ...filas].filter((r) => r.fecha === f && r.monto === t.monto);
    const yaRegistrada = typeof t.monto === "number" && !!t.hora && yaRegistradaIgual(t, iguales);
    const decision = decidirComprobante(t, dia, { diaCerrado: cerrados.has(f), yaRegistrada });
    if (decision.accion === "guardar") filas.push(decision.fila);
    else porRevisar.push({ tirilla: t, motivo: decision.motivo });
  }

  // 4. Guardar las consignaciones seguras (un solo insert: entran todas o ninguna).
  if (filas.length > 0) {
    const { error: insErr } = await sb
      .from("corr_consignaciones_luis")
      .insert(filas.map((f) => ({ ...f, created_by: null })));
    if (insErr) {
      console.error("Agente, guardar consignación:", insErr);
      return aRevisar("No se pudo guardar la consignación", leido, leido.tirillas);
    }
  }

  if (deOperadora && filas.length > 0) {
    const lista = filas.map((f) => `${formatCOP(f.monto)}${f.hora ? ` de las ${f.hora.slice(0, 5)}` : ""}`).join(", ");
    await avisarOperadoras(sb, {
      title: filas.length === 1 ? "Consignación registrada" : "Consignaciones registradas",
      body: `${lista}. No hay que subirla${filas.length === 1 ? "" : "s"} a mano.`,
      url: `/luis?fecha=${filas[0].fecha}`,
      tag: `comprobante-${soporte.id}`,
    });
  }

  // Alguna quedó dudosa: la foto se queda para revisar (las guardadas no se
  // repiten: la revisión quita las que ya están registradas).
  if (porRevisar.length > 0) {
    const total = leido.tirillas.length;
    const motivo =
      total === 1
        ? porRevisar[0].motivo
        : `${porRevisar.length} de ${total} tirillas por revisar: ${[...new Set(porRevisar.map((r) => r.motivo.toLowerCase()))].join("; ")}`;
    return aRevisar(motivo, leido, porRevisar.map((r) => r.tirilla), filas);
  }

  // 5. Todas entraron: quitar la foto, que ya cumplió (igual que la carga desde fotos).
  await Promise.all([
    sb.storage.from(SOPORTES_BUCKET).remove([path]),
    sb.from("corr_soportes").delete().eq("id", soporte.id),
  ]);
  refrescar();
  const ms = tiempos();
  console.info(`Agente, comprobante: guardado (${filas.length}), total ${ms.total} ms, lectura ${ms.lectura ?? "-"} ms`);
  return NextResponse.json({ ok: true, resultado: "guardado", consignacion: filas[0], consignaciones: filas, ms });
}
