import { formatHour } from "@/app/fleet";
import { markBoxShipped } from "@/app/shipping-action";
import type { BoxRow } from "@/app/model";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { RESIDENT_QR_SIZE, residentQrPath, residentUrl } from "@/lib/resident-qr";
import { MarkShippedForm } from "./mark-shipped-form";

export function SetupShipping({ box }: { box: BoxRow }) {
  const url = residentUrl(box.setup_code);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Setup &amp; Shipping</CardTitle>
        <CardDescription>Include the setup code or QR code with the box so the resident can check its status.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:gap-6">
        <svg
          aria-hidden="true"
          viewBox={`0 0 ${RESIDENT_QR_SIZE} ${RESIDENT_QR_SIZE}`}
          shapeRendering="crispEdges"
          width="148"
          height="148"
          className="shrink-0 outline outline-border"
        >
          <rect width={RESIDENT_QR_SIZE} height={RESIDENT_QR_SIZE} fill="white" />
          <path fill="black" d={residentQrPath(url)} />
        </svg>
        <div className="flex min-w-0 flex-col items-start gap-3">
          <dl className="flex min-w-0 flex-col gap-2">
            <div>
              <dt className="text-[13px] text-muted-foreground">Setup code</dt>
              <dd className="font-mono text-lg font-semibold tabular-nums">{box.setup_code}</dd>
            </div>
            <div>
              <dt className="text-[13px] text-muted-foreground">Resident link</dt>
              <dd>
                <a href={url} className="font-mono text-xs break-all underline underline-offset-4 tabular-nums">{url}</a>
              </dd>
            </div>
          </dl>
          {box.shipped_at && (
            <p className="text-[13px] text-muted-foreground">
              Shipped <time dateTime={box.shipped_at} className="font-mono tabular-nums">{formatHour(box.shipped_at)}</time>
            </p>
          )}
          <MarkShippedForm action={markBoxShipped} boxKey={box.key} alreadyShipped={box.shipped_at !== null} />
        </div>
      </CardContent>
    </Card>
  );
}
