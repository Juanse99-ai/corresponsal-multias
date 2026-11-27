import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

/**
 * Lee la foto de una tirilla del corresponsal (Wompi / Bancolombia) y saca el
 * movimiento. Son fotos de papel térmico: curvo, con marca de agua y sombras,
 * así que un OCR corriente se equivoca y aquí equivocarse es plata mal anotada.
 *
 * Nada de lo que salga de aquí se guarda solo: siempre pasa por la revisión.
 */

/** Formatos que acepta la API de imágenes. */
const MIMES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
export type MimeImagen = (typeof MIMES)[number];

/** Una tirilla dentro de la foto. */
export const tirillaSchema = z.object({
  /** Pesos enteros, sin centavos. "$266.000,00" -> 266000. */
  monto: z.number().nullable(),
  /** "YYYY-MM-DD" tomado de la tirilla. */
  fecha: z.string().nullable(),
  /** "HH:MM" en 24 horas. */
  hora: z.string().nullable(),
  /** "Recarga Nequi", "Retiro", "Depósito"... tal como lo dice la tirilla. */
  transaccion: z.string().nullable(),
  /** Nombre del titular de la cuenta destino. */
  titular: z.string().nullable(),
  /** Número Nequi, celular o cuenta destino. */
  destino: z.string().nullable(),
  /** Número de recibo: sirve para no repetir el mismo comprobante. */
  recibo: z.string().nullable(),
  /** false si algún dígito del monto o la hora quedó dudoso, o la tirilla sale cortada. */
  seguro: z.boolean(),
});

export type Tirilla = z.infer<typeof tirillaSchema>;

/**
 * Lo que sale de una foto. Una foto puede traer varias tirillas, una al lado
 * de la otra (27 nov 2026: llegó una con dos y solo se leyó una).
 */
export const lecturaFotoSchema = z.object({
  /**
   * true si la imagen es un reporte o cierre: una lista de varias
   * consignaciones con horas y un total (el que Lucy le manda al Sr. Luis al
   * final del día). No es una tirilla y se descarta sin revisar (18 nov 2026).
   */
  es_reporte: z.boolean(),
  /** Todas las tirillas de transacción que se ven en la foto; vacía si no hay ninguna. */
  tirillas: z.array(tirillaSchema),
});

export type LecturaFoto = z.infer<typeof lecturaFotoSchema>;

const INSTRUCCIONES = `Lees fotos de tirillas de un corresponsal bancario en Colombia (Wompi / Bancolombia). Son fotos de papel térmico, muchas veces curvas, con marca de agua y sombras.

Una foto puede traer VARIAS tirillas: una al lado de la otra, una encima de otra o montadas a medias. Antes de leer, cuenta cuántas tirillas distintas se ven (cada una tiene su propio "TRANSACCIÓN EXITOSA", su "Monto" y su "Recibo") y devuelve una entrada en tirillas por cada una, de izquierda a derecha y de arriba abajo. No te quedes con una sola ni mezcles datos de dos tirillas en la misma entrada.

De cada tirilla saca solo lo que esté impreso en ella:

- monto: el valor de la transacción, el que aparece junto a "Monto". En Colombia el punto separa miles y la coma los centavos: "$266.000,00" son 266000 pesos. Devuélvelo como número entero de pesos, sin centavos y sin separadores.
- fecha: la de la tirilla, en formato YYYY-MM-DD. "SEP 07 2026" es 2026-09-07.
- hora: la de la tirilla en 24 horas, HH:MM, sin segundos.
- transaccion: el tipo, tal como está impreso ("Recarga Nequi", "Retiro", "Depósito", "Consignación Bancolombia").
- titular: el nombre de la persona destino.
- destino: el número Nequi, celular o número de cuenta destino.
- recibo: el número que aparece junto a "Recibo".

Reglas que no puedes romper:

- No adivines. Si un dígito del monto o de la hora no se distingue con certeza, pon seguro en false.
- Si una tirilla sale cortada por el borde de la foto o tapada por otra, y el monto o la hora no se ven completos, igual va en la lista, pero con seguro en false y lo que no se vea en null. Nunca completes un monto a medias.
- Nunca confundas el monto con el número de recibo, el RRN, la aprobación, el terminal ni el número de cuenta.
- Si la misma tirilla aparece dos veces (mismo recibo), va una sola vez.
- Si la foto no tiene ninguna tirilla de transacción, tirillas va vacía.
- es_reporte va en true solo si la imagen es un reporte o cierre: una lista o tabla de varias consignaciones (horas y montos) con un total, por ejemplo una captura de pantalla de una app. Una tirilla de papel nunca es reporte, ni varias tirillas juntas en una foto. Si es reporte, tirillas va vacía.
- Si una transacción no dice que fue exitosa, pon seguro en false en esa tirilla.
- Un campo que no aparezca en la tirilla va en null; no lo inventes.`;

export function esMimeValido(m: string): m is MimeImagen {
  return (MIMES as readonly string[]).includes(m);
}

/** True si hay llave configurada; sin ella la lectura no se ofrece. */
export function lecturaDisponible(): boolean {
  return !!process.env.ANTHROPIC_API_KEY;
}

/**
 * Modelo que lee las tirillas. Se puede cambiar desde Vercel con
 * MODELO_LECTURA, sin tocar código, para comparar precisión contra costo.
 * No se fija el modo de razonamiento a propósito: cada modelo trae el suyo
 * por defecto y así el cambio por variable no rompe nada.
 */
export function modeloLectura(): string {
  return process.env.MODELO_LECTURA?.trim() || "claude-sonnet-5";
}

const ESFUERZOS = ["low", "medium", "high", "xhigh", "max"] as const;
type Esfuerzo = (typeof ESFUERZOS)[number];

/**
 * Cuánto razona el modelo antes de contestar: lo que más pesa en el tiempo de
 * cada foto. Se cambia desde Vercel con ESFUERZO_LECTURA (low, medium, high...)
 * sin tocar código. Sin la variable queda el de fábrica del modelo. Bajarlo
 * acelera la lectura; conviene comparar la precisión unos días antes de dejarlo.
 */
export function esfuerzoLectura(): Esfuerzo | undefined {
  const v = process.env.ESFUERZO_LECTURA?.trim().toLowerCase();
  return (ESFUERZOS as readonly string[]).includes(v ?? "") ? (v as Esfuerzo) : undefined;
}

/** Lee todas las tirillas de una foto. */
export async function leerComprobante(imagen: Buffer, mime: string): Promise<LecturaFoto> {
  if (!esMimeValido(mime)) {
    throw new Error(`Formato no admitido para leer: ${mime || "desconocido"}`);
  }

  const client = new Anthropic();
  const res = await client.messages.parse({
    model: modeloLectura(),
    max_tokens: 4000,
    system: INSTRUCCIONES,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: mime, data: imagen.toString("base64") },
          },
          { type: "text", text: "Lee todas las tirillas de esta foto." },
        ],
      },
    ],
    output_config: {
      format: zodOutputFormat(lecturaFotoSchema),
      ...(esfuerzoLectura() ? { effort: esfuerzoLectura() } : {}),
    },
  });

  const datos = res.parsed_output;
  if (!datos) throw new Error("No se entendió la respuesta de la lectura.");
  return datos;
}
