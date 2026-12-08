import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { SignInForm } from "./sign-in-form";

export const metadata = { title: "Sign in | Big Apple Connect Box" };

// The only page that is open to everyone, and the only one without the
// control plane's sidebar. There is no way to make an account here: the owner
// makes one with scripts/create-operator.ts.
export default function Page() {
  return (
    <main id="main" className="flex min-h-dvh items-center justify-center bg-secondary px-4 py-12">
      <div className="flex w-full max-w-[360px] flex-col gap-6">
        <div className="flex items-center gap-2.5">
          <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary">
            <svg viewBox="0 0 12 12" className="size-3 text-primary-foreground">
              <path d="M6 1.5 11 10.5H1Z" fill="currentColor" />
            </svg>
          </span>
          <div className="leading-tight">
            <p className="text-sm font-semibold text-foreground">Big Apple Connect</p>
            <p className="text-xs text-muted-foreground">Control Plane</p>
          </div>
        </div>
        <Card>
          <CardHeader>
            <h1 className="text-lg font-semibold tracking-tight text-foreground">Sign in</h1>
            <CardDescription>For fleet operators. Accounts are made by the owner.</CardDescription>
          </CardHeader>
          <CardContent>
            <SignInForm />
          </CardContent>
        </Card>
      </div>
    </main>
  );
}
