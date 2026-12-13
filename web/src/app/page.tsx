"use client";

import { AssetTable } from "@/components/AssetTable";
import { BlockStrip } from "@/components/BlockStrip";
import { Boundary } from "@/components/Boundary";
import { FocusBar } from "@/components/FocusBar";
import { Heartbeat } from "@/components/Heartbeat";
import { HotList } from "@/components/HotList";
import { Pond } from "@/components/Pond";
import { Shell } from "@/components/Shell";
import { Tape } from "@/components/Tape";
import { Tiles } from "@/components/Tiles";

export default function Home() {
  return (
    <Shell>
      <Boundary name="heartbeat" quiet>
        <Heartbeat />
      </Boundary>
      <Boundary name="tiles">
        <Tiles />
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
    </Shell>
  );
}
