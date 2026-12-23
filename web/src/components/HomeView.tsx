"use client";

// The home page, live (app/page.tsx gives it its metadata).

import { AssetTable } from "@/components/AssetTable";
import { BlockStrip } from "@/components/BlockStrip";
import { Boundary } from "@/components/Boundary";
import { FocusBar } from "@/components/FocusBar";
import { Heartbeat } from "@/components/Heartbeat";
import { HotList } from "@/components/HotList";
import { Movers } from "@/components/Movers";
import { Pond } from "@/components/Pond";
import { Shell } from "@/components/Shell";
import { SiteAbout } from "@/components/SiteAbout";
import { Tape } from "@/components/Tape";
import { Tiles } from "@/components/Tiles";

export function HomeView() {
  return (
    <Shell>
      {/* The page's heading for screen readers and search engines; the
          header's logo says it to the eye. */}
      <h1 className="sr-only">AlgoAlgo: every swap on Algorand&apos;s DEXes, live</h1>
      <p className="pitch">Live prices, charts and every trade for every coin on Algorand&apos;s DEXes. Free, no sign-up.</p>
      <Boundary name="heartbeat" quiet>
        <Heartbeat />
      </Boundary>
      <Boundary name="tiles">
        <Tiles />
      </Boundary>
      <Boundary name="movers">
        <Movers />
      </Boundary>
      <Boundary name="block strip">
        <BlockStrip />
      </Boundary>
      <Boundary name="followed asset">
        <FocusBar />
      </Boundary>
      <div className="main">
        <div className="left">
          <Boundary name="pond">
            <Pond />
          </Boundary>
          <Boundary name="hot list">
            <HotList />
          </Boundary>
        </div>
        <Boundary name="tape">
          <Tape />
        </Boundary>
      </div>
      <Boundary name="asset table">
        <AssetTable />
      </Boundary>
      <SiteAbout />
    </Shell>
  );
}
