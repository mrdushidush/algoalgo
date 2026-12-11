"use client";

// One panel's crash stays in that panel. Without this, a single malformed row
// from the feed unmounts the whole page, and since the next snapshot replays
// the same rows, it stays blank. The panel tries again after a few seconds
// (by then the row has usually scrolled out of the last hour's window).

import { Component, type ReactNode } from "react";

const RETRY_MS = 5000;

type Props = { name: string; children: ReactNode; quiet?: boolean };

export class Boundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };
  private timer: ReturnType<typeof setTimeout> | undefined;

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error(`[adx] the ${this.props.name} panel failed; retrying in ${RETRY_MS / 1000} s`, error);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.setState({ failed: false }), RETRY_MS);
  }

  componentWillUnmount() {
    clearTimeout(this.timer);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.quiet) return null;
    return (
      <section className="card panel-failed" role="status">
        The {this.props.name} hit a row it couldn&apos;t draw. Trying again…
      </section>
    );
  }
}
