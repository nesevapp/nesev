import { type ReactNode, useState } from "react";
import { useQuery, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertCircle, FileCode2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { apiErrorMessage, e1FinanzOnlineQuery, e1XmlUrl, type FinanzOnlineCheck, finanzOnlineCheckQuery, taxXmlUrls, u1FinanzOnlineQuery, u1Urls } from "@/sdk";

/** "XML für FinanzOnline" for a UVA or ZM period. */
export function FinanzOnlineButton({ kind, period, euIn021 = false }: { kind: "uva" | "zm"; period: string; euIn021?: boolean }) {
  const [open, setOpen] = useState(false);
  const check = useQuery({ ...finanzOnlineCheckQuery(kind, period, euIn021), enabled: open });
  return (
    <FinanzOnlinePopover
      label={kind === "uva" ? "UVA" : "ZM"}
      href={kind === "uva" ? taxXmlUrls.uva(period, euIn021) : taxXmlUrls.zm(period)}
      check={check}
      open={open}
      setOpen={setOpen}
    >
      {(fastnr) => (
        <p className="text-xs leading-relaxed text-muted-foreground">
          In FinanzOnline unter <span className="text-foreground">Eingaben → Übermittlungen → Datei-Upload</span> selbst
          hochladen (Steuernummer {fastnr}). Vor dem Absenden die Werte im Protokoll mit dieser Seite vergleichen — die
          Datei ist eine Hilfe, keine Steuerberatung.
          {kind === "uva" && " Die Steuer je Kennzahl und die Zahllast berechnet FinanzOnline selbst."}
          {kind === "zm" && " Beträge in ganzen Euro (kaufmännisch gerundet)."}
        </p>
      )}
    </FinanzOnlinePopover>
  );
}

/** "XML für FinanzOnline" for an annual return. */
export function AnnualFileButton({ form, year }: { form: "u1" | "e1"; year: number }) {
  const [open, setOpen] = useState(false);
  const check = useQuery<FinanzOnlineCheck>({ ...(form === "u1" ? u1FinanzOnlineQuery(year) : e1FinanzOnlineQuery(year)), enabled: open } as UseQueryOptions<FinanzOnlineCheck>);
  return (
    <FinanzOnlinePopover label={form === "u1" ? "U 1" : "E 1"} href={form === "u1" ? u1Urls.xml(year) : e1XmlUrl(year)} check={check} open={open} setOpen={setOpen}>
      {(fastnr) => <AnnualUploadSteps fastnr={fastnr} />}
    </FinanzOnlinePopover>
  );
}

/** Button with the pre-check (run it while `open`), then the file with upload instructions (`children`). */
function FinanzOnlinePopover({
  label,
  href,
  check,
  open,
  setOpen,
  children,
}: {
  label: string;
  href: string;
  check: Pick<UseQueryResult<FinanzOnlineCheck>, "data" | "isPending" | "isError" | "error">;
  open: boolean;
  setOpen: (open: boolean) => void;
  children: (fastnr: string | null) => ReactNode;
}) {
  const data = check.data;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm">
          <FileCode2 /> XML für FinanzOnline
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 space-y-3 text-sm">
        <div className="font-medium">{label}-Datei für FinanzOnline</div>
        {check.isPending ? (
          <p className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Wird geprüft …
          </p>
        ) : check.isError ? (
          <p className="text-destructive">{apiErrorMessage(check.error)}</p>
        ) : data && data.errors.length > 0 ? (
          <div className="space-y-2">
            <p className="text-muted-foreground">Die Datei kann so nicht erstellt werden:</p>
            <ul className="space-y-1.5">
              {data.errors.map((e) => (
                <li key={e} className="flex gap-2 text-danger">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span>{e}</span>
                </li>
              ))}
            </ul>
            {(data.fastnr == null || data.errors.some((e) => e.includes("Einstellungen"))) && (
              <Link to="/settings" search={{ tab: "unternehmen" }} className="inline-block text-xs underline underline-offset-2">
                Einstellungen öffnen
              </Link>
            )}
          </div>
        ) : (
          data && (
            <div className="space-y-3">
              {children(data.fastnr)}
              {data.warnings.length > 0 && (
                <ul className="space-y-1 text-xs text-warning">
                  {data.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              )}
              <Button size="sm" asChild>
                <a href={href} download={data.fileName} onClick={() => setOpen(false)}>
                  <FileCode2 /> {data.fileName}
                </a>
              </Button>
            </div>
          )
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Upload of an annual return (U 1, E 1). Test transmission and protocol: bmf.gv.at → Informationen für Softwarehersteller →
 * Informationen für die Datenstromübermittlung.
 */
function AnnualUploadSteps({ fastnr }: { fastnr: string | null }) {
  return (
    <ol className="list-decimal space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
      <li>
        Datei herunterladen und in FinanzOnline unter <span className="text-foreground">Eingaben → Übermittlungen → Datei-Upload</span> bei den
        Jahreserklärungen hochladen (Steuernummer {fastnr}).
      </li>
      <li>
        Am besten zuerst als <span className="text-foreground">Testübermittlung</span>: Sie wird geprüft, gilt aber nicht als eingebracht. Das
        Ergebnis steht im Protokoll in deinen Nachrichten.
      </li>
      <li>Ohne Fehler: dieselbe Datei als echte Übermittlung senden.</li>
      <li>Eingebracht ist die Erklärung erst, wenn das Protokoll in den Nachrichten es bestätigt. Die Werte dort mit dieser Seite vergleichen.</li>
    </ol>
  );
}
