// Any address the site doesn't have (exported as 404.html, which the web
// server answers with): the way back.

import Link from "next/link";

export default function NotFound() {
  return (
    <main className="lost">
      <section className="card">
        <h1>There&apos;s nothing at this address</h1>
        <p className="muted">The link may be old or mistyped.</p>
        <p className="lost-acts">
          <Link className="btn" href="/">
            ← AlgoAlgo&apos;s home page
          </Link>
          <Link className="btn" href="/assets">
            Every Algorand asset
          </Link>
        </p>
      </section>
    </main>
  );
}
