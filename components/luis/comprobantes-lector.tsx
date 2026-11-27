"use client";

import { Fragment, useMemo, useState, useTransition } from "react";
import { useNavegacion } from "@/lib/use-navegacion";
import { motion, AnimatePresence } from "framer-motion";
import { toast } from "sonner";
import { Scan, Warning, Check, X, Images } from "@phosphor-icons/react/dist/ssr";
import { Card, CardHeader, CardTitle, CardAction, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Spinner } from "@/components/ui/spinner";
import { Contador } from "@/components/ui/contador";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  ItemGroup,
  Item,
  ItemMedia,
  ItemContent,
  ItemTitle,
  ItemDescription,
  ItemSeparator,
} from "@/components/ui/item";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { ErrorNotice } from "@/components/ui/error-notice";
import { formatCOP, formatFecha, formatHora, horaBogotaHHMM } from "@/lib/format";
import type { ComprobanteLeido } from "@/app/(app)/luis/actions";

/** Lo que se guarda como nota del movimiento: qué fue y para quién. */
function notaDe(c: ComprobanteLeido): string | null {
  const partes = [c.transaccion, c.titular].filter(Boolean);
  return partes.length > 0 ? partes.join(", ").slice(0, 200) : null;
}

export function ComprobantesLector({
  fecha,
  cantidadFotos,
  leerFotos,
  guardarLote }: {
  fecha: string;
  cantidadFotos: number;
  leerFotos: (fecha: string) => Promise<{ ok: boolean; error?: string; items?: ComprobanteLeido[]; quitadas?: number }>;
  guardarLote: (raw: unknown) => Promise<{
    ok: boolean;
    error?: string;
    insertados?: number;
    repetidos?: number;
    fotosBorradas?: number;
  }>;
}) {
  const router = useNavegacion();
  const [pending, startTransition] = useTransition();
  const [items, setItems] = useState<ComprobanteLeido[] | null>(null);
  const [tocados, setTocados] = useState<Set<number>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  /** Utilizable = se entendió la tirilla y trae monto. */
  const sirve = (c: ComprobanteLeido) => c.esComprobante && typeof c.monto === "number" && c.monto > 0;
  // Lo dudoso entra desmarcado: que lo confirme el ojo, no la máquina.
  const porDefecto = (c: ComprobanteLeido) => sirve(c) && c.seguro;
  const marcado = (i: number, c: ComprobanteLeido) =>
    sirve(c) && (tocados.has(i) ? !porDefecto(c) : porDefecto(c));

  const seleccion = useMemo(
    () => (items ?? []).filter((c, i) => marcado(i, c)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, tocados],
  );
  const total = seleccion.reduce((s, c) => s + (c.monto ?? 0), 0);
  const dudosos = (items ?? []).filter((c) => sirve(c) && !c.seguro).length;
  const fallidos = (items ?? []).filter((c) => !sirve(c)).length;

  function alternar(i: number) {
    setTocados((prev) => {
      const s = new Set(prev);
      if (s.has(i)) s.delete(i);
      else s.add(i);
      return s;
    });
  }

  function leer() {
    setError(null);
    startTransition(async () => {
      const res = await leerFotos(fecha);
      if (res.ok && res.items) {
        const quitadas = res.quitadas ?? 0;
        // Las que ya estaban registradas se borraron al leerlas.
        if (quitadas > 0) {
          toast.success(
            quitadas === 1 ? "Se quitó 1 foto ya registrada." : `Se quitaron ${quitadas} fotos ya registradas.`,
          );
          router.refresh();
        }
        setItems(res.items.length > 0 ? res.items : null);
        setTocados(new Set());
      } else {
        setError(res.error ?? "No se pudieron leer las fotos.");
      }
    });
  }

  function guardar() {
    if (seleccion.length === 0) return;
    setError(null);
    const ahora = horaBogotaHHMM();
    startTransition(async () => {
      const res = await guardarLote({
        fecha,
        // Una foto se borra solo si se guardan todas sus tirillas a la vista
        // (las que ya estaban registradas no salen en la lista).
        soporteIds: [...new Set(seleccion.map((c) => c.soporteId))].filter((id) =>
          (items ?? []).every((c) => c.soporteId !== id || seleccion.includes(c)),
        ),
        items: seleccion.map((c) => ({
          fecha: c.fecha ?? fecha,
          monto: c.monto as number,
          hora: c.hora ?? ahora,
          nota: notaDe(c),
        })),
      });
      if (res.ok) {
        const n = res.insertados ?? seleccion.length;
        const rep = res.repetidos ?? 0;
        const borradas = res.fotosBorradas ?? 0;
        setItems(null);
        toast.success(
          (n === 0
            ? "Todas ya estaban registradas."
            : `${n} ${n === 1 ? "consignación agregada" : "consignaciones agregadas"}` +
              (rep > 0 ? `; ${rep} ya ${rep === 1 ? "estaba" : "estaban"}` : "") +
              ".") +
            (borradas > 0
              ? ` Se ${borradas === 1 ? "quitó 1 foto leída" : `quitaron ${borradas} fotos leídas`}.`
              : ""),
        );
        router.refresh();
      } else {
        setError(res.error ?? "No se pudieron guardar.");
      }
    });
  }

  if (cantidadFotos === 0) return null;

  return (
    <Card className="mt-5 p-0">
      <CardHeader className="gap-3 pb-0">
        <CardTitle className="min-w-0 self-center text-text" icono={<Images weight="bold" />}>
          Llenar desde fotos <Contador n={cantidadFotos} aria-hidden className="ml-1 align-middle" />
        </CardTitle>
        {!items && (
          <CardAction className="self-center">
            <IconButton
              label={pending ? "Leyendo…" : `Leer ${cantidadFotos} ${cantidadFotos === 1 ? "foto" : "fotos"}`}
              onClick={leer}
              disabled={pending}
            >
              {pending ? <Spinner className="size-[18px]" aria-hidden /> : <Scan size={18} weight="bold" />}
            </IconButton>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>

      <ErrorNotice message={error} className="mt-3" />

      <AnimatePresence initial={false}>
        {items && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div className="mt-4">
              <div className="flex items-baseline justify-between gap-3">
                <p className="text-body font-medium text-text">
                  {seleccion.length} de {items.length}{" "}
                  {items.length === 1 ? "comprobante" : "comprobantes"}
                </p>
                <p className="tnum shrink-0 text-title font-semibold text-text">
                  {formatCOP(total)}
                </p>
              </div>

              {/* Lista para escoger en cajitas, sin recuadro con borde. */}
              <ScrollArea className="mt-2 overflow-hidden [&>[data-slot=scroll-area-viewport]]:max-h-80">
                <ItemGroup variant="cajitas">
                  {items.map((c, i) => {
                    const utilizable = sirve(c);
                    const activo = marcado(i, c);
                    return (
                      <Fragment key={c.clave}>
                        {i > 0 && <ItemSeparator />}
                        <Item
                          asChild
                          size="sm"
                          role="listitem"
                          className={cn(
                            "flex-nowrap gap-3 px-0 py-2.5 transition-opacity",
                            utilizable ? "cursor-pointer" : "cursor-default",
                            !activo && "opacity-45",
                          )}
                        >
                          <label>
                            <ItemMedia>
                              <Checkbox
                                checked={activo}
                                disabled={!utilizable}
                                onCheckedChange={() => alternar(i)}
                                className="shrink-0"
                                aria-label={`Incluir ${c.monto ? formatCOP(c.monto) : c.nombre ?? "comprobante"}`}
                              />
                            </ItemMedia>
                            <ItemContent className="min-w-0 gap-0 leading-tight">
                              <ItemTitle className="w-full items-baseline justify-between gap-2 leading-tight">
                                <span className="tnum font-semibold text-text">
                                  {utilizable ? formatCOP(c.monto as number) : "Sin monto"}
                                </span>
                                <span className="tnum shrink-0 text-meta font-normal text-faint">
                                  {c.hora ? formatHora(c.hora) : "sin hora"}
                                </span>
                              </ItemTitle>
                              <ItemDescription className="line-clamp-none truncate leading-tight">
                                {!utilizable && (
                                  <span className="text-bad-fg">
                                    {c.error ?? "Ilegible"} ·{" "}
                                  </span>
                                )}
                                {utilizable && !c.seguro && (
                                  <>
                                    {/* El separador va fuera del inline-flex: adentro se
                                        come el espacio final y queda "Revísala ·Depósito". */}
                                    <span className="inline-flex items-center gap-1 font-semibold text-warn-fg">
                                      <Warning size={11} weight="fill" />
                                      Revísala
                                    </span>
                                    {" · "}
                                    {c.fechaRara && (
                                      <>tirilla del {/^\d{4}-\d{2}-\d{2}$/.test(c.fechaRara) ? formatFecha(c.fechaRara) : c.fechaRara}, </>
                                    )}
                                  </>
                                )}
                                {notaDe(c) ?? c.nombre ?? ""}
                              </ItemDescription>
                            </ItemContent>
                          </label>
                        </Item>
                      </Fragment>
                    );
                  })}
                </ItemGroup>
              </ScrollArea>

              {dudosos > 0 && (
                <p className="mt-2 text-meta text-muted">
                  {dudosos === 1
                    ? "1 dudosa: compárala con la foto."
                    : `${dudosos} dudosas: compáralas con la foto.`}
                </p>
              )}
              {fallidos > 0 && (
                <p className="mt-1 text-meta text-muted">
                  {fallidos === 1 ? "1 sin leer: va a mano." : `${fallidos} sin leer: van a mano.`}
                </p>
              )}

              <div className="mt-4 flex items-center gap-2">
                <Button
                  onClick={guardar}
                  disabled={pending || seleccion.length === 0}
                  className="flex-1 sm:flex-none"
                >
                  <Check size={17} weight="bold" />
                  {pending
                    ? "Guardando…"
                    : seleccion.length === 0
                      ? "Guardar"
                      : `Guardar ${seleccion.length}`}
                </Button>
                <IconButton label="Cancelar" onClick={() => setItems(null)} disabled={pending}>
                  <X size={17} />
                </IconButton>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      </CardContent>
    </Card>
  );
}
