"use strict";
// Shared by the stage and the phone page (the stage loads a copy from ../phone/).
// Every call: asks all receivers for the smallest jitter buffer, optionally caps the
// outgoing video, and returns per-connection numbers (path, round trip, buffering).

const RELAY_CITY = { "twilio.com": "Twilio (nearest, AU)", cae1: "Canada", usw2: "US West", use1: "US East", eu1: "Europe", eu4: "Europe", "obs.ninja": "Canada" };
function relayName(url) {
  if (!url) return "relay";
  const host = String(url).replace(/^turns?:/, "").split(/[:?]/)[0];
  const key = Object.keys(RELAY_CITY).find((k) => host.includes(k));
  return "relay " + (key ? RELAY_CITY[key] : host);
}

const _prevBuf = new Map(); // stats id -> { delay, count }
const _prevConceal = new Map(); // stats id -> { concealed, total }
// Share of received audio Chrome had to make up (lost and not rebuilt) since the last call, in %.
function concealedPct(r) {
  if (r.concealedSamples == null || !r.totalSamplesReceived) return null;
  const prev = _prevConceal.get(r.id) || { concealed: 0, total: 0 };
  _prevConceal.set(r.id, { concealed: r.concealedSamples, total: r.totalSamplesReceived });
  const dt = r.totalSamplesReceived - prev.total;
  return dt > 0 ? Math.round(((r.concealedSamples - prev.concealed) / dt) * 1000) / 10 : null;
}
function bufMs(r) {
  if (!r || !r.jitterBufferEmittedCount) return null;
  const prev = _prevBuf.get(r.id);
  _prevBuf.set(r.id, { delay: r.jitterBufferDelay, count: r.jitterBufferEmittedCount });
  if (prev && r.jitterBufferEmittedCount > prev.count) {
    return Math.round(((r.jitterBufferDelay - prev.delay) / (r.jitterBufferEmittedCount - prev.count)) * 1000);
  }
  return Math.round((r.jitterBufferDelay / r.jitterBufferEmittedCount) * 1000);
}

// "red" when audio redundancy was negotiated (first codec on the m=audio line of the answer), else e.g. "opus".
function firstAudioCodec(pc) {
  const d = pc.localDescription && pc.localDescription.type === "answer" ? pc.localDescription : pc.remoteDescription;
  const sdp = d && d.sdp;
  if (!sdp) return null;
  const m = sdp.match(/^m=audio \S+ \S+ (\d+)/m);
  const map = m && sdp.match(new RegExp(`^a=rtpmap:${m[1]} ([^/\\r\\n]+)`, "m"));
  return map ? map[1].toLowerCase() : null;
}

async function tuneAndMeasure(vdo, sendVideo) {
  const out = [];
  if (!vdo || !vdo.connections) return out;
  for (const [uuid, conns] of vdo.connections) {
    for (const type of ["viewer", "publisher"]) {
      const c = conns && conns[type];
      if (!c || !c.pc || c.pc.connectionState === "closed") continue;
      const pc = c.pc;

      // 1. smallest receive buffer the browser will allow
      for (const r of pc.getReceivers()) {
        try {
          if ("jitterBufferTarget" in r) { if (r.jitterBufferTarget !== 0) r.jitterBufferTarget = 0; }
          else if ("playoutDelayHint" in r) { if (r.playoutDelayHint !== 0) r.playoutDelayHint = 0; }
        } catch { /* older browser */ }
      }

      // 2. cap outgoing video (stage only). sendVideo may be one setting or a function(uuid) -> setting,
      //    so George's phone and the OBS programme feed can get different quality.
      const sv = typeof sendVideo === "function" ? sendVideo(uuid) : sendVideo;
      if (sv && type === "publisher") {
        const sendVideo = sv;
        for (const s of pc.getSenders()) {
          if (!s.track || s.track.kind !== "video") continue;
          try {
            const p = s.getParameters();
            if (!p.encodings || !p.encodings.length) continue;
            const e = p.encodings[0];
            const dp = sendVideo.degradation || "maintain-resolution";
            if (e.maxBitrate !== sendVideo.maxBitrate || e.maxFramerate !== sendVideo.maxFramerate ||
                e.scaleResolutionDownBy !== sendVideo.scale || p.degradationPreference !== dp) {
              e.maxBitrate = sendVideo.maxBitrate;
              e.maxFramerate = sendVideo.maxFramerate;
              e.scaleResolutionDownBy = sendVideo.scale;
              p.degradationPreference = dp;   // cartoon: keep the picture size, drop frames if squeezed
              await s.setParameters(p);
            }
          } catch { /* not negotiated yet; try next round */ }
        }
      }

      // 3. measure
      let st;
      try { st = await pc.getStats(); } catch { continue; }
      const byId = new Map();
      st.forEach((r) => byId.set(r.id, r));
      let pair = null;
      st.forEach((r) => { if (r.type === "transport" && r.selectedCandidatePairId) pair = byId.get(r.selectedCandidatePairId); });
      if (!pair) st.forEach((r) => { if (!pair && r.type === "candidate-pair" && r.nominated && r.state === "succeeded") pair = r; });
      const loc = pair && byId.get(pair.localCandidateId);
      const rem = pair && byId.get(pair.remoteCandidateId);
      let path = "connecting";
      if (loc && rem) {
        if (loc.candidateType === "relay") path = relayName(loc.url) + (loc.relayProtocol ? ` (${loc.relayProtocol})` : "");
        else if (rem.candidateType === "relay") path = "far end relayed";
        else path = "direct";
      }
      const item = { uuid, type, streamID: c.streamID || "", path, rtt: pair && pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null };
      st.forEach((r) => {
        if (r.type !== "inbound-rtp") return;
        if (r.kind === "audio") {
          item.audioBuf = bufMs(r);
          if (r.jitterBufferTargetDelay != null && r.jitterBufferEmittedCount) {
            item.audioTarget = Math.round((r.jitterBufferTargetDelay / r.jitterBufferEmittedCount) * 1000);
          }
          const got = r.packetsReceived || 0, lost = r.packetsLost || 0;
          item.audioLoss = got + lost ? Math.round((lost / (got + lost)) * 1000) / 10 : 0;
          item.audioConcealed = concealedPct(r);
          // getStats names the codec INSIDE red (opus), so read the negotiated first audio codec from the SDP.
          item.audioCodec = firstAudioCodec(pc);
        }
        if (r.kind === "video") {
          item.videoBuf = bufMs(r);
          item.size = r.frameWidth ? `${r.frameWidth}x${r.frameHeight}` : null;
          item.fps = r.framesPerSecond != null ? Math.round(r.framesPerSecond) : null;
        }
      });
      out.push(item);
    }
  }
  return out;
}
