import { SignInForm } from "./sign-in-form";

export const metadata = { title: "Sign in | Big Apple Connect Box" };

// The only page that is open to everyone. There is no way to make an account
// here: the owner makes one with scripts/create-operator.ts.
export default function Page() {
  return (
    <main id="main">
      <h1 className="vbg-title">Sign in</h1>
      <SignInForm />
    </main>
  );
}
