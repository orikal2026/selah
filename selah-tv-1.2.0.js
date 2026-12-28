(function (boot, policy) { // EasyTube 1.2.0 for LG TVs. Made by tools/tv/build.js
const VERSION = "1.2.0";
// Until the room is there, the screen is dark, and YouTube's own opening is not seen.
const dark = new CSSStyleSheet();
dark.replaceSync('html, body { background: #0b0c10 !important; } body > :not(#selah) { visibility: hidden !important; }');
document.adoptedStyleSheets = [...document.adoptedStyleSheets, dark];
// The TV page would be answered in its own way. The rest of the code knows the answers of the web page.
function askAsWeb() {
  const context = window.ytcfg?.data_?.INNERTUBE_CONTEXT;
  if (!context) return null;
  const day = new Date(Date.now() - 4 * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
  return { ...context, client: { ...context.client, clientName: 'WEB', clientVersion: `2.${day}.01.00` } };
}
const trust = (text) => (policy ? policy.createHTML(text) : text);
Object.defineProperty(Element.prototype, 'selahHtml', { set(text) { this.innerHTML = trust(text); } });
// Runs inside the YouTube page, before its own code.
// The player learns which ads to show from the JSON that describes the video,
// so removing those fields means the ads never load.

(() => {
  const { parse, stringify } = JSON; // the originals, before they are wrapped below

  // YouTube's names for ads in the description of a video: adPlacements, adSlots, playerAds,
  // adBreakHeartbeatParams. By pattern, so that a new one of the family is caught too.
  const AD_FIELD = /^(ad|playerAd)(s$|[A-Z])/;
  const adFieldsOf = (response) => Object.keys(response).filter((name) => AD_FIELD.test(name));
  // Only lists count: adBreakHeartbeatParams is a text that is there without ads too.
  const hasAds = (response) =>
    adFieldsOf(response).some((name) => Array.isArray(response[name]) && response[name].length > 0);

  function removeAdFields(response) {
    if (!response || typeof response !== 'object') return false;
    const found = hasAds(response);
    for (const name of adFieldsOf(response)) delete response[name];
    return found;
  }

  // Videos we asked for without ads (see withNoAds). The server answers those
  // with an order to start muted, which the user never asked for.
  const requestedWithoutAds = new Set();

  function keepSound(response) {
    if (!requestedWithoutAds.has(response?.videoDetails?.videoId)) return;
    delete response.playerConfig?.audioConfig?.muteOnStart;
  }

  function removeShortsAds(data) {
    if (!Array.isArray(data.entries)) return false;
    const kept = data.entries.filter(
      (entry) => !entry?.command?.reelWatchEndpoint?.adClientParams?.isAd
    );
    if (kept.length === data.entries.length) return false;
    data.entries = kept;
    return true;
  }

  function clean(data) {
    if (!data || typeof data !== 'object') return data;
    try {
      let found = false;
      // Some endpoints return a list of responses instead of a single one.
      for (const item of Array.isArray(data) ? data.slice(0, 10) : [data]) {
        if (!item || typeof item !== 'object') continue;
        for (const response of [item, item.playerResponse]) {
          const hadAds = removeAdFields(response);
          if (hadAds) found = true;
          keepSound(response);
          checkAnswer(response, hadAds);
        }
        if (removeShortsAds(item)) found = true;
      }
      if (found) document.dispatchEvent(new CustomEvent('yt-adblock-blocked'));
    } catch {
      // Never break the page because of an unexpected shape.
    }
    return data;
  }

  // Removing the ads is not enough: once the server has planned an ad, it holds the video
  // back for about as long as the ad would have taken. So the request itself is changed,
  // and then the server plans no ads. YouTube changes things, so there is a list of ways
  // to do it ("methods"). The one in use is watched, and replaced when it stops working.
  const BUILT_IN = [
    { kind: 'params', value: 'eAFgAQ' },
    { kind: 'params', value: 'eAE=' },
  ];

  const DAY = 24 * 60 * 60 * 1000;
  const isTopPage = window === window.top;

  // --- What we know about the methods ---
  // { method: the one in use, extra: more of them from the public list, backupUntil }
  // Kept in localStorage because it is needed before the first request, and the
  // extension's own storage answers too late. content.js keeps the two in step.

  function readStored(key, fallback) {
    try {
      return parse(localStorage.getItem(key)) ?? fallback;
    } catch {
      return fallback; // storage is blocked, or not ours
    }
  }
  function store(key, value) {
    try {
      localStorage.setItem(key, stringify(value));
    } catch {
      // See above.
    }
  }

  const engine = () => readStored('ypl-engine', {});
  const tellExtension = (message) =>
    document.dispatchEvent(new CustomEvent('yt-adblock-engine', { detail: stringify(message) }));
  function changeEngine(changes) {
    const changed = { ...engine(), ...changes };
    store('ypl-engine', changed);
    tellExtension({ type: 'save', engine: changed });
  }

  const nameOf = ({ kind, value }) => `${kind}:${value}`;
  const currentMethod = () => engine().method ?? BUILT_IN[0];
  // Backup mode: no method works, so only the ads are removed. Still no ads, but some
  // videos wait a few seconds. After a day everything is tried again.
  const inBackupMode = () => (engine().backupUntil ?? 0) > Date.now();

  // --- Using a method ---

  // "params" is a base64 list of fields. YouTube may already have put its own there, such
  // as the language, so ours is added at the end instead of replacing them.
  function joinParams(params, ours) {
    const toBytes = (text) => atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    let bytes = toBytes(ours);
    try {
      if (params) bytes = toBytes(decodeURIComponent(params)) + bytes;
    } catch {
      // Not what we expected; then only ours.
    }
    return encodeURIComponent(btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_'));
  }

  // "body" is the whole request, "request" the part of it that asks for the video.
  function applyMethod(body, request, { kind, value }) {
    if (kind === 'params') request.params = joinParams(request.params, value);
    if (kind === 'screen') {
      // A copy, because the page uses the same context for its other requests.
      body.context = { ...body.context, client: { ...body.context?.client, clientScreen: value } };
    }
  }

  // --- Trying a method in the background ---

  let sample = null; // the last request for a video as YouTube wrote it, as text

  function sampleRequest() {
    if (sample) return parse(sample);
    const { INNERTUBE_CONTEXT: context, STS: signatureTimestamp } = window.ytcfg?.data_ ?? {};
    const videoId = document.querySelector('.html5-video-player')?.getVideoData?.().video_id;
    if (!context || !videoId || !signatureTimestamp) return null;
    const playbackContext = { contentPlaybackContext: { signatureTimestamp } };
    return parse(stringify({ context, videoId, playbackContext }));
  }

  // 'works', 'ignored' (ads are planned anyway), 'refused', or 'unknown'.
  // Without a method: asks the regular way.
  async function tryMethod(method) {
    const body = sampleRequest();
    if (!body) return 'unknown';
    if (method) applyMethod(body, body, method);
    try {
      const answer = await fetch('/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      const response = parse(await answer.text());
      const status = response.playabilityStatus?.status;
      if (status === 'OK') return hasAds(response) ? 'ignored' : 'works';
      return status === 'ERROR' || status === 'UNPLAYABLE' || answer.status === 400 ? 'refused' : 'unknown';
    } catch {
      return 'unknown'; // no connection
    }
  }

  function askForNewMethods() {
    return new Promise((resolve) => {
      const done = () => {
        document.removeEventListener('yt-adblock-methods', done);
        resolve();
      };
      document.addEventListener('yt-adblock-methods', done);
      setTimeout(done, 9000);
      tellExtension({ type: 'findMethods' });
    });
  }

  // If even a regular request is refused, the test says nothing about the methods.
  async function canAskRegularly() {
    const isFine = async () => ['works', 'ignored'].includes(await tryMethod(null));
    if (await isFine()) return true;
    if (!sample) return false;
    sample = null; // it may be too old by now; a new one is made instead
    return isFine();
  }

  // Called when the method in use seems broken. Returns what came out of it:
  // 'works' (false alarm), 'fixed', 'backup' or 'unknown'.
  let search = null;
  const findMethod = () => (search ??= searchMethod().finally(() => (search = null)));

  async function searchMethod() {
    const first = await tryMethod(currentMethod());
    if (first === 'works' || first === 'unknown') return first;
    if (first === 'refused' && !(await canAskRegularly())) return 'unknown';
    const tried = new Set([nameOf(currentMethod())]);
    for (const round of ['known', 'new']) {
      if (round === 'new') await askForNewMethods();
      for (const method of [...BUILT_IN, ...(engine().extra ?? [])]) {
        if (tried.has(nameOf(method))) continue;
        tried.add(nameOf(method));
        if ((await tryMethod(method)) !== 'works') continue;
        changeEngine({ method, backupUntil: 0, changedAt: Date.now() });
        return 'fixed';
      }
    }
    changeEngine({ backupUntil: Date.now() + DAY });
    return 'backup';
  }

  // --- Watching the answers to our requests ---

  let waitingFor = null; // { id, askedAt, since, wasHidden }: the last video we asked for
  const leaveAlone = new Set(readStored('ypl-leave-alone', [])); // videos to ask for the regular way

  function checkAnswer(response, hadAds) {
    const status = response?.playabilityStatus?.status;
    if (!waitingFor || !status) return;
    const id = response.videoDetails?.videoId; // refused requests come back without it
    if (id && id !== waitingFor.id) return;
    if (status === 'ERROR' || status === 'UNPLAYABLE') {
      investigate(waitingFor.id);
      waitingFor = null;
    } else if (status === 'OK' && id && !waitingFor.isAnswered) {
      waitingFor.isAnswered = true;
      waitingFor.hadAds = hadAds;
      if (!isTopPage) return;
      // Stored, because every video may be opened on a new page.
      const ignored = hadAds ? readStored('ypl-ignored', 0) + 1 : 0;
      store('ypl-ignored', ignored >= 2 ? 0 : ignored);
      if (ignored >= 2) findMethod();
    }
  }

  // Refused. Is it because of us, or is the video really unavailable? The regular page of
  // the video knows.
  const investigated = new Set();
  async function investigate(id) {
    if (!isTopPage || investigated.has(id)) return;
    investigated.add(id);
    const page = await fetch(`/watch?v=${encodeURIComponent(id)}`).then((answer) => answer.text(), () => '');
    if (page.match(/"playabilityStatus":\{"status":"(\w+)"/)?.[1] !== 'OK') return;
    const result = await findMethod();
    if (result === 'works' || result === 'unknown') {
      // The test can't explain it. If it happens again, better slow than refused.
      const isSecond = Date.now() - readStored('ypl-last-refused', 0) < DAY;
      store('ypl-last-refused', Date.now());
      if (isSecond) changeEngine({ backupUntil: Date.now() + DAY });
    }
    recover(id);
  }

  // Opens this one video the regular way, so that it surely plays.
  function recover(id) {
    if (leaveAlone.has(id)) return; // tried already; never go in circles
    leaveAlone.add(id);
    store('ypl-leave-alone', [...leaveAlone].slice(-20));
    const onItsPage = location.pathname === '/watch' && location.search.includes(id);
    if (onItsPage) setTimeout(() => location.reload(), 300); // content.js saves the change first
    else document.querySelector('.html5-video-player')?.loadVideoById?.(id);
  }

  // The other way to fail: the request is accepted, but the video never starts. One such
  // video can be a network problem. Two that start at once when asked for the regular way
  // are not.
  const STUCK_AFTER = 12_000;
  const STUCK_WITH_ADS = 40_000; // then the server makes us wait, and asking again starts that over
  const BUFFERING = 3;
  let retried = null; // { id, at }

  function watchStart() {
    if (!waitingFor && !retried) return;
    const player = document.querySelector('.html5-video-player');
    const video = player?.querySelector('video');
    if (!video) return;
    const id = player.getVideoData?.().video_id;
    const now = Date.now();
    const started = video.currentTime > 0.2;

    if (retried && id === retried.id && started) {
      if (now - retried.at < 30_000) {
        const isSecond = now - readStored('ypl-last-stuck', 0) < DAY;
        store('ypl-last-stuck', now);
        if (isSecond) changeEngine({ backupUntil: now + DAY });
      }
      retried = null;
    }

    if (!waitingFor || id !== waitingFor.id) return;
    waitingFor.wasHidden ||= document.hidden;
    if (started) {
      if (!waitingFor.wasHidden) tellExtension({ type: 'start', ms: now - waitingFor.askedAt });
      waitingFor = null;
    } else if (document.hidden || !navigator.onLine || player.getPlayerState?.() !== BUFFERING) {
      waitingFor.since = now;
    } else if (now - waitingFor.since > (waitingFor.hadAds ? STUCK_WITH_ADS : STUCK_AFTER)) {
      waitingFor = null;
      leaveAlone.add(id);
      retried = { id, at: now };
      player.loadVideoById(id);
    }
  }
  if (isTopPage) setInterval(watchStart, 250);

  // --- Messages from the extension ---

  document.addEventListener('yt-adblock-set', ({ detail }) => {
    const message = parse(detail);
    if (message.engine) store('ypl-engine', message.engine);
    if (message.areMethodsNew) document.dispatchEvent(new CustomEvent('yt-adblock-methods'));
    if (message.adWasShown && isTopPage && !inBackupMode()) findMethod();
    // "Check now" in the menu
    if (message.check && isTopPage) {
      if (inBackupMode()) changeEngine({ backupUntil: 0 });
      findMethod().then((result) => tellExtension({ type: 'checked', result }));
    }
  });

  // Finds the player request inside a request body. Shorts are left out: they
  // use the same kind of request, but fail to load with the extra value.
  function findPlayerRequest(body) {
    // Moving between videos wraps the player request inside a bigger one.
    const request = body?.playerRequest ? body.watchNextRequest && body.playerRequest : body;
    const playback = request?.playbackContext?.contentPlaybackContext;
    if (!request?.videoId || !playback) return null;
    // The address bar may still show the previous page, so prefer the request's own URL.
    const url = playback.currentUrl ?? location.pathname;
    return url.startsWith('/shorts') ? null : request;
  }

  // The silent preview that plays when hovering over a thumbnail.
  const isPreview = (request) => Boolean(request.params?.startsWith('YAHIAQ'));

  const changedRequests = new WeakSet();

  JSON.stringify = new Proxy(JSON.stringify, {
    apply: (fn, self, args) => {
      const request = findPlayerRequest(args[0]);
      if (request && !changedRequests.has(request)) {
        if (isTopPage && !isPreview(request)) sample = stringify({ ...request, context: args[0].context });
        if (isPreview(request) || leaveAlone.has(request.videoId) || inBackupMode()) {
          requestedWithoutAds.delete(request.videoId); // previews should stay muted
        } else {
          changedRequests.add(request);
          requestedWithoutAds.add(request.videoId);
          const now = Date.now();
          waitingFor = { id: request.videoId, askedAt: now, since: now, wasHidden: document.hidden };
          applyMethod(args[0], request, currentMethod());
        }
      }
      return Reflect.apply(fn, self, args);
    },
  });

  // The first video on a page is chosen before we can ask for no ads. If it came
  // with ads, have the player request it again, this time through the hook above.
  function requestAgain(response) {
    const videoId = response.videoDetails?.videoId;
    if (!videoId || location.pathname !== '/watch' || inBackupMode() || leaveAlone.has(videoId)) return;
    // Links with a start time and half-watched videos can get stuck if they are
    // requested again, so they keep the short wait instead.
    if (response.playerConfig?.playbackStartConfig?.startSeconds > 0) return;

    const timer = setInterval(() => {
      const current = new URLSearchParams(location.search).get('v');
      if (current !== videoId) return clearInterval(timer);

      const player = document.querySelector('.html5-video-player');
      // A tab opened in the background must not start playing by itself.
      if (!player?.loadVideoById || document.hidden) return;

      clearInterval(timer);
      const started = player.querySelector('video')?.currentTime > 0.1;
      if (!started) player.loadVideoById(videoId);
    }, 20);
  }

  // Data loaded while browsing.
  JSON.parse = new Proxy(JSON.parse, {
    apply: (fn, self, args) => clean(Reflect.apply(fn, self, args)),
  });
  Response.prototype.json = new Proxy(Response.prototype.json, {
    apply: (fn, self, args) => Reflect.apply(fn, self, args).then(clean),
  });

  // Data embedded in the HTML of the first page.
  let initial;
  Object.defineProperty(window, 'ytInitialPlayerResponse', {
    configurable: true,
    enumerable: true,
    get: () => initial,
    set: (value) => {
      const hasAds = value?.adSlots?.length || value?.playerAds?.length;
      initial = clean(value);
      if (hasAds) requestAgain(value);
    },
  });
})();

;
// The sound path of the equalizer and the volume boost.
//
//   preamp > 6 filters > boost > [bass | everything else] > limiter > soft edge
//
// The bass is controlled separately, so a loud kick doesn't push the singer down.
// The limiter then keeps the total under the maximum, and the soft edge rounds the few
// peaks that are too fast for it, where a plain cut would crackle.

function buildSoundChain(context, frequencies) {
  const REACH = 4; // the soft edge accepts peaks of up to 4 times the maximum
  const LIMIT = -3; // dB; where the limiter starts to hold the sound back
  const LIFT = 2; // dB; added after the limiter when boosting, to use the space it left
  const last = frequencies.length - 1;
  const input = new GainNode(context);
  const output = new GainNode(context);
  const preamp = new GainNode(context);
  const filters = frequencies.map((frequency, index) => {
    const type = index === 0 ? 'lowshelf' : index === last ? 'highshelf' : 'peaking';
    return new BiquadFilterNode(context, { type, frequency: index === 0 ? 85 : frequency, Q: 0.8, gain: 0 });
  });
  const boost = new GainNode(context);

  // Two halves that add up to the original sound (Linkwitz-Riley, 4th order).
  const CROSSOVER = 150;
  const half = (type) => [0, 1].map(() => new BiquadFilterNode(context, { type, frequency: CROSSOVER, Q: -3.01 }));
  const [low, high] = [half('lowpass'), half('highpass')];
  const lowControl = new DynamicsCompressorNode(context, { attack: 0.012, release: 0.22, knee: 6 });
  const highControl = new DynamicsCompressorNode(context, { attack: 0.004, release: 0.16, knee: 6 });
  const lowLevel = new GainNode(context);
  const highLevel = new GainNode(context);

  const limiter = new DynamicsCompressorNode(context, { threshold: LIMIT, ratio: 20, attack: 0.001, release: 0.1, knee: 0 });
  const limiterLevel = new GainNode(context);
  const edge = new WaveShaperNode(context, { curve: softEdge(), oversample: '4x' });
  const processed = new GainNode(context, { gain: 0 });
  const untouched = new GainNode(context, { gain: 1 });

  const chain = (...nodes) => nodes.reduce((from, to) => from.connect(to));
  chain(input, preamp, ...filters, boost);
  chain(boost, ...low, lowControl, lowLevel, limiter);
  chain(boost, ...high, highControl, highLevel, limiter);
  chain(limiter, limiterLevel, edge, processed, output);
  chain(input, untouched, output);

  // Straight up to 80%, then bends and never reaches 100%.
  function softEdge() {
    const KNEE = 0.8;
    const TOP = 0.95;
    return Float32Array.from({ length: 8193 }, (_, index) => {
      const value = (index / 4096 - 1) * REACH;
      const size = Math.abs(value);
      const bent = size <= KNEE ? size : KNEE + (TOP - KNEE) * Math.tanh((size - KNEE) / (TOP - KNEE));
      return Math.sign(value) * bent;
    });
  }
  preamp.channelCountMode = 'max';

  // Browsers make a compressor's output louder by themselves. This undoes it, so that
  // only the boost decides the volume. (The formula is in the Web Audio standard.)
  function ownGain(threshold, ratio, knee) {
    const linear = (decibels) => 10 ** (decibels / 20);
    const full = threshold + knee + (0 - threshold - knee) / ratio - knee * (1 - 1 / ratio) * 0.5;
    return linear(-Math.min(0, full)) ** 0.6;
  }

  function control(node, level, [threshold, ratio, makeup], glide) {
    glide(node.threshold, threshold);
    glide(node.ratio, ratio);
    glide(level.gain, 10 ** (makeup / 20) / ownGain(threshold, ratio, node.knee.value));
  }

  const probe = Float32Array.from({ length: 60 }, (_, index) => 30 * (16000 / 30) ** (index / 59));
  function loudestGain(bands) {
    const total = new Float32Array(probe.length).fill(1);
    const [size, phase] = [new Float32Array(probe.length), new Float32Array(probe.length)];
    bands.forEach((gain, index) => {
      const { type, frequency, Q } = filters[index];
      new BiquadFilterNode(context, { type, frequency: frequency.value, Q: Q.value, gain }).getFrequencyResponse(probe, size, phase);
      size.forEach((value, at) => (total[at] *= value));
    });
    return 20 * Math.log10(Math.max(1, ...total));
  }

  function tune({ bands, volume, night, active }, glide) {
    glide(processed.gain, active ? 1 : 0);
    glide(untouched.gain, active ? 0 : 1);
    if (!active) return;
    // Half of what the equalizer adds is taken off everything first. That leaves room
    // for the raised notes, and the song still sounds as loud as before.
    glide(preamp.gain, 10 ** (-loudestGain(bands) / 2 / 20));
    bands.forEach((gain, index) => glide(filters[index].gain, gain));
    glide(boost.gain, volume / 100);
    control(lowControl, lowLevel, night ? [-34, 4, 9] : [-5, 4, 0], glide);
    control(highControl, highLevel, night ? [-32, 3.5, 10] : [-4, 2.5, 0], glide);
    const lift = LIFT * Math.min(1, (volume - 100) / 50); // comes in gradually, without a jump
    glide(limiterLevel.gain, 10 ** (lift / 20) / ownGain(LIMIT, 20, 0) / REACH);
  }

  return { input, output, tune };
}

;
// Pure text work for lyrics: guessing the song from a video title, choosing the best
// match, and reading the timed format ("[01:23.45] words").

const LyricsText = (() => {
  const NOISE =
    /official|video|audio|lyrics?|visuali[sz]er|remaster|\bprod\b|\bhd\b|\b4k\b|\bm\/?v\b|קליפ|רשמי|מילים|אודיו|וידאו|הפקה/i;

  const clean = (text) =>
    text
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '') // unseen marks of direction
      .replace(/[([{【][^)\]}】]*[)\]}】]/g, (part) => (NOISE.test(part) ? ' ' : part))
      .replace(/\s(?:ft|feat|featuring)\.?\s.*$/i, ' ')
      .replace(/\s*[|｜].*$/, ' ')
      .replace(/["“”״]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  // Only letters and digits, without accents, for comparing names.
  const simplify = (text) =>
    text
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();

  function guessSong({ title, author }) {
    const channel = author.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();
    const [first, ...rest] = clean(title).split(/\s+[-–—]\s+/);
    return rest.length
      ? { artist: clean(first), track: clean(rest.join(' - ')) }
      : { artist: channel, track: first };
  }

  const similar = (a, b) => {
    const [x, y] = [simplify(a), simplify(b)];
    return Boolean(x && y) && (x === y || ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `));
  };

  // Titles come as "artist - song" and also as "song - artist".
  function pickBest(results, { artist, track }, duration) {
    const fits = ({ track: t, artist: a }) =>
      (similar(t, track) && similar(a, artist)) || (similar(t, artist) && similar(a, track));
    const distance = (item) => (duration ? Math.abs(item.duration - duration) : 0);
    return (
      results
        .filter((item) => (item.synced || item.plain) && fits(item))
        .sort((a, b) => Boolean(b.synced) - Boolean(a.synced) || distance(a) - distance(b))[0] ?? null
    );
  }

  function parseSynced(text) {
    const lines = [];
    for (const row of text.split('\n')) {
      const stamps = [...row.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
      const words = row.replace(/\[[^\]]*\]/g, '').trim();
      for (const [, minutes, seconds] of stamps) {
        lines.push({ time: Number(minutes) * 60 + Number(seconds), words });
      }
    }
    return lines.sort((a, b) => a.time - b.time);
  }

  return { guessSong, pickBest, parseSynced, similar };
})();

;
// Reads new ways of asking for a video without ads out of uBlock Origin's public filter
// list. Only two kinds of short values are taken from it, and only if they look exactly
// as expected. Nothing from the list is ever run.

const METHOD_KINDS = {
  params: /^[A-Za-z0-9_-]{3,40}={0,2}$/, // a value for the request's "params"
  screen: /^[A-Z][A-Z_]{2,29}$/, // a value for "clientScreen"
};

const isMethod = (method) => Boolean(METHOD_KINDS[method?.kind]?.test(method.value));

function readMethods(text) {
  const found = new Map();
  for (const line of text.split('\n')) {
    // Lines with "!" in front are comments, among them methods that stopped working.
    if (!/^[\w.,-]*youtube\.com\S*##\+js\(/.test(line)) continue;
    for (const [, name, raw] of line.matchAll(/"(params|clientScreen)"\s*:\s*"([^"]{1,60})"/g)) {
      const method = { kind: name === 'params' ? 'params' : 'screen', value: raw.replace(/%3D/gi, '=') };
      if (isMethod(method)) found.set(`${method.kind}:${method.value}`, method);
    }
  }
  return [...found.values()].slice(0, 12);
}

;
// Shared by the page and the popup: which color leads in a picture.

// Hue of the picture in OKLCH, weighted towards its colorful parts. Null when gray.
function mainHue(paint, width, height) {
  const { data } = paint.getImageData(0, 0, width, height);
  let sumA = 0;
  let sumB = 0;
  let weights = 0;
  const linear = (value) => (value / 255) ** 2.2;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [linear(data[i]), linear(data[i + 1]), linear(data[i + 2])];
    const l = Math.cbrt(0.4122 * r + 0.5363 * g + 0.0515 * b);
    const m = Math.cbrt(0.2119 * r + 0.6807 * g + 0.1074 * b);
    const s = Math.cbrt(0.0883 * r + 0.2817 * g + 0.63 * b);
    const labA = 1.978 * l - 2.4286 * m + 0.4506 * s;
    const labB = 0.0259 * l + 0.7828 * m - 0.8087 * s;
    const weight = Math.hypot(labA, labB);
    sumA += labA * weight;
    sumB += labB * weight;
    weights += weight;
  }
  if (!weights || Math.hypot(sumA, sumB) / weights < 0.025) return null;
  return (Math.atan2(sumB, sumA) * 180) / Math.PI;
}

;
// Finds the words of a song inside the description of its video, where they sit between
// credits, links and phone numbers.

const wordsInDescription = (() => {
  const HEADER = /^[^\p{L}]*(?:ה?מילים(?: לשיר| השיר)?|מילות השיר|(?:["“].+["”]\s*|letra\s*\/\s*|song |full )?lyrics?(?:\s*\(\p{L}{2,8}\)|\s*\p{L}{2}|\s*[|/][^a-z]*)?|letra|paroles)[^\p{L}]*$/iu;
  const SECTION = /^[^\p{L}]*(?:פזמון|בית|גשר|מעבר|פתיחה|סיום|(?:pre|post)?[- ]?chorus|verse|bridge|intro|outro|hook|refrain)(?:[^\p{L}].*)?$/iu;
  const CAPTION = /:$|^[^\p{L}]*(?:צוות|קרדיטים|נגנים|קליפ|credits|about .*)[^\p{L}]*$/iu; // of what comes after the words
  const DATE = /^(?:\p{L}+ )?(?:\d{1,2}[./]){0,2}(?:19|20)\d\d$/u;
  const NUMBERED = /^\d+\s?[.)-]\s/; // a list of songs
  const NAME = /^\p{Lu}[\p{Ll}'’-]+(?: \p{Lu}[\p{Ll}'’.-]*){1,3}$/u; // of a person, perhaps
  const LINK = /https?:|www\.|\.(?:com|co\.il|net|org|me|to|ly)\b|\S@\S|(?:^|\s)[#@][\p{L}_]|[©℗®]|\d[\d-]{7,}|^\s*\d{1,2}:\d{2}|▬|^\s*tags\b|^\s*\/ |^\S*\s*\/\s?[\w.]+\s*$/iu;
  const ROLE =
    /מילים|לחן|עיבוד|הפק[הת]|מפיק|מיקס|מאסטר|מסטרינג|בימוי|במאי|צילום|צלם|עריכה|עורך|עיצוב|גרפי|ניהול|מנהל|ייצוג|יחסי ציבור|יח["״]?צ|הופעות|הפצה|זכויות|קרדיט|גיטר|קלידים|תכנות|תופים|פסנתר|כינור|חצוצר|נשיפה|מיתר|נגנים|תזמורת|קולות|ביקרתם|האתר|סטיילינג|איפור|תאורה|תסריט|תודה (?:מיוחדת|גדולה|ענקית)|תודות|האלבום|להאזנה|לרכישת|להורדה|הסטרימינג|שירותי המוזיקה|אינסטגרם|פייסבוק|טיקטוק|ערוץ|הירשמו|ספוטיפיי?|הוקלט|אולפן|written|produce|composer|lyricist|mix(?:ed|ing)|master|director|directed|editor|guitar|drums|vocals|musicians|crew|connect with|keyboards|programming|publish|record|label|management|booking|subscribe|follow|stream|download|listen|official|album|instagram|facebook|tiktok|twitter|youtube|spotify|copyright|rights reserved|released|video|photo|artwork|available|playlist|tickets/iu;

  // Above zero for a line that is sung, below zero for one that is not.
  function weigh(line) {
    const text = line.trim();
    if (!text || SECTION.test(text) || /^[[(].*[\])]$/.test(text)) return 0;
    if (!/\p{L}/u.test(text)) return -2;
    if (LINK.test(text)) return -9;
    if (DATE.test(text) || NUMBERED.test(text)) return -3;
    const [, label] = text.match(/^(.{2,45}?)\s*(?::|\s[-–—]\s|\s[-–—]|[-–—]\s)\s*\S/u) ?? [];
    if (label && ROLE.test(label)) return -9;
    if (text.length > 100) return -5;
    if (NAME.test(text)) return 0;
    if (ROLE.test(text)) return text.includes(':') ? -6 : -1.5;
    if (/^[^:]{2,30}:\s*\S/u.test(text)) return -3;
    return label ? -0.5 : 1;
  }
  const isSung = (row) => weigh(row) > 0;
  const isLatin = (row) => !/[^\p{Script=Latin}\P{L}]/u.test(row);

  // The part with the highest sum. Words that come after a title of their own win.
  function bestPart(rows) {
    let best = { sum: 0 };
    let sum = 0;
    let from = 0;
    let bonus = 0;
    let areCredits = false; // the names under a title like "Musicians:"
    rows.forEach((row, i) => {
      const isTitle = /:\s*$/.test(row) && ROLE.test(row);
      const isName = row.trim() && row.trim().split(/\s+/).length < 4;
      areCredits = !HEADER.test(row) && (isTitle || (areCredits && isName));
      if (HEADER.test(row)) [sum, from, bonus] = [0, i + 1, 12];
      else {
        sum += areCredits ? Math.min(-3, weigh(row)) : weigh(row);
        if (sum < 0 || (sum === 0 && !bonus)) [sum, from, bonus] = [0, i + 1, sum < -5 ? 0 : bonus];
        if (sum + bonus > best.sum) best = { sum: sum + bonus, from, to: i + 1 };
      }
    });
    return best.to ? rows.slice(best.from, best.to) : [];
  }

  // Some add a translation, or the same words in English letters. The original is enough.
  function original(rows, title) {
    const part = bestPart(rows);
    const sung = part.filter(isSung);
    const latin = sung.filter(isLatin).length;
    const changes = sung.filter((row, i) => i && isLatin(row) !== isLatin(sung[i - 1])).length;
    if (latin < 0.35 * sung.length || (latin < sung.length && changes > 2)) return part; // or a song in two languages
    const other = bestPart(rows.map((row) => (isLatin(row) && isSung(row) ? '***' : row)));
    if (other.filter(isSung).length >= 0.4 * latin) return other;
    return latin === sung.length && !isLatin(title) ? [] : part;
  }

  return ({ text, title, length }) => {
    if (length > 12 * 60) return null; // many songs, or a whole show
    const rows = text.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').split(/\r?\n/);
    const lines = original(rows, title)
      .map((row) => row.replace(/^[\s/]+|\s+$/g, ''))
      .filter((row) => !row || (/\p{L}/u.test(row) && weigh(row) > -6 && !/^\[.*\]$/.test(row)))
      .filter((row, i, all) => row || (i && all[i - 1]));
    while (lines.length && (!lines.at(-1) || CAPTION.test(lines.at(-1)))) lines.pop();
    return lines.filter(isSung).length >= 8 ? lines : null;
  };
})();

;
// Runs inside the YouTube page: leaves only the video on it, obeys our window and tells it
// what happens.

(() => {
  if (window !== window.top) return;
  const say = (type, data) =>
    document.dispatchEvent(new CustomEvent('hadar-say', { detail: JSON.stringify({ type, ...data }) }));
  const getPlayer = () => document.querySelector('.html5-video-player');
  const getVideo = () => (document.querySelector('#tv-player video') ?? getPlayer()?.querySelector('video'));

  // --- Only the video is seen ---

  const style = new CSSStyleSheet();
  style.replaceSync(`
    html, body { overflow: hidden !important; background: #000 !important; }
    body * { visibility: hidden !important; animation: none !important; }
    #masthead-container, #guide, #below, #secondary, #comments, tp-yt-app-drawer, ytd-miniplayer, ytd-popup-container,
    ytd-browse, #chat { display: none !important; }
    #movie_player { position: fixed !important; inset: 0 !important; z-index: 99999 !important; width: 100vw !important; height: 100vh !important; }
    #movie_player .html5-video-container { width: 100% !important; height: 100% !important; }
    #movie_player video { visibility: visible !important; inset: 0 !important; width: 100% !important; height: 100% !important; object-fit: contain !important; }
  `);
  

  // The player reads its quality from here, so every song starts right away with it.
  function setQuality(quality) {
    try {
      const data = JSON.stringify({ quality, previousQuality: quality });
      const creation = Date.now();
      localStorage.setItem('yt-player-quality', JSON.stringify({ data, creation, expiration: creation + 31e9 }));
    } catch {
      // Then YouTube chooses.
    }
  }

  // --- Opening with the last song, without playing it ---

  let isHeld = true;
  const hold = (on) => {
    isHeld = on;
    sessionStorage.setItem('hadar-hold', on ? '1' : '0');
  };
  hold(isHeld);
  const { play } = HTMLMediaElement.prototype;
  HTMLMediaElement.prototype.play = function () {
    return isHeld ? Promise.reject(new DOMException('Not yet', 'NotAllowedError')) : play.call(this);
  };

  // --- Songs ---

  let continueFrom = JSON.parse(sessionStorage.getItem('hadar-at') ?? 'null'); // after a new page: { id, at }
  sessionStorage.removeItem('hadar-at');
  let wanted = null; // { id, at }
  let isMeantToPlay = false; // what the listener asked for last
  function load(id, at = 0) {
    wanted = { id, at };
    isMeantToPlay = true;
    hold(false);
    const player = getPlayer();
    if (player?.loadVideoById) player.loadVideoById({ videoId: id, startSeconds: at });
    else {
      setTimeout(() => wanted?.id === id && load(id, at), 300);
    }
  }

  const find = (data, name, found = []) => {
    if (data && typeof data === 'object') {
      for (const [key, value] of Object.entries(data)) key === name ? found.push(value) : find(value, name, found);
    }
    return found;
  };
  async function ask(endpoint, request) {
    // A page that has just opened doesn't know yet how to ask.
    for (let i = 0; i < 60 && !askAsWeb(); i++) await new Promise((done) => setTimeout(done, 100));
    const response = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ context: askAsWeb(), ...request }), // may bring its own context
      signal: AbortSignal.timeout(10_000),
    });
    return response.json();
  }
  const textOf = (text) => text?.simpleText ?? text?.runs?.map((run) => run.text).join('') ?? '';
  const secondsOf = (clock) => clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  const toSong = (item) => ({
    id: item.videoId,
    title: textOf(item.title),
    author: textOf(item.ownerText ?? item.shortBylineText ?? item.longBylineText),
    length: secondsOf(textOf(item.lengthText) || '0'),
  });
  // --- Words that YouTube itself has ---

  // The YouTube apps are told when every single word was said. The page often gets one time
  // for two whole lines, so it is asked only when the apps are not answered.
  const trackLists = new Map(); // id -> promise of the tracks
  async function askTracks(id) {
    for (const [name, version] of [['ANDROID', '20.10.38'], ['IOS', '20.10.4']]) {
      const { client } = musicContext(name, version);
      const answer = await ask('player', { context: { client: { ...client, androidSdkVersion: name === 'ANDROID' ? 30 : undefined } }, videoId: id }).catch(() => null);
      if (answer?.playabilityStatus?.status === 'OK') return answer.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
    }
    return null;
  }
  function tracksOf(id) {
    if (!trackLists.has(id)) {
      trackLists.set(id, askTracks(id).then((tracks) => tracks ?? (trackLists.delete(id), null)));
      if (trackLists.size > 30) trackLists.delete(trackLists.keys().next().value);
    }
    return trackLists.get(id);
  }
  async function eventsOf({ baseUrl }) {
    const address = new URL(baseUrl, location.origin);
    address.host = location.host;
    address.searchParams.set('fmt', 'json3');
    return (await fetch(address, { signal: AbortSignal.timeout(10_000) }).then((answer) => answer.json())).events ?? [];
  }
  const base = (code = '') => code.split('-')[0];
  // What a machine heard, and what people wrote in the same language
  function pickTracks(tracks) {
    // A cartoon in Hebrew was once taken for Italian. Such words are worse than none.
    const isHebrew = /[א-ת]/.test(getPlayer().getVideoData().title);
    const heard = tracks.filter(({ kind, languageCode }) => kind === 'asr' && (!isHebrew || ['iw', 'he', 'en', 'ar', 'ru'].includes(base(languageCode))));
    const voice = base(getPlayer().getAudioTrack?.()?.id?.split('.')[0]); // a video may have been dubbed
    const auto = heard.find(({ languageCode }) => base(languageCode) === voice) ?? heard[0];
    const written = tracks.filter(({ kind }) => kind !== 'asr');
    const spoken = base(auto?.languageCode);
    return { auto, own: written.find(({ languageCode }) => !spoken || base(languageCode) === spoken) };
  }
  async function saySubtitles({ id }) {
    const tracks = await tracksOf(id);
    if (!tracks) {
      const [written, heard] = [await captions(id, false).catch(() => null), await captions(id, true).catch(() => null)];
      const events = heard?.map(({ parts }) => ({ segs: parts.map(({ time, words }) => ({ utf8: `${words} `, tOffsetMs: time * 1000 })) }));
      return say('subtitles', { id, written, heard: events, isFine: Boolean(written || heard) });
    }
    const { auto, own } = pickTracks(tracks);
    const [heard, events] = await Promise.all([auto, own].map((track) => track && eventsOf(track).catch(() => null)));
    const written = events?.filter(({ segs }) => segs).map(({ tStartMs = 0, dDurationMs = 0, segs }) => ({
      time: tStartMs / 1000,
      end: (tStartMs + dDurationMs) / 1000,
      words: segs.map(({ utf8 }) => utf8).join(''),
    }));
    say('subtitles', { id, written: written?.length > 2 ? written : null, heard: heard ?? [], isFine: true });
  }

  async function captions(id, wantAuto) {
    const tracks = await tracksOf(id);
    if (!tracks) return askPlayer(id, wantAuto);
    const { auto, own } = pickTracks(tracks);
    const track = wantAuto ? auto : own;
    return track ? linesOf(await eventsOf(track), wantAuto) : null;
  }
  // The player knows how to ask for captions, so it asks and we read the same address.
  async function askPlayer(id, wantAuto) {
    const player = getPlayer();
    const about = player.getPlayerResponse?.();
    if (about?.videoDetails?.videoId === id && !about.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length) return null;
    player.loadModule?.('captions');
    let tracks = [];
    for (let i = 0; i < 12 && !tracks?.length; i++) {
      tracks = player.getOption?.('captions', 'tracklist', { includeAsr: true }) ?? [];
      if (!tracks.length) await new Promise((done) => setTimeout(done, 250));
    }
    const isAuto = (track) => track.kind === 'asr';
    const spoken = tracks.find(isAuto)?.languageCode; // a translation is of no use for singing along
    const track = wantAuto
      ? tracks.find(isAuto)
      : tracks.find((one) => !isAuto(one) && (!spoken || one.languageCode.split('-')[0] === spoken.split('-')[0]));
    if (!track) return null;
    // It may have asked for them by itself already, and then it doesn't ask again.
    const asked = () =>
      performance.getEntriesByType('resource').map(({ name }) => name)
        .find((name) => name.includes('/api/timedtext') && name.includes(`v=${id}`) && name.includes('kind=asr') === wantAuto);
    let address = asked();
    if (!address) performance.clearResourceTimings(); // there is room for a limited number
    for (let i = 0; i < 40 && !address; i++) {
      if (i && i % 10 === 0) player.setOption('captions', 'track', {}); // the first song may need to be asked again
      if (i % 10 === 0) player.setOption('captions', 'track', track);
      await new Promise((done) => setTimeout(done, 100));
      address = asked();
    }
    player.setOption('captions', 'track', {});
    if (!address) return null;
    const { events = [] } = await fetch(address).then((answer) => answer.json());
    return linesOf(events, wantAuto);
  }
  function linesOf(events, wantAuto) {
    const clean = (words) => words.replace(/\[[^\]]*\]|[♪♫]/g, ' ').replace(/\s+/g, ' ').trim();
    const lines = events
      .map(({ tStartMs, segs = [] }) => ({
        time: tStartMs / 1000,
        words: clean(segs.map(({ utf8 }) => utf8).join('')),
        parts: wantAuto ? segs.map(({ utf8, tOffsetMs = 0 }) => ({ time: (tStartMs + tOffsetMs) / 1000, words: clean(utf8) })) : undefined, // word by word
      }))
      .filter(({ words }) => words);
    return lines.length > 5 ? lines : null;
  }

  // YouTube Music has words too. Its page shows them, and its app also knows their times.
  function musicContext(clientName, clientVersion) {
    const { hl, gl, visitorData } = askAsWeb().client;
    return { client: { hl, gl, visitorData, clientName, clientVersion } };
  }
  const musicPage = () => musicContext('WEB_REMIX', '1.20261201.01.00');
  const wordsPageOf = async (id) =>
    find(await ask('next', { context: musicPage(), videoId: id, isAudioOnly: true }), 'browseId').find((name) => String(name).startsWith('MPLY'));

  async function musicTimes(id) {
    const page = await wordsPageOf(id);
    if (!page) return null;
    const rows = find(await ask('browse', { context: musicContext('ANDROID_MUSIC', '7.21.50'), browseId: page }), 'timedLyricsData')[0];
    if (!rows?.[0]?.cueRange) return null;
    return rows
      .map(({ lyricLine, cueRange }) => ({ time: Number(cueRange.startTimeMilliseconds) / 1000, words: lyricLine.replace(/[♪♫]/g, '').trim() }))
      .filter(({ words }) => words);
  }
  // Mostly they are kept with the song itself and not with its video.
  const ONLY_SONGS = 'EgWKAQIIAWoKEAkQBRAKEAMQBA==';
  async function songTimes(id, { track, artist, length, anyLength }) {
    const own = await musicTimes(id);
    if (own) return own;
    const items = find(await ask('search', { context: musicPage(), query: `${artist} ${track}`, params: ONLY_SONGS }), 'musicResponsiveListItemRenderer');
    const songs = items.map((item) => {
      const texts = find(item, 'text').map(textOf).filter(Boolean);
      return { id: find(item, 'videoId')[0], title: texts[0] ?? '', length: secondsOf(texts.join(' ').match(/\b\d+:\d\d\b/g)?.at(-1) ?? '0') };
    });
    const same = songs.filter((song) => song.id && (anyLength || Math.abs(song.length - length) <= 3) && LyricsText.similar(song.title, track));
    for (const song of same.slice(0, 2)) {
      const times = await musicTimes(song.id);
      if (times) return times;
    }
    return null;
  }

  async function musicWords(id) {
    const page = await wordsPageOf(id);
    if (!page) return null;
    const context = musicPage();
    const text = textOf(find(await ask('browse', { context, browseId: page }), 'musicDescriptionShelfRenderer')[0]?.description);
    return text ? text.split(/\r?\n/).map((words) => ({ words })) : null;
  }

  // Many artists write the words under the video. Without times.
  async function describedWords(id) {
    const { videoDetails } = getPlayer().getPlayerResponse?.() ?? {};
    if (videoDetails?.videoId !== id) return null;
    const { shortDescription: text, title, lengthSeconds } = videoDetails;
    return wordsInDescription({ text: text ?? '', title, length: Number(lengthSeconds) })?.map((words) => ({ words })) ?? null;
  }

  async function sayWords({ id, kind, song }) {
    const work = { exact: () => captions(id, false), auto: () => captions(id, true), described: () => describedWords(id), song: () => songTimes(id, song), plain: () => musicWords(id) }[kind];
    say('words', { id, kind, lines: await work().catch(() => null) });
  }

  const ONLY_VIDEOS = 'EgIQAQ==';

  const videosOf = async (query) => find(await ask('search', { query, params: ONLY_VIDEOS }), 'videoRenderer').map(toSong).filter(({ id, length }) => id && length);

  // What YouTube Music keeps apart: songs, clips, albums and artists. It is asked in the
  // language of the name, or Coldplay would be written in Hebrew letters.
  const KIND_PARAMS = { songs: 'EgWKAQIIAWoKEAkQBRAKEAMQBA==', clips: 'EgWKAQIQAWoKEAkQChAFEAMQBA==', albums: 'EgWKAQIYAWoKEAkQChAFEAMQBA==', artists: 'EgWKAQIgAWoKEAkQBRAKEAMQBA==' };
  const isHebrew = (text) => /[\u05d0-\u05ea]/.test(text);
  function musicIn(name) {
    const { client } = musicPage();
    return { client: { ...client, hl: isHebrew(name) ? 'iw' : 'en' } };
  }
  // The songs of Israeli artists often come with the name in English, and their page in Hebrew.
  const artistNames = new Map(); // id of the artist -> the name in Hebrew
  const learnName = (id, name) => id && isHebrew(name) && artistNames.set(id, name);
  function columnsOf(item) {
    const columns = (item.flexColumns ?? []).map((part) => part.musicResponsiveListItemFlexColumnRenderer?.text);
    const title = textOf(columns[0]);
    const nameOf = (run) => (isHebrew(title) && artistNames.get(run.navigationEndpoint?.browseEndpoint?.browseId)) || run.text;
    return columns.map((column) => column?.runs?.map(nameOf).join('') ?? textOf(column));
  }
  // "1.61M", when that many listen to the artist in a month
  const audienceOf = (text) => (/צופים|מאזינים|audience|listeners/i.test(text) ? /\d[\d.,]*\s?[KMB]?/.exec(text)?.[0] ?? '' : '');
  const typeOf = (text) => (/^(single|סינגל)/i.test(text) ? 'single' : /EP|אלבום קצר|מיני/i.test(text) ? 'ep' : 'album');
  const partsOf = (text) => text.split(' • ').map((part) => part.trim()).filter(Boolean);
  const isTime = (text) => /^\d+(:\d\d)+$/.test(text);
  // The pictures come in any size that is asked for.
  const pictureOf = (data, size = 240) => (find(data, 'thumbnails')[0]?.at(-1)?.url ?? '').replace(/=w\d+-h\d+/, `=w${size}-h${size}`);
  function foundSong(item) {
    const [title = '', about = ''] = columnsOf(item);
    const parts = partsOf(about);
    return musicSong({ id: item.playlistItemData?.videoId ?? find(item, 'videoId')[0], title, author: parts[0] ?? '', length: secondsOf(parts.find(isTime) ?? '0') });
  }
  function foundPage(page, item) {
    const [name = '', about = ''] = columnsOf(item);
    const parts = partsOf(about);
    const id = item.navigationEndpoint?.browseEndpoint?.browseId;
    if (page === 'artist') learnName(id, name);
    return { page, id, name, picture: pictureOf(item), ...(page === 'artist' ? { audience: audienceOf(about) } : { form: typeOf(parts[0] ?? ''), about: parts.slice(1).join(' · ') }) };
  }
  const LIVE = /\blive\b|concert|unplugged|tiny desk|session|לייב|הופעה|בהופעה|מופע|קיסריה|היכל/i;
  const NOT_THEM = /karaoke|קריוקי|cover|קאבר|קאוור|tutorial|reaction|playback|פלייבק/i;
  async function searchKind(text, kind) {
    if (kind === 'live') {
      const lists = await Promise.all([`${text} live`, `${text} ${isHebrew(text) ? 'הופעה חיה' : 'concert'}`].map(videosOf));
      const songs = new Map(lists.flatMap((list) => list.map((song, i) => [i, song])).sort(([a], [b]) => a - b).map(([, song]) => [song.id, song]));
      return [...songs.values()].filter(({ title }) => LIVE.test(title) && !NOT_THEM.test(title));
    }
    const items = find(await ask('search', { context: musicIn(text), query: text, params: KIND_PARAMS[kind] }), 'musicResponsiveListItemRenderer');
    if (kind === 'albums' || kind === 'artists') return items.map((item) => foundPage(kind.slice(0, -1), item)).filter(({ id }) => id);
    const songs = items.map(foundSong).filter(({ id, length }) => id && length);
    return kind === 'clips' ? songs.filter(({ title, length }) => length < 900 && !NOT_THEM.test(title)) : songs;
  }
  // Whether the words are the name of an artist: then YouTube Music puts the artist first.
  async function artistNamed(text) {
    const card = find(await ask('search', { context: musicIn(text), query: text }), 'musicCardShelfRenderer')[0];
    const id = find(card?.title, 'browseId')[0];
    if (!id || !find(card.title, 'pageType').includes('MUSIC_PAGE_TYPE_ARTIST')) return null;
    learnName(id, textOf(card.title));
    return { page: 'artist', id, name: textOf(card.title), audience: audienceOf(textOf(card.subtitle)), picture: pictureOf(card) };
  }
  async function search({ text, purpose, kind = 'all' }) {
    if (kind !== 'all') return say('results', { text, kind, songs: await searchKind(text, kind).catch(() => null) });
    // The songs don't wait long for the artist.
    const artist = purpose ? null : artistNamed(text).catch(() => null);
    const songs = await videosOf(text).catch(() => null);
    say('results', { text, kind, songs, purpose, artist: songs && (await Promise.race([artist, new Promise((done) => setTimeout(() => done(null), 900))])) });
  }

  // --- The page of an artist, of an album, and of a longer list ---

  const SHELVES = { albums: /^(Albums|אלבומים)$/i, singles: /^(Singles|סינגלים)/i, clips: /^(Videos|סרטונים|קליפים)$/i, live: /^(Live performances|הופעות חיות)$/i };
  function tileOf({ musicTwoRowItemRenderer: item }) {
    if (!item) return null;
    const { watchEndpoint, browseEndpoint } = item.navigationEndpoint ?? {};
    const id = watchEndpoint?.videoId ?? browseEndpoint?.browseId ?? '';
    const page = /^MPRE/.test(id) ? 'album' : /^UC/.test(id) ? 'artist' : '';
    return { id, page, isVideo: Boolean(watchEndpoint), name: textOf(item.title), picture: pictureOf(item, 400), ...(page === 'artist' ? { audience: audienceOf(textOf(item.subtitle)) } : { about: partsOf(textOf(item.subtitle)).at(-1) ?? '' }) };
  }
  async function withLengths(videoIds, context) {
    if (!videoIds.length) return [];
    const queue = await ask('music/get_queue', { context, videoIds });
    return find(queue, 'playlistPanelVideoRenderer').map((item) => musicSong(toSong({ ...item, ownerText: item.shortBylineText }))).filter(({ length }) => length);
  }
  const PAGES = {
    async artist({ id }, context) {
      const data = await ask('browse', { context, browseId: id });
      const { header } = data;
      const name = textOf(find(header, 'title')[0]);
      learnName(id, name);
      const [top] = find(data, 'musicShelfRenderer');
      const rows = { albums: [], singles: [], clips: [], live: [], alike: [] };
      const more = {};
      for (const shelf of find(data, 'musicCarouselShelfRenderer')) {
        const tiles = shelf.contents.map(tileOf).filter(Boolean);
        const about = shelf.header?.musicCarouselShelfBasicHeaderRenderer;
        const row = Object.keys(SHELVES).find((key) => SHELVES[key].test(textOf(about?.title).trim())) ?? (tiles[0]?.page === 'artist' ? 'alike' : '');
        if (!row) continue;
        rows[row] = tiles;
        const { browseId, params } = about?.moreContentButton?.buttonRenderer?.navigationEndpoint?.browseEndpoint ?? {};
        if (browseId) more[row] = { id: browseId, params };
      }
      const all = find(top?.title, 'browseId')[0] ?? find(top?.bottomEndpoint, 'browseId')[0];
      const videos = [...rows.clips, ...rows.live].filter(({ isVideo }) => isVideo).map(({ id }) => id);
      const [songs, known] = await Promise.all([all ? listSongs(all, context) : withLengths(find(top?.contents, 'playlistItemData').map(({ videoId }) => videoId), context), withLengths(videos, context)]);
      const byId = new Map(known.map((song) => [song.id, song]));
      const pick = (tiles) => tiles.map(({ id }) => byId.get(id)).filter(Boolean);
      return { name, audience: audienceOf(textOf(find(header, 'monthlyListenerCount')[0])), picture: find(header, 'thumbnails')[0]?.at(-1)?.url ?? '', songs: songs.filter(({ id, length }) => id && length), clips: pick(rows.clips), live: pick(rows.live), albums: rows.albums, singles: rows.singles, alike: rows.alike, more };
    },
    async album({ id }, context) {
      const data = await ask('browse', { context, browseId: id });
      const [head] = find(data, 'musicResponsiveHeaderRenderer');
      const isTheirs = isHebrew(textOf(head?.title));
      const artist = (head?.straplineTextOne?.runs ?? []).map((run) => (isTheirs && artistNames.get(run.navigationEndpoint?.browseEndpoint?.browseId)) || run.text).join('');
      const shelf = find(data, 'musicShelfRenderer')[0] ?? data;
      const songs = find(shelf, 'musicResponsiveListItemRenderer').map((item) => {
        const [title = '', author = ''] = columnsOf(item);
        return musicSong({ id: item.playlistItemData?.videoId, title, author: author || artist, length: secondsOf(textOf(find(item.fixedColumns, 'text')[0]) || '0') });
      });
      return { name: textOf(head?.title), form: typeOf(partsOf(textOf(head?.subtitle))[0] ?? ''), about: [artist, partsOf(textOf(head?.subtitle))[1]].filter(Boolean).join(' · '), picture: pictureOf(head, 544), songs: songs.filter(({ id, length }) => id && length) };
    },
    list: async ({ id }, context) => ({ songs: (await listSongs(id, context)).filter((song) => song.id && song.length) }),
    grid: async ({ id, params }, context) => ({ albums: find(await ask('browse', { context, browseId: id, params }), 'musicTwoRowItemRenderer').map((item) => tileOf({ musicTwoRowItemRenderer: item })) }),
  };
  async function sayPage({ page, key, name = '', ...about }) {
    say('page', { key, ...(await PAGES[page](about, musicIn(name)).catch(() => ({ problem: true }))) });
  }
  async function mix(id, purpose) {
    const songs = await ask('next', { videoId: id, playlistId: `RD${id}` })
      .then((data) => find(data, 'playlistPanelVideoRenderer').map(toSong).filter((song) => song.id && song.length), () => []);
    say('mix', { id, songs, purpose });
  }

  // --- A whole playlist ---

  // The songs and the way to the next hundred stand in one list. Another list on the same page
  // recommends other videos, and is left alone.
  const videoOf = (item) => item?.lockupViewModel ?? item?.playlistVideoRenderer;
  function listOf(data) {
    if (!data || typeof data !== 'object') return null;
    if (Array.isArray(data) && data.some(videoOf)) return data;
    for (const value of Object.values(data)) {
      const list = listOf(value);
      if (list) return list;
    }
    return null;
  }
  function songOf(item) {
    if (item.videoId) return { ...toSong(item), length: Number(item.lengthSeconds) || 0 };
    const about = item.metadata?.lockupMetadataViewModel;
    const time = find(item.contentImage, 'text').find((text) => /^\d+(:\d\d)+$/.test(text));
    const [row] = find(about, 'metadataRows')[0] ?? [];
    return { id: item.contentId, title: about?.title?.content ?? '', author: row?.metadataParts?.[0]?.text?.content ?? '', length: secondsOf(time ?? '0') };
  }
  async function sayPlaylist({ id }) {
    const songs = new Map();
    let name = '';
    try {
      let data = await ask('browse', { browseId: `VL${id}` });
      name = data.metadata?.playlistMetadataRenderer?.title ?? '';
      while (data) {
        const list = listOf(data) ?? [];
        const before = songs.size;
        for (const song of list.map(videoOf).filter(Boolean).map(songOf)) if (song.id && song.length) songs.set(song.id, song);
        const next = find(list.filter((item) => !videoOf(item)), 'token')[0];
        data = next && songs.size > before && songs.size < 5000 ? await ask('browse', { continuation: next }) : null;
        if (data) say('playlist', { id, got: songs.size });
      }
      // A mix that YouTube makes for one song is not a list that can be opened.
      if (!songs.size && /^RD/.test(id)) {
        const mix = await ask('next', { playlistId: id, videoId: id.slice(-11) });
        for (const song of find(mix, 'playlistPanelVideoRenderer').map(toSong)) if (song.id && song.length) songs.set(song.id, song);
        const first = [...songs.values()][0];
        name = first ? `Mix · ${first.title}` : '';
      }
    } catch {
      return say('playlist', { id, problem: 'offline' });
    }
    if (songs.size) say('playlist', { id, name, songs: [...songs.values()] });
    else say('playlist', { id, problem: name ? 'empty' : 'missing' });
  }

  // --- Rows for the home, made by the editors of YouTube Music ---

  // "Song - Live" would be read as "artist - song".
  const VERSION = /\s[-–—]\s[^-–—]*(live|remix|version|acoustic|edit|remaster|לייב|הופעה|גרסה|רמיקס|אקוסטי)/i;
  const musicSong = ({ id, title, author, length }) => ({ id, author, length, title: VERSION.test(title) ? `${author} - ${title}` : title });
  const browse = (request) => ask('browse', { context: musicPage(), ...request });
  async function listSongs(id, context = musicPage()) {
    return find(await browse({ browseId: id, context }), 'musicResponsiveListItemRenderer').map((item) => {
      const [title = '', author = ''] = columnsOf(item);
      const length = secondsOf(textOf(find(item.fixedColumns, 'text')[0]) || '0');
      return musicSong({ id: item.playlistItemData?.videoId ?? find(item, 'videoId')[0], title, author, length });
    });
  }
  const genrePage = (params) => browse({ browseId: 'FEmusic_moods_and_genres_category', params });
  const HOME_ROWS = {
    list: ({ id }) => listSongs(id),
    // The clips of a genre come without their length, which another question answers.
    clips: async ({ id }) => {
      const cards = find(await genrePage(id), 'musicTwoRowItemRenderer');
      const videoIds = cards.map((card) => card.navigationEndpoint?.watchEndpoint?.videoId).filter(Boolean);
      const queue = await ask('music/get_queue', { context: musicPage(), videoIds });
      return find(queue, 'playlistPanelVideoRenderer').map((item) => musicSong(toSong({ ...item, ownerText: item.shortBylineText })));
    },
    mood: async ({ id }) => {
      const lists = find(await genrePage(id), 'browseId').filter((name) => String(name).startsWith('VLRDCLAK'));
      return listSongs(lists[0]);
    },
    mix: async ({ id }) =>
      find(await ask('next', { videoId: id, playlistId: `RD${id}` }), 'playlistPanelVideoRenderer').map(toSong).filter((song) => song.id !== id),
    // Only what the artists put up themselves in the last month
    new: async ({ artists }) => {
      const found = await Promise.all(artists.map(async (artist) => {
        const videos = find(await ask('search', { query: artist, params: 'EgQIBBAB' }), 'videoRenderer').map(toSong);
        return videos.filter(({ author, length }) => length > 90 && length < 600 && LyricsText.similar(author, artist)).slice(0, 4);
      }));
      return found.flatMap((songs, i) => songs.map((song, at) => [at * 10 + i, song])).sort(([a], [b]) => a - b).map(([, song]) => song);
    },
  };
  async function sayRow({ key, kind, ...about }) {
    say('row', { key, songs: await HOME_ROWS[kind](about).catch(() => null) });
  }

  // --- Sound ---

  const FREQUENCIES = [60, 170, 400, 1000, 3000, 8000];
  let context = null;
  let chain = null;
  let connected = null;
  let bands = FREQUENCIES.map(() => 0);
  let night = false;
  let volume = 70;
  let live = ''; // 'bass' lights the room, 'bars' also draws the sound
  let analyser = null;

  async function applySound() {
    const video = getVideo();
    const active = night || bands.some((gain) => gain !== 0);
    if (!video || (video.paused && connected !== video) || (!active && !live && !context)) return;
    if (!context) {
      context = new AudioContext();
      chain = buildSoundChain(context, FREQUENCIES);
      analyser = new AnalyserNode(context, { fftSize: 4096, smoothingTimeConstant: 0.6 });
      chain.output.connect(analyser).connect(context.destination);
      context.addEventListener('statechange', () => context.state !== 'running' && context.resume().catch(() => {}));
      await useDevice();
    }
    if (context.state !== 'running') await Promise.race([context.resume(), new Promise((done) => setTimeout(done, 500))]);
    if (context.state !== 'running') return; // connecting now would mean silence
    if (connected !== video) {
      connected = video;
      context.createMediaElementSource(video).connect(chain.input);
    }
    chain.tune({ bands, volume: 100, night, active }, (param, value) => param.setTargetAtTime(value, context.currentTime, 0.03));
  }
  // What is heard now: how strong the bass is, and the whole sound from low to high.
  const samples = new Uint8Array(2048);
  let [quietest, loudest] = [255, 0];
  setInterval(() => {
    if (!live || !connected || connected.paused || document.hidden) return;
    analyser.getByteFrequencyData(samples);
    const step = context.sampleRate / 4096;
    const between = (from, to) => {
      const [first, last] = [Math.floor(from / step), Math.max(Math.floor(from / step) + 1, Math.ceil(to / step))];
      return Math.max(...samples.subarray(first, last));
    };
    // Compared with the last seconds, so a quiet song moves the light as well.
    const bass = between(40, 150);
    quietest = Math.min(quietest + 0.6, bass);
    loudest = Math.max(loudest - 0.6, bass);
    const beat = loudest > 40 ? Math.max(0, (bass - quietest) / Math.max(24, loudest - quietest)) : 0;
    const bars = live === 'bars' ? Array.from({ length: 28 }, (_, i) => between(40 * 350 ** (i / 28), 40 * 350 ** ((i + 1) / 28))) : undefined;
    say('heard', { beat: Math.round(beat * 100) / 100, bars });
  }, 45);

  // YouTube makes loud songs quieter, down to one level, but leaves quiet ones quiet. Those are
  // raised to the same level here, as long as our own volume leaves room for it. So nothing is
  // squeezed and nothing can crackle.
  let quieter = 0; // dB below the common level
  function readLoudness(response, id) {
    if (!id || response?.videoDetails?.videoId !== id) return;
    const next = Math.min(6, Math.max(0, -(response.playerConfig?.audioConfig?.loudnessDb ?? 0)));
    if (next === quieter) return;
    quieter = next;
    applyVolume();
  }
  function applyVolume() {
    const player = getPlayer();
    if (!player?.setVolume) return;
    player.setVolume(Math.min(100, Math.round(volume * 10 ** (quieter / 20))));
    if (volume > 0 && player.isMuted?.()) player.unMute();
  }

  // Devices are remembered by name: their ids can change when they are connected again.
  let device = ''; // '' is what Windows uses
  let isLost = false;
  let resumeLater = false;
  const outputs = async () =>
    (await navigator.mediaDevices.enumerateDevices()).filter(({ kind, deviceId }) => kind === 'audiooutput' && deviceId !== 'communications');

  async function useDevice() {
    const id = device ? (await outputs()).find(({ label }) => label === device)?.deviceId : '';
    if (id === undefined) return false;
    try {
      // Once the sound goes through our chain, only the chain has a device.
      await context?.setSinkId(id);
      if (connected !== getVideo()) await getVideo()?.setSinkId(id);
    } catch {
      return false;
    }
    return true;
  }
  async function checkDevices() {
    const list = await outputs();
    const usual = list.find(({ deviceId }) => deviceId === 'default')?.label.replace(/^.*? - /, '') ?? '';
    const names = list.filter(({ deviceId }) => deviceId !== 'default').map(({ label }) => label);
    say('devices', { names, usual });
    if (!device) return;
    const isHere = names.includes(device);
    if (!isHere && !isLost) {
      isLost = true;
      resumeLater = !getVideo()?.paused;
      getVideo()?.pause();
    } else if (isHere && isLost && (await useDevice())) {
      isLost = false;
      if (resumeLater) getPlayer()?.playVideo();
    }
  }
  navigator.mediaDevices.addEventListener('devicechange', checkDevices);

  // --- Orders from our window ---

  const orders = {
    play: ({ id, at }) => load(id, at),
    toggle: () => {
      hold(false);
      isMeantToPlay = Boolean(getVideo()?.paused);
      isMeantToPlay ? getPlayer()?.playVideo() : getPlayer()?.pauseVideo();
    },
    seek: ({ to }) => getPlayer()?.seekTo(to, true),
    volume: ({ to }) => {
      volume = to;
      applyVolume();
    },
    sound: (sound) => {
      ({ bands, night, live } = sound);
      applySound();
    },
    device: async ({ name }) => {
      device = name;
      isLost = false;
      await useDevice();
      checkDevices();
    },
    search,
    page: sayPage,
    mix: ({ id, purpose }) => mix(id, purpose),
    words: sayWords,
    subtitles: saySubtitles,
    row: sayRow,
    playlist: sayPlaylist,
    quality: ({ to }) => setQuality(to),
    ping: async ({ askedAt }) => {
      const from = performance.now();
      const isFine = await fetch('/generate_204', { cache: 'no-store', signal: AbortSignal.timeout(5000) }).then(({ ok }) => ok, () => false);
      say('pong', { askedAt, ms: isFine ? Math.round(performance.now() - from) : null });
    },
    check: () => document.dispatchEvent(new CustomEvent('yt-adblock-set', { detail: '{"check":true}' })),
  };
  document.addEventListener('hadar-do', ({ detail }) => {
    const order = JSON.parse(detail);
    orders[order.type]?.(order);
  });

  document.addEventListener('yt-adblock-engine', ({ detail }) => {
    const { type, result } = JSON.parse(detail);
    if (type === 'checked') say('checked', { result });
  });

  // The keys on the keyboard for the next and the previous song, from any program.
  const { setActionHandler } = MediaSession.prototype;
  const keys = { nexttrack: () => say('next'), previoustrack: () => say('previous') };
  MediaSession.prototype.setActionHandler = function (action, run) {
    return setActionHandler.call(this, action, keys[action] ?? run);
  };
  for (const action of Object.keys(keys)) navigator.mediaSession.setActionHandler(action, null);

  // --- What happens ---

  window.addEventListener('ended', ({ target }) => {
    if (target === getVideo() && !getPlayer()?.classList.contains('ad-showing')) say('ended', { id: getPlayer().getVideoData().video_id });
  }, true);

  // After a long while YouTube stops and asks whether anyone is listening.
  document.addEventListener('yt-popup-opened', () => {
    if (getVideo()?.paused && !isHeld && isMeantToPlay) getPlayer().playVideo();
  });
  setInterval(() => (window._lact = Date.now()), 60_000);

  let ad = null;
  function handleAd(video) {
    const isAd = Boolean(getPlayer()?.classList.contains('ad-showing'));
    if (isAd) {
      if (!ad) {
        ad = { rate: video.playbackRate };
        say('ad', { id: getPlayer().getVideoData().video_id });
        document.dispatchEvent(new CustomEvent('yt-adblock-set', { detail: '{"adWasShown":true}' }));
      }
      video.muted = true;
      video.playbackRate = 16;
      document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button')?.click();
    } else if (ad) {
      video.muted = false;
      video.playbackRate = ad.rate;
      ad = null;
    }
    return isAd;
  }

  let lastTime = 0;
  let current = '';
  let failedSince = 0;
  let lastTry = 0;

  // A sound card that is gone gives no error once the sound goes through our chain: the
  // song simply stands still. Then the card is opened again until the song moves.
  let stoodAt = -1;
  let standsSince = 0;
  let isSilent = false;
  function watchSound(video) {
    const now = Date.now();
    if (video.paused || video.readyState < 3 || connected !== video) {
      standsSince = now;
      return;
    }
    if (video.currentTime !== stoodAt) {
      if (!isSilent) standsSince = now;
      else if (now - lastTry > 1500) isSilent = false; // it really moves again
      stoodAt = video.currentTime;
      return;
    }
    if (now - standsSince < 2500) return;
    isSilent = true;
    if (now - lastTry < 4000) return;
    lastTry = now;
    context.setSinkId({ type: 'none' }).then(useDevice).catch(() => {});
  }
  let bars = 0; // measured below

  function look() {
    const player = getPlayer();
    const video = getVideo();
    if (!player?.getVideoData || !video) return;
    // The page may have opened with another song than the one we want now.
    const { video_id: id, title, author } = player.getVideoData();
    if (wanted && id && id !== wanted.id) return;
    if (id && id !== current) {
      current = id;
      failedSince = 0;
      lastTime = wanted?.at ?? 0;
      applyVolume();
      applySound();
      if (device) useDevice();
    }
    if (handleAd(video)) return;
    if (continueFrom && video.currentTime > 0) {
      if (continueFrom.id === id && continueFrom.at > 2) player.seekTo(continueFrom.at, true);
      continueFrom = null;
    }

    watchSound(video);

    const response = player.getPlayerResponse?.();
    readLoudness(response, id);
    const status = response?.playabilityStatus?.status;
    const hasError = Boolean(video.error || player.querySelector('.ytp-error')?.childElementCount);
    let isStopped = false;
    if (hasError || (status && status !== 'OK' && status !== 'LIVE_STREAM_OFFLINE')) {
      failedSince ||= Date.now();
      if (status === 'OK') {
        // The song is fine, so it is this computer: the sound card is gone. Try again.
        isStopped = true;
        if (Date.now() - lastTry > 4000) {
          lastTry = Date.now();
          player.loadVideoById({ videoId: id, startSeconds: lastTime });
        }
      } else if (Date.now() - failedSince > 5000) {
        failedSince = Infinity; // said once
        say('failed', { id: wanted?.id ?? id });
      }
    } else if (failedSince !== Infinity && video.currentTime > 0.1) failedSince = 0;

    const isPlaying = !video.paused && !video.ended;
    if (isPlaying && live && connected !== video) applySound();
    if (isPlaying) lastTime = video.currentTime;
    say('state', {
      id,
      title,
      author,
      time: video.currentTime,
      at: performance.timeOrigin + performance.now(),
      rate: video.playbackRate,
      // Our sound chain is heard a little later than the picture is seen.
      delay: connected === video && context.state === 'running' ? Math.min(0.4, (context.baseLatency || 0) + (context.outputLatency || 0)) : 0,
      length: video.duration || 0,
      isPlaying,
      isReady: video.readyState > 2 && video.currentTime > 0.05,
      bars,
      isLost: isLost || isSilent || (status === 'OK' && failedSince > 0 && failedSince !== Infinity),
    });
  }
  setInterval(look, 200);

  // Black bars above and below the picture, as a part of its height. A dark scene looks like
  // bars too, so the smallest of the last looks counts.
  // The browser makes these small copies on the side, so even a 4K picture costs nothing here.
  const smallCopy = async (video, width, height, cutAway = 0) => {
    const { videoWidth, videoHeight } = video;
    const top = videoHeight * cutAway;
    const copy = await createImageBitmap(video, 0, top, videoWidth, videoHeight - 2 * top, {
      resizeWidth: width, resizeHeight: height, resizeQuality: 'low',
    });
    const paint = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    paint.drawImage(copy, 0, 0);
    copy.close();
    return paint.getImageData(0, 0, width, height).data;
  };
  let looks = [];
  let barsOf = '';
  async function measureBars(video) {
    if (barsOf !== current) [looks, barsOf, bars] = [[], current, 0];
    const data = await smallCopy(video, 24, 90);
    if (barsOf !== current) return;
    const isBlack = (row) => {
      for (let i = row * 96; i < (row + 1) * 96; i += 4) if (data[i] + data[i + 1] + data[i + 2] > 60) return false;
      return true;
    };
    let rows = 0;
    while (rows < 22 && isBlack(rows) && isBlack(89 - rows)) rows++;
    if (rows === 22) return; // all dark: nothing to learn
    looks = [...looks, rows].slice(-8);
    if (looks.length >= 3) bars = Math.min(...looks) / 90;
  }
  setInterval(() => {
    const video = getVideo();
    if (video && !video.paused && video.readyState > 1 && !document.hidden) measureBars(video).catch(() => {});
  }, 500);

  // A tiny copy of the picture, to light the room with.
  let isLightWanted = true; // in the big screen there is no room to light
  let isCopying = false;
  orders.light = ({ isWanted }) => (isLightWanted = isWanted);
  setInterval(async () => {
    const video = getVideo();
    if (!isLightWanted || isCopying || !video || video.paused || video.readyState < 2 || document.hidden || getPlayer()?.classList.contains('ad-showing')) return;
    isCopying = true;
    const data = await smallCopy(video, 32, 18, bars).catch(() => null);
    isCopying = false;
    if (data?.some((value, i) => i % 4 < 3 && value > 6)) say('light', { pixels: btoa(String.fromCharCode(...data)) });
  }, 90);

  // How long each picture of the video stayed, for a while (see noteChange in ui/app.js).
  orders.watch = ({ time }) => {
    const video = getVideo();
    if (!video) return;
    const startedAt = performance.now();
    const gaps = [];
    let last = startedAt;
    let handle;
    const next = () => (handle = video.requestVideoFrameCallback(seen));
    const seen = () => {
      const now = performance.now();
      if (now - last > 90) gaps.push([Math.round(last - startedAt), Math.round(now - last)]);
      last = now;
      next();
    };
    next();
    setTimeout(() => {
      video.cancelVideoFrameCallback(handle);
      const rest = performance.now() - last;
      if (rest > 90) gaps.push([Math.round(last - startedAt), Math.round(rest)]);
      say('watched', { size: `${video.videoWidth}x${video.videoHeight}`, gaps });
    }, time);
  };

  document.addEventListener('selah-room', () => {
    say('hello', { id: new URLSearchParams(location.search).get('v') });
    checkDevices();
  });
})();

;
// What the window of the computer does for the room (src/main.js, src/services.js,
// src/player-preload.js), here on the TV, where the room and the player share one page.

const bridge = (() => {
  async function getJson(address, query = {}) {
    const url = new URL(address);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(10_000) });
    if (response.status === 404) return []; // both services use it for "nothing found"
    if (!response.ok) throw new Error(`${url.host} answered ${response.status}`);
    return response.json();
  }
  // Without an artist: every song of that name.
  async function lyrics({ artist, track }) {
    const url = 'https://lrclib.net/api/search';
    let results = await getJson(url, artist ? { track_name: track, artist_name: artist } : { track_name: track });
    if (!results.length && artist) results = await getJson(url, { q: `${artist} ${track}` });
    return results.map((item) => ({
      track: item.trackName ?? '', artist: item.artistName ?? '', duration: item.duration ?? 0, synced: item.syncedLyrics, plain: item.plainLyrics,
    }));
  }
  // The video id is never sent, only the first 4 characters of its hash, which match many.
  async function segments(id) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)));
    const prefix = [...hash.slice(0, 2)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const found = await getJson(`https://sponsor.ajay.app/api/skipSegments/${prefix}`, {
      categories: '["sponsor","selfpromo","interaction","intro","outro","music_offtopic"]',
      actionTypes: '["skip"]',
    });
    return (found.find((item) => item.videoID === id)?.segments ?? [])
      .map(({ segment: [start, end], category }) => ({ start, end, category }))
      .filter(({ start, end }) => end - start >= 1);
  }

  // New methods against ads, once a day, or every ten minutes when none of the known ones works
  async function findMethods(urgent) {
    const known = JSON.parse(localStorage.getItem('selah-methods') ?? '{"at":0,"methods":[]}');
    if (Date.now() - known.at > (urgent ? 10 * 60_000 : 24 * 60 * 60_000)) {
      const text = await fetch('https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/quick-fixes.txt', { credentials: 'omit', signal: AbortSignal.timeout(8000) }).then((answer) => (answer.ok ? answer.text() : ''), () => '');
      const methods = readMethods(text);
      Object.assign(known, { at: Date.now(), methods: methods.length ? methods : known.methods });
      localStorage.setItem('selah-methods', JSON.stringify(known));
    }
    const engine = JSON.parse(localStorage.getItem('ypl-engine') ?? '{}');
    if (known.methods.length) engine.extra = known.methods;
    document.dispatchEvent(new CustomEvent('yt-adblock-set', { detail: JSON.stringify({ engine, areMethodsNew: true }) }));
  }
  document.addEventListener('yt-adblock-engine', ({ detail }) => JSON.parse(detail).type === 'findMethods' && findMethods(true));
  setTimeout(() => findMethods(false), 6000);

  const quietly = (work) => (about) => work(about).catch(() => null); // no connection: null
  const nothing = () => {};
  return {
    lyrics: quietly(lyrics),
    segments: quietly(segments),
    version: async () => VERSION,
    google: async () => ({ answer: { isReady: false, isConnected: false, name: '' } }), // not on the TV yet
    window: (action) => action === 'close' && window.close(),
    tray: nothing, onOrder: nothing, note: nothing, download: nothing, onBig: nothing,
    alive: boot.isAlive,
    restart: boot.restart,
    onUpdate: (run) => boot.onUpdate(() => (document.hidden ? boot.restart() : run('ready'))), // when nobody looks, right away
  };
})();

function openRoom() {
document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: "https://fonts.googleapis.com/css2?family=Noto+Sans+Hebrew:wdth,wght@62.5..100,300..900&display=swap" }));
document.head.append(Object.assign(document.createElement('style'), { textContent: "/* A dark room lit by the song. Every color comes from one hue: that of the picture. */\n@property --hue { syntax: '<number>'; inherits: true; initial-value: 40; }\n:root {\n  --hue: 40;\n  --room: oklch(0.15 0.03 var(--hue));\n  --raised: oklch(0.27 0.045 var(--hue));\n  --lifted: oklch(0.36 0.06 var(--hue));\n  --light: oklch(0.85 0.14 var(--hue));\n  --on-light: oklch(0.2 0.05 var(--hue));\n  --text: oklch(0.975 0.01 var(--hue));\n  --soft: oklch(0.82 0.035 var(--hue));\n  --move: 0.7s cubic-bezier(0.25, 0.9, 0.25, 1);\n  --screen: min(66vw, calc((100vh - 495px) * 16 / 9));\n  --text-side: right; /* also for a name in the other language */\n  --panel: min(38vw, 660px);\n  --deck: max(var(--screen), min(930px, calc(100vw - 60px)));\n  --peek: clamp(315px, 19vw, 450px); /* the small window in the corner */\n  --side: 1; /* the side the room is read from: 1 is right, -1 is left */\n  color-scheme: dark;\n  transition: --hue 1s;\n}\n.steady { transition: none; }\n[dir='ltr'] { --side: -1; --text-side: left; }\n* { box-sizing: border-box; min-width: 0; }\n#selah { overflow: hidden; background: #000; color: var(--text); font: 400 24px/1.45 'Noto Sans Hebrew', 'Segoe UI', sans-serif; user-select: none; }\nbutton, input { font: inherit; color: inherit; }\nbutton { padding: 0; border: 0; background: none; cursor: pointer; }\nh1, h2, p, ul { margin: 0; padding: 0; list-style: none; }\ncanvas { display: block; }\nsvg { display: block; width: 36px; height: 36px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }\n:focus-visible { outline: 3px solid var(--text); outline-offset: 4.5px; }\n[hidden] { display: none !important; }\n\n/* --- The opening (ui/intro.js). The app is already working behind it. --- */\n#splash, #splash-light { position: fixed; z-index: 99; inset: 0; overflow: hidden; pointer-events: none; }\n#splash { background: #0b0c10; }\n#splash-light { opacity: 0; }\n:is(#splash, #splash-light) canvas { position: absolute; max-width: none; }\n#splash img { position: absolute; left: 50%; opacity: 0; transform: translateX(-50%); }\n\n/* The dark moment while the window changes its size */\n#veil { position: fixed; z-index: 90; inset: 0; background: #000; opacity: 0; pointer-events: none; transition: opacity 0.26s; }\n.veiled #veil { opacity: 1; transition-duration: 0.11s; }\n.veiled :is(#wall, .tv, #deck, .view, #names) { transition: none; }\n\n/* --- The window --- */\n#app { position: absolute; inset: 0; overflow: clip; background: var(--room); }\n/* Blurred while small and then enlarged: the same look for a fraction of the work. */\n#light { position: absolute; top: -12%; left: -12%; width: 15.5%; height: 15.5%; transform: scale(8); transform-origin: 0 0; filter: blur(18px) saturate(1.5) brightness(var(--glow, 1)); opacity: 0.85; }\n#shade { position: absolute; inset: 0; background: linear-gradient(color-mix(in oklch, var(--room) 62%, transparent), transparent 165px), radial-gradient(ellipse 90% 75% at 50% 34%, transparent 35%, color-mix(in oklch, var(--room) 55%, transparent) 100%), linear-gradient(transparent 46%, color-mix(in oklch, var(--room) 84%, transparent) 84%); transition: background-color 0.5s; }\n.away #shade { background-color: color-mix(in oklch, var(--room) 74%, transparent); }\n\n/* The window is moved by its top edge. */\nheader { -webkit-app-region: drag; position: absolute; z-index: 5; inset: 0 0 auto; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; height: 90px; padding: 0 33px; transition: opacity 0.4s; }\nheader button { -webkit-app-region: no-drag; }\nnav { display: flex; gap: 9px; }\nnav button { min-height: 66px; padding: 0 24px; border-radius: 148.5px; color: var(--soft); font-size: 25.5px; transition: color 0.2s, background 0.2s; }\nnav button:hover { color: var(--text); }\nnav button[aria-current] { color: var(--text); font-weight: 700; background: rgb(255 255 255 / 0.1); }\n.win { display: flex; gap: 3px; margin-inline: -12px; }\n.win:last-child { justify-self: end; }\n.win button { display: grid; place-items: center; width: 66px; height: 60px; border-radius: 15px; color: var(--soft); }\n.win button:hover { background: rgb(255 255 255 / 0.12); color: var(--text); }\n.win .close:hover { background: #d13438; color: #fff; }\n.win svg { width: 25.5px; height: 25.5px; }\n/* From the song back to the search or the list it was picked from */\n#return { position: absolute; top: 12px; inset-inline-start: 237px; display: flex; align-items: center; gap: 13.5px; max-width: min(420px, calc(50vw - 495px)); height: 66px; padding-inline: 9px 27px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 24px; font-weight: 600; transition: background 0.2s, color 0.2s, opacity 0.3s, transform var(--move), visibility 0s; }\n#return svg { flex: none; width: 48px; height: 48px; padding: 10.5px; border-radius: 50%; background: var(--light); color: var(--on-light); stroke-width: 2.4; transition: transform 0.25s; }\n#return span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#return:hover { background: rgb(255 255 255 / 0.2); }\n#return:hover svg { transform: translateX(calc(4.5px * var(--side))); }\n.away #return { visibility: hidden; opacity: 0; transform: translateX(calc(-14px * var(--side))); transition: opacity 0.2s, transform var(--move), visibility 0s 0.2s; }\n[dir='ltr'] #return { inset-inline-start: 168px; }\n[dir='ltr'] #return svg { scale: -1 1; }\n\n/* In English the room is mirrored, but Windows keeps its buttons on the right. */\n[dir='ltr'] .win:first-child { flex-direction: row-reverse; justify-self: end; order: 3; }\n[dir='ltr'] nav { order: 2; }\n[dir='ltr'] .win:last-child { justify-self: start; }\n[dir='ltr'] :is([data-do='back'], [data-do='next']) svg { transform: scaleX(-1); }\n\n/* --- Now playing: screens hanging in the room --- */\n.view { position: absolute; inset: 90px 0 0; transition: opacity 0.4s, transform var(--move), visibility 0s; }\n.view[inert] { visibility: hidden; opacity: 0; transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s; }\n#now[inert] { transform: scale(0.94); }\n/* It fades only when it is left. Coming from the corner of the home it would show up large for a moment. */\n#selah:not(.leaving) #now[inert] { transition: none; }\n#wall { position: absolute; top: 9px; left: 50%; width: var(--screen); aspect-ratio: 16 / 9; margin-left: calc(var(--screen) / -2); perspective: 2250px; transition: transform var(--move); }\n.tv { position: absolute; inset: 0; overflow: hidden; border-radius: 27px; background: var(--raised); cursor: pointer; transition: transform var(--move), opacity 0.6s, filter 0.6s; }\n.tv img { display: block; width: 100%; height: 100%; object-fit: cover; }\n/* The real video waits under the picture of the song, and is uncovered once it plays. */\n#stage { position: absolute; z-index: 2; inset: 0; overflow: hidden; border-radius: 27px; background: #000; box-shadow: 0 45px 135px rgb(0 0 0 / 0.5); opacity: 0; }\n/* The page in it always keeps one size and is only scaled. When its size changed, YouTube\n   laid everything out again and the video stood still for a moment. */\n#stage webview { position: absolute; top: 0; left: 0; width: var(--page); height: calc(var(--page) * 0.5625); transform: scale(var(--scale, 1)); transform-origin: 0 0; pointer-events: none; } /* the mouse belongs to this window, not to the page */\n#stage.live { opacity: 1; }\n/* Films come with black bars above and below. The screen on the wall is cut to the picture. */\n#selah:not(.big, .mini) :is(#stage, .tv) { clip-path: inset(var(--bars, 0%) 0 round 27px); }\n.tv[data-pos='0'].live { opacity: 0; transition: transform var(--move), opacity 0.35s; }\n.tv[data-pos='0'] { z-index: 3; box-shadow: 0 45px 135px rgb(0 0 0 / 0.5); }\n.tv[data-pos='1'] { transform: translateX(calc(-89% * var(--side))) rotateY(calc(26deg * var(--side))) scale(0.66); filter: brightness(0.5); }\n.tv[data-pos='-1'] { transform: translateX(calc(89% * var(--side))) rotateY(calc(-26deg * var(--side))) scale(0.66); filter: brightness(0.5); }\n.tv:is([data-pos='1'], [data-pos='-1']):hover { filter: brightness(0.85); }\n.tv[data-pos='2'] { transform: translateX(calc(-150% * var(--side))) scale(0.5); opacity: 0; pointer-events: none; }\n.tv[data-pos='-2'] { transform: translateX(calc(150% * var(--side))) scale(0.5); opacity: 0; pointer-events: none; }\n/* The light behind the screen, moved by the bass */\n#halo { position: absolute; z-index: 1; inset: calc(6% + var(--bars, 0%) * 0.56) 3%; border-radius: 90px; background: var(--light); filter: blur(69px); opacity: 0; }\n#floor { position: absolute; top: calc(100% + 7.5px); translate: 0 calc(var(--bars, 0%) / -0.46); left: 0; width: 100%; height: 46%; transform: scaleY(-1); filter: blur(18px); opacity: 0.5; mask: linear-gradient(transparent 20%, #000) no-repeat, linear-gradient(to right, transparent, #000 12% 88%, transparent) no-repeat; mask-composite: intersect; }\n\n#deck { position: absolute; left: 50%; bottom: 30px; width: var(--screen); min-width: min(930px, calc(100vw - 60px)); transform: translateX(-50%); transition: opacity 0.4s, transform var(--move); }\n/* Next to an open panel the names move over, so the panel may use the whole height. */\n#names { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 39px; align-items: center; transition: padding var(--move); }\n.open:not(.big) #names { padding-inline-start: max(0px, calc(4vw + var(--panel) + 39px - (100vw - var(--deck)) / 2)); }\n#title { text-align: var(--text-side); font-size: calc(clamp(60px, 5.6vw, 123px) * var(--fit, 1)); font-weight: 900; font-stretch: 62.5%; line-height: 0.95; letter-spacing: -0.01em; text-shadow: 0 3px 45px rgb(0 0 0 / 0.35); margin-bottom: -0.14em; padding-bottom: 0.2em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#artist { margin-top: 6px; overflow: hidden; color: var(--text); font-size: 33px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }\n.swap { animation: swap 0.6s cubic-bezier(0.2, 0.9, 0.3, 1); }\n@keyframes swap { from { opacity: 0; transform: translateY(27px); } }\n.line { appearance: none; display: block; width: 100%; height: 36px; margin: 0; background: linear-gradient(to left, var(--light) var(--fill, 0%), rgb(255 255 255 / 0.22) var(--fill, 0%)) center / 100% 6px no-repeat; cursor: pointer; }\n[dir='ltr'] .line { background-image: linear-gradient(to right, var(--light) var(--fill, 0%), rgb(255 255 255 / 0.22) var(--fill, 0%)); }\n.line::-webkit-slider-thumb { appearance: none; width: 22.5px; height: 22.5px; border-radius: 50%; background: var(--text); transform: scale(0); transition: transform 0.15s; }\n.line:is(:hover, :focus-visible)::-webkit-slider-thumb { transform: none; }\n.time { display: grid; grid-template-columns: auto 1fr auto; gap: 21px; align-items: center; margin-top: 18px; color: var(--soft); font-size: 21px; font-variant-numeric: tabular-nums; }\n.controls { display: grid; grid-template-columns: 1fr auto 1fr; gap: 24px; align-items: center; margin-top: 12px; }\n[data-do='like'][aria-pressed='true'] svg { fill: currentColor; }\n.transport { display: flex; align-items: center; gap: 27px; }\n.transport button { display: grid; place-items: center; width: 72px; height: 72px; border-radius: 50%; transition: background 0.15s, color 0.15s, transform 0.15s; }\n.transport button:not(.play):hover { background: rgb(255 255 255 / 0.13); }\n.transport svg { width: 45px; height: 45px; fill: currentColor; stroke: none; }\n.transport .play { width: 99px; height: 99px; background: var(--light); color: var(--on-light); }\n.play:hover { transform: scale(1.06); }\n.play:active { transform: scale(0.95); }\n.playing .if-paused, #selah:not(.playing) .if-playing { display: none; }\n/* Each button stands by what it is about: what is felt for the song by its name, the sound by the\n   volume, and what is seen on the other side. */\n.feel button::after { margin-bottom: 7.5px; }\n.feel { grid-area: 1 / 2 / 3; display: flex; gap: 15px; }\n.feel button { display: grid; place-items: center; width: 84px; height: 84px; border-radius: 50%; background: rgb(255 255 255 / 0.08); transition: background 0.15s, color 0.15s, transform 0.15s; }\n.feel button:hover { background: rgb(255 255 255 / 0.17); }\n.feel button:active { transform: scale(0.92); }\n.feel button[aria-pressed='true'] { background: color-mix(in oklch, var(--light) 24%, transparent); color: var(--light); }\n.feel svg { width: 42px; height: 42px; }\n.tools { display: flex; gap: 6px; margin-inline-start: -10px; }\n:is(.tools, .volume) button { display: grid; flex: none; place-items: center; width: 69px; height: 69px; border-radius: 50%; transition: background 0.15s, color 0.15s; }\n:is(.tools button, [data-do='sound']) { color: var(--soft); }\n:is(.tools, .volume) button:hover { background: rgb(255 255 255 / 0.13); color: var(--text); }\n:is(.tools, .volume) button:is([aria-pressed='true'], [aria-expanded='true']) { color: var(--light); }\n/* Their names, for whoever points at them */\n:is(.feel, .tools, .volume) button { position: relative; }\n:is(.feel, .tools, .volume) button::after { content: attr(aria-label); position: absolute; z-index: 3; bottom: 100%; left: 50%; padding: 6px 15px 7.5px; border-radius: 15px; background: rgb(0 0 0 / 0.82); color: #fff; font-size: 20.25px; font-weight: 500; line-height: 1.2; white-space: nowrap; opacity: 0; transform: translate(-50%, 6px); transition: opacity 0.14s, transform 0.14s; pointer-events: none; }\n:is(.feel, .tools, .volume) button:is(:hover, :focus-visible):not([aria-expanded='true'])::after { opacity: 1; transform: translate(-50%, 0); transition-delay: 0.12s; }\n\n/* The volume: always in sight, with its number */\n.volume { display: flex; align-items: center; gap: 12px; justify-self: end; width: min(420px, 100%); }\n.volume output { flex: none; width: 3.1em; font-size: 25.5px; font-weight: 700; font-variant-numeric: tabular-nums; text-align: end; }\n.silent .if-heard, #selah:not(.silent) .if-silent { display: none; }\n/* and large for a moment while it changes */\n#flash { position: absolute; z-index: 4; top: 50%; left: 50%; padding: 6px 51px 15px; border-radius: 51px; background: rgb(0 0 0 / 0.55); font-size: 126px; font-weight: 900; font-stretch: 75%; line-height: 1.15; opacity: 0; transform: translate(-50%, -50%) scale(0.92); transition: opacity 0.35s, transform 0.35s; pointer-events: none; }\n#flash.on { opacity: 1; transform: translate(-50%, -50%); transition-duration: 0.08s; }\n\n/* What comes next, under the screen on the side */\n#upnext { position: absolute; top: calc(var(--screen) * 0.5625 * 0.845 + 33px); inset-inline-end: 36px; display: grid; gap: 3px; width: calc((100vw - var(--screen)) / 2 - 84px); text-align: start; transition: opacity 0.3s; }\n#upnext small { color: var(--soft); font-size: 21px; }\n#upnext b { text-align: var(--text-side); display: -webkit-box; overflow: hidden; font-size: 25.5px; line-height: 1.25; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n/* Subtitles: what was said already is bright, and the rest waits. #subs is the part of the\n   picture that is seen, and they stay whole in it wherever they were dragged and whatever\n   their size: --x is the place of their middle, --y is 0 at the top and 1 at the bottom. */\n#subs { --room: 0px; position: absolute; z-index: 4; inset: var(--bars, 0%) 0; container-type: size; pointer-events: none; }\n#sub { --size: 1; --low: calc(100cqh - 100% - var(--screen) * 0.028); --want: var(--low); position: absolute; top: 0; left: 0; width: max-content; max-width: 88cqw; padding: 0.22em 0.7em 0.32em; border-radius: 0.5em; background: rgb(8 9 12 / 0.8); font-size: max(18px, calc(clamp(25.5px, var(--screen) * 0.0275, 87px) * var(--size))); font-weight: 600; line-height: 1.32; text-align: center; translate: clamp(1cqw, var(--x, 0.5) * 100cqw - 50%, 99cqw - 100%) max(0px, min(var(--want), 100cqh - 100% - var(--room))); pointer-events: auto; cursor: grab; touch-action: none; transition: translate 0.35s cubic-bezier(0.2, 0.8, 0.2, 1); }\n#sub.placed { --want: calc((100cqh - 100%) * var(--y)); }\n#sub p { text-wrap: balance; }\n#sub span { color: rgb(255 255 255 / 0.46); }\n#sub .said { color: #fff; }\n/* Under the mouse they show that they can be moved, and made larger from every corner */\n#sub::after { content: ''; position: absolute; inset: 0; border-radius: inherit; box-shadow: 0 0 0 2.25px rgb(255 255 255 / 0.55); opacity: 0; transition: opacity 0.15s; pointer-events: none; }\n#sub i { position: absolute; z-index: 1; width: 39px; height: 39px; margin: -13px; opacity: 0; transition: opacity 0.15s; cursor: nwse-resize; }\n#sub i::after { content: ''; position: absolute; inset: 10.5px; border-radius: 50%; background: #fff; box-shadow: 0 1.5px 9px rgb(0 0 0 / 0.5); transition: transform 0.15s; }\n#sub i:hover::after { transform: scale(1.25); }\n#sub i:nth-of-type(1) { top: 0; left: 0; }\n#sub i:nth-of-type(2) { top: 0; left: 100%; cursor: nesw-resize; }\n#sub i:nth-of-type(3) { top: 100%; left: 100%; }\n#sub i:nth-of-type(4) { top: 100%; left: 0; cursor: nesw-resize; }\n#sub:hover::after, #sub:hover i, .holding #sub::after, .holding #sub i { opacity: 1; }\n.big.quiet:not(.holding) #sub { cursor: none; }\n.big.quiet:not(.holding) #sub::after, .big.quiet:not(.holding) #sub i { opacity: 0; }\n.holding #sub { cursor: grabbing; transition: none; }\n/* a line down the middle, when they are exactly on it */\n#subs::before { content: ''; position: absolute; inset: 0 calc(50% - 1.13px); background: linear-gradient(transparent, rgb(255 255 255 / 0.5) 20% 80%, transparent); opacity: 0; }\n.holding.centred #subs::before { opacity: 1; }\n.offering #subs { --room: calc(var(--screen) * 0.228); }\n.big #subs { inset: calc((var(--screen) * 0.5625 - 100vh) / 2) calc((var(--screen) - 100vw) / 2); }\n.big #sub { --low: calc(94cqh - 100%); }\n.big:not(.quiet) #subs { --room: calc(393px + 6vh); }\n.big.offering #subs { --room: calc(375px + 22vw * 0.5625 + 6vh); }\n.big.holding #subs { --room: 0px; }\n.big.holding #deck { opacity: 0; }\n.mini #subs { inset: 0; }\n.mini #sub { --x: 0.5 !important; --size: 1 !important; --want: calc(100cqh - 100% - 15px); pointer-events: none; }\n.mini:hover #subs { opacity: 0; }\n\n/* Before the end of a song: what comes next, and two other ways to go on */\n#offers { --gap: clamp(15px, calc(var(--screen) * 0.016), 36px); position: absolute; z-index: 4; inset: auto 0 var(--bars, 0%); display: flex; justify-content: center; gap: var(--gap); padding: calc(var(--screen) * 0.09) 5% calc(var(--screen) * 0.022); border-radius: 0 0 27px 27px; background: linear-gradient(transparent, rgb(0 0 0 / 0.86) 62%); opacity: 0; pointer-events: none; transition: opacity 0.5s; }\n.offering #offers { opacity: 1; pointer-events: auto; }\n#offers button { flex: 0 1 calc(var(--screen) * 0.2); text-align: start; opacity: 0.72; transform: translateY(39px); transition: opacity 0.3s, transform var(--move); }\n.offering #offers button { transform: none; }\n.offering #offers button:nth-child(2) { transition-delay: 0s, 0.07s; }\n.offering #offers button:nth-child(3) { transition-delay: 0s, 0.14s; }\n#offers button:is(:hover, :focus-visible, [aria-pressed='true']) { opacity: 1; }\n#offers i { position: relative; display: block; overflow: hidden; aspect-ratio: 16 / 9; margin-bottom: 13.5px; border-radius: 18px; box-shadow: 0 0 0 0 var(--light); transition: box-shadow 0.25s; }\n#offers button:not([aria-pressed='true']):hover i { box-shadow: 0 0 0 3px rgb(255 255 255 / 0.55); }\n#offers [aria-pressed='true'] i { box-shadow: 0 0 0 4.5px var(--light); }\n#offers img { display: block; width: 100%; height: 100%; object-fit: cover; }\n/* The time that is left, on the one that comes next */\n#offers i::after { content: ''; position: absolute; inset: auto 0 0; height: 7.5px; background: linear-gradient(var(--light) 0 0) right / var(--left, 0%) 100% no-repeat rgb(0 0 0 / 0.55); opacity: 0; transition: background-size 0.3s linear, opacity 0.25s; }\n[dir='ltr'] #offers i::after { background-position: left; }\n#offers [aria-pressed='true'] i::after { opacity: 1; }\n#offers :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#offers b { font-size: clamp(21px, calc(var(--screen) * 0.0165), 37.5px); line-height: 1.25; color: #fff; }\n#offers span { color: rgb(255 255 255 / 0.72); font-size: clamp(18.75px, calc(var(--screen) * 0.013), 28.5px); }\n\n#upnext:hover b { text-decoration: underline; text-underline-offset: 6px; }\n@media (max-width: 1620px) { #upnext { display: none; } }\n\n/* A song that is still loading */\n.waiting .play { animation: breathe 0.8s infinite alternate ease-in-out; }\n@keyframes breathe { to { opacity: 0.55; } }\n/* Lyrics: the screen steps aside */\n#lyrics { position: absolute; top: 0; inset-inline-start: 5vw; width: 37vw; height: calc(var(--screen) * 0.5625); overflow: hidden; opacity: 0; visibility: hidden; transform: translateX(calc(60px * var(--side))); mask: linear-gradient(transparent, #000 14% 82%, transparent); transition: opacity 0.4s, transform var(--move), visibility 0s 0.4s; }\n#lines { transition: transform 0.6s cubic-bezier(0.25, 0.9, 0.25, 1); }\n#lines p { text-align: var(--text-side); padding: 10.5px 0; font-size: clamp(36px, 3vw, 66px); font-weight: 800; font-stretch: 75%; line-height: 1.1; text-wrap: balance; color: rgb(255 255 255 / 0.32); transition: color 0.35s; cursor: pointer; }\n#lines p[data-part]:not(:first-child) { margin-top: 0.6em; }\n#lines p.past { color: rgb(255 255 255 / 0.5); }\n#lines p.on { color: var(--text); }\n#lyrics.plain { overflow-y: auto; scrollbar-width: none; }\n#lyrics.plain p { padding: 3px 0; font-size: 33px; font-weight: 500; font-stretch: 100%; color: var(--text); cursor: default; }\n#lyrics.untimed p { padding: 7.5px 0; font-size: 39px; cursor: pointer; }\n#lyrics.untimed p:hover { color: var(--light); }\n#lyrics.none p { margin-top: 20%; color: var(--soft); cursor: default; }\n#lyrics.none { mask: none; }\n#about { position: absolute; top: calc(var(--screen) * 0.5625 + 3px); inset-inline-start: 5vw; display: flex; align-items: center; gap: 6px; color: var(--soft); font-size: 20.25px; opacity: 0; visibility: hidden; }\n.sing #about { opacity: 1; visibility: visible; }\n#about button { min-height: 54px; padding: 0 18px; border-radius: 148.5px; }\n#about button:hover { background: rgb(255 255 255 / 0.12); color: var(--text); }\n.sing #lyrics { opacity: 1; visibility: visible; transform: none; transition: opacity 0.5s 0.15s, transform var(--move); }\n.aside #wall { transform: translateX(calc(-22vw * var(--side))) scale(0.74); }\n.aside :is(#floor, #upnext) { opacity: 0; pointer-events: none; }\n.aside.big #wall { transform: translateY(-50%); }\n.aside .tv:not([data-pos='0']) { opacity: 0; pointer-events: none; }\n\n/* Big screen */\n.big { --screen: max(100vw, calc(100vh * 16 / 9)); }\n.big #now { inset: 0; }\n.big #wall { top: 50%; transform: translateY(-50%); transition: none; }\n.big #stage { border-radius: 0; }\n.big .tv { border-radius: 0; }\n/* Here the picture of the song would cover everything for a moment, over a video that already\n   plays. So one video goes dark and the next one comes out of the dark. */\n.big.started .tv { display: none; }\n.big #stage.live { transition: opacity 0.3s; }\n.big .tv:not([data-pos='0']), .big :is(#floor, #upnext, #halo, #light, #shade) { display: none; }\n.big :is(#lyrics, #about) { visibility: hidden; }\n.big header { opacity: 0; pointer-events: none; }\n.big #deck { width: min(1650px, calc(100vw - 120px)); bottom: 51px; }\n.big.quiet { cursor: none; }\n.big.quiet #deck { opacity: 0; transform: translate(-50%, 45px); }\n.big #now::after { content: ''; position: absolute; pointer-events: none; inset: 40% 0 0; background: linear-gradient(transparent, rgb(0 0 0 / 0.7)); transition: opacity 0.4s; }\n.big.quiet #now::after { opacity: 0; }\n.big #deck { z-index: 2; }\n/* The ideas stand above the buttons, in one place whether the buttons are in sight or not. */\n.big #offers { inset: auto 0 calc((var(--screen) * 0.5625 - 100vh) / 2); padding: 16vh 5% 264px; border-radius: 0; }\n.big #offers button { flex-basis: min(450px, 21vw); }\n.big.offering #names { visibility: hidden; }\n.big.offering #now::after { display: none; } /* they bring their own shade */\n\n/* The panel for the sound and for the settings. It stands beside the screen, never on it. */\n/* Graphite and white, whatever song is playing. Color is kept for what the lights say. */\n#panel { --raised: #24262c; --lifted: #30333b; --light: #fff; --on-light: #15161a; --text: #f5f6f8; --soft: #9ea3ae; position: absolute; z-index: 6; top: 9px; inset-inline-start: 4vw; display: grid; gap: 21px; align-content: start; width: var(--panel); max-height: calc(100vh - 90px - 201px); padding: 24px 36px 24px; overflow-y: auto; scrollbar-width: none; border-radius: 42px; background: #15161a; color: var(--text); box-shadow: 0 36px 120px rgb(0 0 0 / 0.45), inset 0 0 0 1.5px rgb(255 255 255 / 0.06); opacity: 0; visibility: hidden; transform: translateX(calc(60px * var(--side))); transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s; }\n.open #panel { opacity: 1; visibility: visible; transform: none; transition: opacity 0.35s 0.08s, transform var(--move); }\n.open :is(#lyrics, #about) { opacity: 0; visibility: hidden; }\n#panel > header { all: unset; display: flex; align-items: center; gap: 3px; margin-bottom: -8px; }\n#panel h2 { flex: 1; font-size: 42px; font-weight: 900; font-stretch: 75%; line-height: 1.1; }\n#panel h3 { margin: 0 0 12px; color: var(--soft); font-size: 22.5px; font-weight: 500; }\n#panel > header button { display: grid; color: var(--soft); place-items: center; width: 66px; height: 66px; margin-inline-end: -10px; border-radius: 50%; }\n#panel > header button:is(:hover, [aria-expanded='true']) { color: var(--text); }\n#panel > header button:hover { background: rgb(255 255 255 / 0.14); }\n#panel > header .leave { width: 60px; height: 60px; margin-inline: -2px 18px; background: var(--light); color: var(--on-light); transition: background 0.2s; }\n#panel > header .leave:hover { background: #d9dce3; color: var(--on-light); }\n.leave svg { transition: transform 0.25s; }\n#panel .leave svg { width: 30px; height: 30px; stroke-width: 2.4; }\n#panel .leave:hover svg { transform: translateX(calc(4.5px * var(--side))); }\n[dir='ltr'] #panel .leave svg { scale: -1 1; }\n.open #return { visibility: hidden; opacity: 0; } /* the panel has its own */\n#panel section { display: grid; gap: 21px; }\n#wave { width: 100%; height: 144px; color: var(--light); }\n.presets { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }\n.presets button, .choices button { border-radius: 24px; background: var(--raised); transition: background 0.2s, color 0.2s; }\n.presets button { display: grid; justify-items: center; gap: 7.5px; padding: 16.5px 6px 13.5px; }\n.presets svg { width: 78px; height: 36px; stroke-width: 2.4; }\n:is(.presets, .choices) button:hover { background: #3b3f49; }\n:is(.presets, .choices) button[aria-pressed='true'] { background: var(--light); color: var(--on-light); font-weight: 700; }\n.choices { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 12px; }\n.choices button { min-height: 69px; }\n.device { display: flex; align-items: center; gap: 18px; width: 100%; min-height: 72px; text-align: start; }\n.device i { flex: none; width: 15px; height: 15px; border-radius: 50%; background: #54d08a; }\n.device b { flex: 1; overflow: hidden; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }\n.device span { color: var(--soft); }\n.device:hover span { color: var(--text); }\n.lost .device i { background: #ffb224; }\n#devices { display: grid; }\n#devices button { display: flex; align-items: center; justify-content: space-between; min-height: 69px; margin: 0 -10px; padding: 0 15px; border-radius: 19.5px; text-align: start; }\n#devices button:hover { background: var(--lifted); }\n#devices small { margin-inline-start: 15px; color: var(--soft); font-size: 21px; }\n#devices svg { width: 30px; height: 30px; color: var(--light); }\n#devices button:not([aria-pressed='true']) svg { display: none; }\n.row { display: flex; align-items: center; justify-content: space-between; gap: 24px; min-height: 81px; cursor: pointer; }\n.rows { display: grid; gap: 3px; }\ninput[role='switch'] { appearance: none; position: relative; flex: none; width: 69px; height: 40.5px; margin: 0; border-radius: 21px; background: rgb(255 255 255 / 0.25); cursor: pointer; transition: background 0.2s; }\ninput[role='switch']::before { content: ''; position: absolute; top: 4.5px; inset-inline-start: 4.5px; width: 31.5px; height: 31.5px; border-radius: 50%; background: #fff; transition: inset-inline-start 0.2s; }\ninput[role='switch']:checked { background: var(--light); }\ninput[role='switch']:checked::before { inset-inline-start: 33px; background: var(--on-light); }\n.keys { display: flex; flex-wrap: wrap; gap: 12px 21px; color: var(--soft); font-size: 21px; }\n.keys li { display: flex; align-items: center; gap: 10.5px; }\n.keys .credits { width: 100%; justify-content: center; font-size: 18.75px; opacity: 0.75; }\nkbd { font: inherit; }\n.keys kbd { display: grid; place-items: center; min-width: 45px; height: 42px; padding: 0 12px; border-radius: 12px; background: var(--lifted); box-shadow: inset 0 -3px 0 rgb(0 0 0 / 0.28); color: var(--text); font-size: 19.5px; font-weight: 600; }\n\n/* Three lights. Their colors always mean the same. */\n[data-level] { --lamp: #7b7f8a; }\n[data-level='ok'] { --lamp: #34d17c; }\n[data-level='warn'] { --lamp: #ffb224; }\n[data-level='bad'] { --lamp: #ff5a4f; }\n.status { display: grid; grid-template-columns: repeat(3, 1fr); padding: 9px 0 3px; }\n.status button { display: grid; justify-items: center; gap: 13.5px; border-radius: 27px; color: var(--soft); font-size: 21.75px; }\n.status button:hover { color: var(--text); }\n.status i { position: relative; display: grid; place-items: center; width: 90px; height: 90px; border-radius: 50%; background: color-mix(in srgb, var(--lamp) 15%, transparent); color: var(--lamp); transition: background 0.4s, color 0.4s, transform 0.2s; }\n.status button:hover i { transform: scale(1.06); }\n.status i svg { width: 40.5px; height: 40.5px; }\n.status i::after { content: ''; position: absolute; inset: 0; border: 3px solid var(--lamp); border-radius: 50%; opacity: 0; animation: lamp 3s infinite ease-out; }\n.status button:nth-child(2) i::after { animation-delay: 0.4s; }\n.status button:nth-child(3) i::after { animation-delay: 0.8s; }\n.status [data-level='bad'] i { background: var(--lamp); color: #fff; }\n.status [data-level='bad'] i::after { animation-duration: 1.1s; }\n.status [data-level='unknown'] i::after { animation: none; }\n.status [data-level='busy'] i { animation: breathe 0.5s infinite alternate ease-in-out; }\n@keyframes lamp { from { opacity: 0.6; transform: none; } 60%, to { opacity: 0; transform: scale(1.35); } }\n#trouble { display: flex; align-items: center; justify-content: space-between; gap: 21px; padding: 18px 24px; border-radius: 24px; background: color-mix(in srgb, var(--lamp) 16%, transparent); color: var(--text); font-size: 22.5px; line-height: 1.4; animation: swap 0.4s; }\n#trouble button { flex: none; min-height: 60px; padding: 0 24px; border-radius: 148.5px; background: var(--lamp); color: #16120a; font-weight: 700; }\n/* The same light on the button that opens the settings */\n[data-do='settings'] { position: relative; }\n[data-do='settings']:is([data-level='warn'], [data-level='bad'])::after { content: ''; position: absolute; top: 9px; inset-inline-end: 10.5px; width: 15px; height: 15px; border: 3px solid var(--room); border-radius: 50%; box-sizing: content-box; background: var(--lamp); }\n\n.row > svg { flex: none; width: 37.5px; height: 37.5px; color: var(--soft); transition: color 0.3s; }\n.row:has(input:checked) > svg { color: var(--text); }\n#orb { fill: currentColor; }\n.row > span { flex: 1; font-size: 25.5px; }\n.row > span small { display: block; overflow: hidden; color: var(--soft); font-size: 20.25px; line-height: 1.3; text-overflow: ellipsis; white-space: nowrap; }\n#account { cursor: default; }\n#account-do { flex: none; min-height: 60px; padding: 0 27px; border-radius: 18px; background: var(--raised); font-size: 21.75px; font-weight: 600; }\n#account-do:hover { background: var(--lifted); }\n.row .choices { flex: none; gap: 3px; padding: 4.5px; border-radius: 19.5px; background: var(--raised); }\n.row .choices button { min-height: 51px; padding: 0 19.5px; border-radius: 15px; background: none; color: var(--soft); font-size: 21.75px; }\n.row .choices button:hover { background: none; color: var(--text); }\n.row .choices button[aria-pressed='true'] { background: var(--light); color: var(--on-light); }\n\n/* The numbers, only with their signs */\n.numbers { display: grid; grid-template-columns: repeat(3, 1fr); padding-top: 21px; border-top: 1.5px solid var(--raised); }\n.numbers li { display: flex; align-items: center; justify-content: center; gap: 12px; min-height: 60px; }\n.numbers li + li { border-inline-start: 1.5px solid var(--raised); }\n.numbers svg { flex: none; width: 28.5px; height: 28.5px; color: var(--soft); }\n.numbers b { font-size: 27px; font-weight: 700; font-variant-numeric: tabular-nums; }\n.numbers button { display: grid; place-items: center; width: 54px; height: 54px; margin-inline: -4px -8px; border-radius: 50%; }\n.numbers button:hover { background: var(--lifted); }\n.numbers button:hover svg { color: var(--text); }\n\n.enter > *, .enter .row { animation: enter 0.5s backwards cubic-bezier(0.2, 0.9, 0.3, 1); }\n.enter > :nth-child(2) { animation-delay: 0.06s; }\n.enter > :nth-child(3) { animation-delay: 0.1s; }\n.enter > :nth-child(4) { animation-delay: 0.2s; }\n.enter > :nth-child(5) { animation-delay: 0.25s; }\n.enter > :nth-child(6) { animation-delay: 0.3s; }\n.enter .row:nth-child(2) { animation-delay: 0.14s; }\n.enter .row:nth-child(3) { animation-delay: 0.18s; }\n.enter .row:nth-child(4) { animation-delay: 0.22s; }\n@keyframes enter { from { opacity: 0; transform: translateY(24px); } }\n.big #panel { top: 6vh; max-height: 60vh; }\n\n/* --- Home: one large picture, and rows under it --- */\n#home { inset: 0; --side-room: max(5vw, 36px); --top: clamp(375px, 47vh, 780px); }\n#home[inert] { transform: scale(1.03); }\n#hero { position: absolute; z-index: 0; inset: 0; }\n/* The picture fills the whole window. It is darker where the words are, and under the rows. */\n#hero-picture { position: absolute; inset: 0; }\n#hero-picture img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 22%; opacity: 0; transform: scale(1.06); transition: opacity 0.6s, transform 1.8s cubic-bezier(0.2, 0.8, 0.2, 1); }\n#hero-picture .on { opacity: 1; transform: none; }\n#hero::before { --dark: color-mix(in oklch, var(--room) 72%, #000); content: ''; position: absolute; z-index: 1; inset: 0; background: linear-gradient(color-mix(in srgb, var(--dark) 62%, transparent), transparent 195px), linear-gradient(to left, color-mix(in srgb, var(--dark) 88%, transparent), color-mix(in srgb, var(--dark) 52%, transparent) 36%, transparent 66%), linear-gradient(transparent 22%, color-mix(in srgb, var(--dark) 74%, transparent) 54%, var(--dark) 84%); }\n[dir='ltr'] #hero::before { background: linear-gradient(color-mix(in srgb, var(--dark) 62%, transparent), transparent 195px), linear-gradient(to right, color-mix(in srgb, var(--dark) 88%, transparent), color-mix(in srgb, var(--dark) 52%, transparent) 36%, transparent 66%), linear-gradient(transparent 22%, color-mix(in srgb, var(--dark) 74%, transparent) 54%, var(--dark) 84%); }\n#hero-text { position: absolute; z-index: 2; inset-inline-start: var(--side-room); bottom: calc(100% - var(--top) + 21px); width: min(46vw, 960px); }\n#hero-label { display: block; margin-bottom: 12px; color: var(--light); font-size: 22.5px; font-weight: 600; }\n#hero-title { display: -webkit-box; overflow: hidden; padding-bottom: 0.1em; text-align: var(--text-side); font-size: clamp(57px, min(5.4vw, 9.500vh), 132px); font-weight: 900; font-stretch: 62.5%; line-height: 0.98; text-shadow: 0 3px 45px rgb(0 0 0 / 0.4); -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#hero-artist { margin-top: 3px; overflow: hidden; font-size: 30px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }\n#hero .row { justify-content: start; gap: 15px; margin-top: 18px; cursor: default; }\n#hero-play { display: flex; align-items: center; gap: 12px; height: 72px; padding: 0 36px 0 42px; border-radius: 148.5px; background: var(--light); color: var(--on-light); font-size: 27px; font-weight: 700; transition: transform 0.15s, background 0.5s; }\n#hero-play:hover { transform: scale(1.04); }\n#hero-play svg { fill: currentColor; stroke: none; margin-inline-start: -8px; }\n#hero-extras .extras { opacity: 1; gap: 9px; }\n#hero-extras .extras button { width: 72px; height: 72px; background: rgb(255 255 255 / 0.12); color: var(--text); }\n#hero-extras .extras button:hover { background: rgb(255 255 255 / 0.22); }\n/* Behind the picture nothing is seen. */\n.at-home.pictured:not(.nothing) :is(#light, #shade) { visibility: hidden; }\n\n#rows { position: absolute; z-index: 1; inset: calc(var(--top) + 3px) 0 0; overflow: hidden auto; scrollbar-width: none; padding: 12px 0 66px; mask: linear-gradient(transparent, #000 27px); }\n.started:not(.undocked) #rows { padding-bottom: 360px; }\n/* Only the rows in sight are worked on. */\n#rows { --card: clamp(285px, 17.500vw, 450px); --strip: calc((var(--card) - 27px) * 0.5625 + 42px); }\n#rows section { position: relative; margin-bottom: 18px; }\n#rows section:not(.genres) { content-visibility: auto; contain-intrinsic-block-size: calc(var(--strip) + 51px); }\n#rows h2 { display: flex; align-items: center; gap: 9px; min-height: 51px; padding-inline: var(--side-room); font-size: 28.5px; font-weight: 700; }\n#rows ul { min-height: var(--strip); display: flex; gap: 9px; overflow: auto hidden; scrollbar-width: none; padding: 6px calc(var(--side-room) - 13.5px) 9px; scroll-padding-inline: var(--side-room); }\n#rows li { position: relative; flex: none; width: var(--card); padding: 13.5px; border-radius: 30px; }\n#rows li i { position: relative; z-index: 0; display: block; overflow: hidden; aspect-ratio: 16 / 9; border-radius: 19.5px; background: rgb(255 255 255 / 0.07); }\n.card { cursor: pointer; }\n.card.at { background: rgb(255 255 255 / 0.11); }\n.card img { display: block; width: 100%; height: 100%; object-fit: cover; }\n.card i::after { content: ''; position: absolute; z-index: 2; inset: 0; border-radius: inherit; box-shadow: inset 0 0 0 3.75px var(--light); opacity: 0; }\n.card.at i::after { opacity: 1; }\n/* How much of it was played */\n.card em { position: absolute; z-index: 2; inset: auto 31.5px 25.5px; height: 6px; border-radius: 13.5px; background: linear-gradient(var(--light) 0 0) right / var(--done) 100% no-repeat rgb(0 0 0 / 0.6); }\n[dir='ltr'] .card em { background-position: left; }\n/* The name stands on the picture itself. */\n.card > div:not(.extras) { position: absolute; z-index: 1; inset: auto 13.5px 13.5px; overflow: hidden; padding: 57px 19.5px 13.5px; border-radius: 0 0 19.5px 19.5px; background: linear-gradient(transparent, rgb(0 0 0 / 0.84) 62%); }\n.card.half > div:not(.extras) { padding-bottom: 28.5px; }\n.card :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.card b { color: #fff; font-size: 24px; line-height: 1.25; }\n.card span { color: rgb(255 255 255 / 0.74); font-size: 19.5px; line-height: 1.35; }\n.card small { position: absolute; z-index: 2; top: 25.5px; inset-inline-start: 25.5px; padding: 4.5px 13.5px; border-radius: 12px; background: rgb(0 0 0 / 0.72); color: #fff; font-size: 19.5px; font-weight: 600; }\n.card .extras { position: absolute; z-index: 2; top: 24px; inset-inline-end: 24px; gap: 9px; }\n.card:is(:hover, :focus-within) .extras { opacity: 1; }\n.card .extras button { width: 54px; height: 54px; background: rgb(0 0 0 / 0.74); color: #fff; }\n.card .extras button:hover { background: var(--light); color: var(--on-light); }\n.ghost i { animation: breathe 0.9s infinite alternate ease-in-out; }\n.failed { display: none; }\n.all { display: grid; place-items: center; width: 51px; height: 51px; border-radius: 50%; color: var(--soft); opacity: 0; transition: opacity 0.2s, background 0.15s; }\nsection:hover > h2 .all, .all:focus-visible { opacity: 1; }\n.all:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.all svg { width: 28.5px; height: 28.5px; }\n.all .solid { fill: currentColor; stroke: none; }\n.turn { position: absolute; z-index: 3; top: calc(64.5px + clamp(258px, calc(17.500vw - 27px), 423px) * 0.28 - 34.5px + 13.5px); display: grid; place-items: center; width: 69px; height: 69px; border-radius: 50%; background: rgb(0 0 0 / 0.78); color: #fff; opacity: 0; pointer-events: none; transition: opacity 0.2s, background 0.15s; }\n.turn.after { inset-inline-end: 21px; }\n.turn.before { inset-inline-start: 21px; }\n.turn.before svg, [dir='ltr'] .turn.after svg { transform: scaleX(-1); }\n[dir='ltr'] .turn.before svg { transform: none; }\nsection.has-after:hover .turn.after, section.has-before:hover .turn.before { opacity: 1; pointer-events: auto; }\n.turn:hover { background: var(--light); color: var(--on-light); }\n.genres > div { display: flex; flex-wrap: wrap; gap: 10.5px; padding: 9px var(--side-room) 18px; }\n.genres button { min-height: 60px; padding: 0 21px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 22.5px; font-weight: 600; transition: background 0.15s, color 0.15s; }\n.genres button:hover { background: var(--light); color: var(--on-light); }\n#offline { position: absolute; inset: 0; display: none; align-content: center; justify-items: center; gap: 24px; color: var(--soft); font-size: 30px; text-align: center; }\n.nothing #offline { display: grid; }\n.nothing #rows { visibility: hidden; }\n#offline button { min-height: 72px; padding: 0 36px; border-radius: 148.5px; background: var(--light); color: var(--on-light); font-weight: 700; }\nnav [data-view='search'] { display: grid; place-items: center; padding: 0 19.5px; }\nnav [data-view='search'] svg { width: 31.5px; height: 31.5px; }\n\n/* The song that plays, small in the corner of every other place. It is the real video, moved there. */\n#dock { position: absolute; z-index: 4; bottom: 33px; inset-inline-end: 36px; display: none; grid-template-columns: 1fr auto auto; align-items: center; gap: 3px 6px; width: var(--peek); padding-bottom: 12px; border-radius: 30px; animation: swap 0.4s; }\n.away.started:not(.undocked) #dock { display: grid; }\n#dock .peek { grid-column: 1 / -1; width: 100%; aspect-ratio: 16 / 9; border-radius: 30px 30px 0 0; }\n#dock .leave { position: absolute; top: 12px; inset-inline-end: 12px; display: grid; place-items: center; width: 48px; height: 48px; border-radius: 50%; background: rgb(0 0 0 / 0.66); color: #fff; transition: background 0.15s; }\n#dock .leave:hover { background: #d13438; }\n#dock .leave svg { width: 25.5px; height: 25.5px; fill: none; stroke: currentColor; stroke-width: 2.4; }\n#dock p { overflow: hidden; padding-inline-start: 21px; }\n#dock :is(b, small) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#dock b { font-size: 23.25px; line-height: 1.3; }\n#dock small { color: var(--soft); font-size: 19.5px; }\n#dock :is(.play, .next) { display: grid; place-items: center; width: 60px; height: 60px; border-radius: 50%; }\n#dock .next { margin-inline-end: 9px; }\n#dock :is(.play, .next):hover { background: rgb(255 255 255 / 0.16); }\n#dock svg { fill: currentColor; stroke: none; }\n.away.started:not(.undocked) #now[inert] { z-index: 3; inset: 0; visibility: visible; opacity: 1; transform: none; transition: none; pointer-events: none; }\n.away #now > :not(#wall), .away #wall > :not(#stage, .tv[data-pos='0']) { opacity: 0 !important; visibility: hidden !important; transition: none; }\n.away.started:not(.undocked) #wall { --screen: var(--peek); top: auto; bottom: 33px; left: auto; inset-inline-end: 36px; margin: 0; padding-bottom: 90px; box-sizing: content-box; border-radius: 30px; background: #17181c; box-shadow: 0 30px 90px rgb(0 0 0 / 0.6), 0 0 0 1.5px rgb(255 255 255 / 0.08); opacity: 1; perspective: none; transform: none; transition: none; }\n.away.started:not(.undocked) :is(#stage, .tv) { inset: 0 0 90px; border-radius: 30px 30px 0 0; clip-path: none !important; box-shadow: none; }\n/* Where the listener put it: --dock-x from left to right, --dock-y from the bottom up. Then it\n   floats over everything, and nothing makes room for it. */\n.moved.away.started:not(.undocked) :is(#dock, #wall) { right: auto; left: calc(36px + var(--dock-x) * (100vw - var(--peek) - 72px)); bottom: calc(33px + var(--dock-y) * (100vh - var(--peek) * 0.5625 - 90px - 90px - 42px)); }\n#dock .peek, #dock p { cursor: grab; touch-action: none; }\n.carrying #dock, .carrying #dock * { cursor: grabbing; }\n.carrying #wall { box-shadow: 0 51px 135px rgb(0 0 0 / 0.75), 0 0 0 3px var(--light) !important; }\n/* Beside the results and under the songs of a list, never over them */\n.away.started:not(.undocked, .moved) #search { padding-inline-end: calc(var(--peek) + 90px); }\n.away.started:not(.undocked, .moved) #songs { align-self: start; max-height: calc(100vh - 90px - 3vh - var(--peek) * 0.5625 - 90px - 60px); mask: linear-gradient(#000 calc(100% - 60px), transparent); }\n\n/* --- Search --- */\n#search { display: grid; grid-template-rows: auto 1fr; padding: 3vh max(7vw, 36px) 0; transform: none; }\n#search[inert] { transform: translateY(-24px); }\n#field { display: flex; align-items: center; gap: 21px; width: min(930px, 100%); height: 90px; margin-bottom: 21px; padding: 0 33px; border-radius: 30px; background: rgb(255 255 255 / 0.09); cursor: text; transition: background 0.2s; }\n#field:focus-within { background: rgb(255 255 255 / 0.14); }\n#field svg { flex: none; color: var(--soft); }\n#query { flex: 1; min-width: 0; padding: 0; border: 0; outline: 0; text-align: var(--text-side); background: none; font-size: 36px; font-weight: 700; line-height: 1.4; caret-color: var(--light); }\n/* An empty field has no language of its own, so it follows the page. */\n[dir='rtl'] :is(#query, #mine input):placeholder-shown { direction: rtl; }\n#query::selection { background: color-mix(in oklch, var(--light) 38%, transparent); }\n#query::placeholder { color: var(--soft); font-weight: 500; }\n#results { overflow-y: auto; scrollbar-width: none; margin: 0 -14px; padding-bottom: 45px; }\n#results li { display: grid; grid-template-columns: 186px 1fr auto auto; gap: 30px; align-items: center; padding: 13.5px 21px; border-radius: 30px; cursor: pointer; }\n#results img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 16.5px; }\n#results li > div, #songs li > div { overflow: hidden; text-align: start; }\n#small p { text-align: start; }\n:is(#results, #songs, #small, .device) b { text-align: var(--text-side); }\n#results b, #songs b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#results b { display: block; font-size: 33px; font-weight: 700; line-height: 1.2; }\n#results span { color: var(--soft); }\n#results li[aria-selected='true'] { grid-template-columns: 258px 1fr auto auto; background: rgb(255 255 255 / 0.11); }\n#results li[aria-selected='true'] b { font-size: 39px; font-weight: 800; }\n#results .sign { display: flex; align-items: center; justify-content: center; gap: 4.5px; width: 72px; height: 72px; border-radius: 50%; background: var(--light); color: var(--on-light); transition: transform 0.2s; }\n#results li:hover .sign { transform: scale(1.08); }\n#results .sign svg { width: 37.5px; height: 37.5px; fill: currentColor; }\n/* Three bars that move with nothing: only a sign that this song plays */\n#results .sounds { background: none; color: var(--light); }\n#results .sounds b { width: 7.5px; height: 33px; border-radius: 4.5px; background: currentColor; transform-origin: bottom; animation: sounds 0.9s infinite alternate ease-in-out; }\n#results .sounds b:nth-child(2) { animation-duration: 0.62s; }\n#results .sounds b:nth-child(3) { animation-duration: 0.78s; }\n#selah:not(.playing) .sounds b { animation-play-state: paused; }\n@keyframes sounds { from { transform: scaleY(0.25); } to { transform: none; } }\n#results #hint, #songs #hint { display: block; cursor: default; background: none; }\n/* What else can be done with a song: only on the one that is pointed at */\n.extras { display: flex; gap: 3px; opacity: 0; transition: opacity 0.15s; }\n:is(#results, #songs) li:is(:hover, :focus-within) .extras, #results:not(.ideas) li[aria-selected='true'] .extras { opacity: 1; }\n.extras button { display: grid; flex: none; place-items: center; width: 63px; height: 63px; border-radius: 50%; color: var(--soft); transition: background 0.15s, color 0.15s; }\n.extras button:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.extras svg { width: 34.5px; height: 34.5px; }\n.extras .solid { fill: currentColor; }\n.extras [data-kind='unlike'] { color: var(--light); }\n[dir='ltr'] .extras svg { transform: scaleX(-1); }\n/* Ideas before anything was typed */\n#results.ideas { display: grid; grid-template-columns: repeat(auto-fill, minmax(345px, 1fr)); gap: 12px; align-content: start; }\n#results.ideas .title { display: block; grid-column: 1 / -1; padding: 21px 21px 3px; color: var(--soft); font-size: 28.5px; cursor: default; }\n#results.ideas li:not(.title, #hint), #results.ideas li[aria-selected='true'] { display: grid; grid-template-columns: 1fr; gap: 13.5px; align-content: start; padding: 15px 15px 21px; animation: enter 0.5s backwards cubic-bezier(0.2, 0.9, 0.3, 1); }\n#results.ideas li:not(.title, #hint):hover { background: rgb(255 255 255 / 0.07); }\n#results.ideas img { border-radius: 21px; }\n#results.ideas li > div { padding: 0 6px; }\n#results.ideas li { position: relative; }\n#results.ideas li > .extras { position: absolute; top: 27px; inset-inline-end: 27px; gap: 9px; padding: 0; }\n#results.ideas .extras button { width: 57px; height: 57px; background: rgb(0 0 0 / 0.72); color: #fff; }\n#results.ideas .extras button:hover { background: var(--light); color: var(--on-light); }\n#results.ideas li span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#results.ideas li b, #results.ideas li[aria-selected='true'] b { font-size: 27px; font-weight: 700; font-stretch: 100%; }\n#hint { padding: 36px 21px; color: var(--soft); font-size: 30px; }\n\n/* What kind is looked for */\n#search { grid-template-rows: auto auto auto minmax(0, 1fr); isolation: isolate; }\n#results { grid-row: 4; }\n#kinds { grid-row: 2; display: flex; flex-wrap: wrap; gap: 9px; margin: -2px 0 18px; }\n#kinds button { min-height: 54px; padding: 0 22.5px; border-radius: 148.5px; background: rgb(255 255 255 / 0.08); color: var(--soft); font-size: 22.5px; font-weight: 600; transition: background 0.15s, color 0.15s; }\n#kinds button:hover { background: rgb(255 255 255 / 0.17); color: var(--text); }\n#kinds button[aria-pressed='true'] { background: var(--light); color: var(--on-light); }\n#search:has(> #results.ideas) #kinds { display: none; }\n#results { transition: opacity 0.2s; }\n#results.waiting { opacity: 0.45; }\n/* The artist whose name was typed */\n#who { grid-row: 3; display: grid; grid-template-columns: 102px minmax(0, 1fr) auto; align-items: center; gap: 27px; margin: 0 -14px 9px; padding: 13.5px 21px; border-radius: 30px; background: rgb(255 255 255 / 0.06); text-align: start; transition: background 0.15s; }\n#who[hidden] { display: none; }\n#who:is(:hover, .at) { background: rgb(255 255 255 / 0.14); }\n#who.at { box-shadow: inset 0 0 0 3.75px var(--light); }\n#who > div { overflow: hidden; }\n#who :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#who b { font-size: 36px; font-weight: 800; line-height: 1.2; }\n#who span { color: var(--soft); }\n.face { display: block; overflow: hidden; aspect-ratio: 1; border-radius: 18px; background: rgb(255 255 255 / 0.08); }\n.face.artist { border-radius: 50%; }\n.face img { display: block; width: 100%; height: 100%; object-fit: cover; }\n#results .face { width: 108px; justify-self: center; }\n#results li.to-page, #results li.to-page[aria-selected='true'] { grid-template-columns: 126px minmax(0, 1fr) auto; }\n#results li.to-page[aria-selected='true'] .face { width: 126px; }\n#results .to-page div > span { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.sign.go { display: grid; place-items: center; width: 66px; height: 66px; border-radius: 50%; color: var(--soft); }\n#results .sign.go { background: rgb(255 255 255 / 0.14); color: var(--text); }\n.sign.go svg { width: 33px; height: 33px; fill: none !important; }\n[dir='ltr'] .sign.go svg { transform: scaleX(-1); }\n\n/* The page of an artist or an album */\n.paging > :is(#kinds, #who, #results) { display: none !important; }\n#page { grid-row: 2 / 5; overflow: hidden auto; scrollbar-width: none; margin: 0 calc(-1 * max(7vw, 36px)); padding: 0 max(7vw, 36px) 60px; }\n.away.started:not(.undocked, .moved) #page { margin-inline-end: calc(-1 * (var(--peek) + 90px)); padding: 0 max(7vw, 36px) 390px; }\n/* The time of a song is not under the small window. */\n.away.started:not(.undocked, .moved) .tracks { margin-inline-end: calc(var(--peek) - 30px); }\n.paging #field { position: relative; z-index: 2; }\n#page .wide { position: absolute; z-index: -1; top: calc(-1 * 90px); left: 0; width: 100%; height: min(62vh, 960px); object-fit: cover; object-position: 50% 25%; opacity: calc(0.86 * (1 - var(--gone, 0))); mask: linear-gradient(rgb(0 0 0 / 0.32) 75px, #000 255px 34%, transparent), linear-gradient(to left, rgb(0 0 0 / 0.3), #000 58%); mask-composite: intersect; animation: appear 0.6s; }\n[dir='ltr'] #page .wide { mask-image: linear-gradient(rgb(0 0 0 / 0.32) 75px, #000 255px 34%, transparent), linear-gradient(to right, rgb(0 0 0 / 0.3), #000 58%); }\n@keyframes appear { from { opacity: 0; } }\n#page .head { display: flex; align-items: end; gap: 33px; padding: 15px 0 27px; }\n#page.artist .head { min-height: min(34vh, 495px); }\n#page .head > div { flex: 1; min-width: 0; }\n#page .head > .face { flex: none; width: clamp(195px, 24vh, 330px); border-radius: 27px; box-shadow: 0 30px 75px rgb(0 0 0 / 0.45); }\n#page h1 { overflow: hidden; padding-bottom: 0.12em; font-size: clamp(60px, 6.2vw, 138px); font-weight: 900; font-stretch: 62.5%; line-height: 1; text-align: var(--text-side); text-overflow: ellipsis; text-shadow: 0 3px 45px rgb(0 0 0 / 0.5); white-space: nowrap; }\n#page:not(.artist) h1 { display: -webkit-box; font-size: clamp(48px, 3.8vw, 84px); line-height: 1.04; white-space: normal; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#page .head p { font-size: 25.5px; text-shadow: 0 1.5px 18px rgb(0 0 0 / 0.6); }\n#page .head .do { display: flex; gap: 12px; margin-top: 18px; }\n#page .do button, #page .leave { display: grid; flex: none; place-items: center; width: 78px; height: 78px; border-radius: 50%; background: rgb(255 255 255 / 0.12); transition: background 0.15s, transform 0.15s; }\n#page .do button:hover, #page .leave:hover { background: rgb(255 255 255 / 0.24); }\n#page .do .main { background: var(--light); color: var(--on-light); }\n#page .do .main:hover { transform: scale(1.06); }\n#page .do .solid { fill: currentColor; stroke: none; }\n#page .leave { align-self: start; width: 66px; height: 66px; }\n[dir='ltr'] #page .leave svg { transform: scaleX(-1); }\n#page section { position: relative; margin-bottom: 30px; }\n#page h2 { display: flex; align-items: center; gap: 18px; min-height: 60px; font-size: 31.5px; font-weight: 700; }\n#page .more { min-height: 45px; padding: 0 18px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); color: var(--soft); font-size: 21px; font-weight: 600; }\n#page .more:hover { background: rgb(255 255 255 / 0.2); color: var(--text); }\n.tracks { margin: 0 -10px; }\n.tracks li { display: grid; grid-template-columns: 144px minmax(0, 1fr) auto 84px; align-items: center; gap: 27px; padding: 10.5px 15px; border-radius: 24px; cursor: pointer; }\n.tracks.numbered li { grid-template-columns: 51px minmax(0, 1fr) auto 84px; min-height: 87px; }\n.tracks li:hover { background: rgb(255 255 255 / 0.09); }\n.tracks li:is(:hover, :focus-within) .extras { opacity: 1; }\n.tracks img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 15px; }\n.tracks em { color: var(--soft); font-style: normal; font-variant-numeric: tabular-nums; text-align: center; }\n.tracks div:not(.extras) { overflow: hidden; }\n.tracks div:not(.extras) > * { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.tracks b { font-size: 27px; line-height: 1.3; }\n.tracks span { color: var(--soft); font-variant-numeric: tabular-nums; }\n.tracks li > span { text-align: end; }\n.tracks .playing-now :is(b, em) { color: var(--light); }\n.tracks .ghost { height: 102px; padding: 10.5px 15px; }\n.tracks .ghost i { grid-column: 1 / -1; height: 100%; border-radius: 18px; background: rgb(255 255 255 / 0.07); }\n.strip { display: flex; gap: 9px; overflow: auto hidden; scrollbar-width: none; margin: 0 -10px; padding: 3px 0; }\n.tile { position: relative; flex: none; width: 258px; padding: 15px; border-radius: 27px; cursor: pointer; transition: background 0.15s; }\n.tile.clip { width: 354px; }\n.tile:hover { background: rgb(255 255 255 / 0.1); }\n.tile.clip .face { aspect-ratio: 16 / 9; }\n.tile > div:not(.extras) { overflow: hidden; padding: 12px 3px 0; }\n.tile :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.tile.artist :is(b, span) { text-align: center; }\n.tile b { font-size: 24px; line-height: 1.3; }\n.tile span { color: var(--soft); font-size: 20.25px; }\n.tile .extras { position: absolute; top: 24px; inset-inline-end: 24px; gap: 9px; }\n.tile:is(:hover, :focus-within) .extras { opacity: 1; }\n.tile .extras button { width: 54px; height: 54px; background: rgb(0 0 0 / 0.74); color: #fff; }\n.tile .extras button:hover { background: var(--light); color: var(--on-light); }\n.wall { display: grid; grid-template-columns: repeat(auto-fill, minmax(252px, 1fr)); gap: 12px; margin: 0 -10px; }\n.wall .tile { width: auto; }\n#page .turn { top: 144px; }\n\n/* --- Library: names as large as the walls allow; pointing at one lights the room --- */\n#library { display: grid; grid-template-columns: 1.15fr 1fr; gap: 5vw; padding: 3vh max(7vw, 36px) 0; }\n#library[inert] { transform: translateY(36px); }\n#lists { display: grid; grid-template-rows: repeat(3, auto) minmax(0, 1fr); align-content: center; align-self: stretch; max-height: calc(100vh - 90px - 3vh); }\n#lists > button { display: flex; align-items: baseline; gap: 24px; width: 100%; padding: 4.5px 0; color: rgb(255 255 255 / 0.36); font-size: clamp(51px, min(5.6vw, 9.4vh), 126px); font-weight: 900; font-stretch: 62.5%; line-height: 1.02; text-align: start; white-space: nowrap; transition: color 0.3s; }\n#lists > button small { font-size: 24px; font-weight: 400; font-stretch: 100%; }\n#lists > button:hover { color: rgb(255 255 255 / 0.7); }\n#lists > button[aria-pressed='true'] { color: var(--text); }\n#lists > button:not([aria-pressed='true']) small { opacity: 0; }\n#mine { display: grid; grid-template-rows: auto minmax(0, 1fr); margin-top: 3.4vh; }\n#mine > header { all: unset; display: flex; align-items: center; justify-content: space-between; gap: 21px; min-height: 72px; padding-bottom: 12px; }\n#mine h2 { color: var(--soft); font-size: 25.5px; font-weight: 500; white-space: nowrap; }\n.import { display: flex; align-items: center; gap: 12px; min-height: 60px; padding-inline: 18px 25.5px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 22.5px; font-weight: 600; white-space: nowrap; transition: background 0.15s, color 0.15s; }\n.import:hover { background: var(--light); color: var(--on-light); }\n.import svg { width: 27px; height: 27px; stroke-width: 2.4; }\n#mine input { flex: 1; max-width: 540px; height: 60px; padding: 0 25.5px; border: 0; border-radius: 148.5px; outline: 3px solid var(--light); background: rgb(255 255 255 / 0.12); font-size: 22.5px; }\n#mine input::placeholder { color: var(--soft); }\n#mine ul { overflow-y: auto; scrollbar-width: none; padding-bottom: 45px; mask: linear-gradient(#000 calc(100% - 51px), transparent); }\n#mine li button { display: grid; grid-template-columns: 81px 1fr auto; gap: 21px; align-items: center; width: 100%; padding: 9px 18px 9px 9px; border-radius: 21px; text-align: start; transition: background 0.15s; }\n[dir='rtl'] #mine li button { padding: 9px 9px 9px 18px; }\n#mine li button:hover { background: rgb(255 255 255 / 0.08); }\n#mine li button[aria-pressed='true'] { background: rgb(255 255 255 / 0.15); }\n#mine i { display: grid; place-items: center; overflow: hidden; color: var(--soft); aspect-ratio: 1; border-radius: 15px; background: var(--raised); }\n#mine img { display: block; width: 100%; height: 100%; object-fit: cover; scale: 1.02; }\n#mine b { overflow: hidden; font-size: 25.5px; font-weight: 600; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#mine small { color: var(--soft); font-size: 21px; font-variant-numeric: tabular-nums; }\n#songs { position: relative; align-self: center; max-height: calc(100vh - 90px - 3vh); overflow-y: auto; scrollbar-width: none; padding-bottom: 6vh; }\n#songs li { display: grid; grid-template-columns: 168px 1fr auto; gap: 24px; align-items: center; padding: 12px; border-radius: 25.5px; cursor: pointer; }\n/* The buttons take the place of the length. */\n#songs li > :is(.extras, span) { grid-area: 1 / 3; justify-self: end; }\n#songs li > span { pointer-events: none; }\n#songs li:is(:hover, :focus-within) > span { opacity: 0; }\n#songs:not(.queue) li { content-visibility: auto; contain-intrinsic-size: auto 118.5px; } /* thousands of songs, and only those that are seen cost something */\n#songs li.bar { display: flex; justify-content: space-between; content-visibility: visible; padding: 6px 12px 21px; cursor: default; }\n#songs li.bar:hover { background: none; }\n#songs .bar b { display: -webkit-box; overflow: hidden; font-size: 36px; font-weight: 800; font-stretch: 75%; line-height: 1.15; white-space: normal; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#songs li.bar > div { overflow: visible; }\n.bar .do { display: flex; flex: none; gap: 6px; }\n.bar .do button { display: grid; place-items: center; width: 66px; height: 66px; border-radius: 50%; color: var(--soft); transition: background 0.15s, color 0.15s; }\n.bar .do button:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.bar .do .main { background: var(--light); color: var(--on-light); }\n.bar .do .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); color: var(--on-light); }\n.bar .solid { fill: currentColor; }\n#songs .title { display: block; padding: 21px 12px 6px; color: var(--soft); font-size: 24px; cursor: default; }\n#songs li.title:hover { background: none; }\n#songs li.dragged { position: relative; z-index: 2; background: var(--lifted); box-shadow: 0 24px 66px rgb(0 0 0 / 0.5); cursor: grabbing; }\n.dragged .extras { visibility: hidden; }\n#songs li:hover { background: rgb(255 255 255 / 0.11); }\n#songs img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 15px; }\n#songs b { display: block; font-size: 27px; line-height: 1.25; }\n#songs span { color: var(--soft); font-size: 22.5px; font-variant-numeric: tabular-nums; }\n\n/* --- When there is nothing to play yet --- */\n#empty { position: absolute; inset: 0; display: grid; align-content: center; justify-items: center; gap: 15px; padding-bottom: 90px; text-align: center; }\n#empty h1 { font-size: clamp(84px, 10vw, 210px); font-weight: 900; font-stretch: 62.5%; line-height: 1; }\n#empty p { color: var(--soft); font-size: 30px; }\n#selah:not(.empty) #empty { display: none; }\n.empty :is(#wall, #offers, #deck, #lyrics, #about, #upnext) { visibility: hidden; }\n\n#toast { position: absolute; z-index: 8; top: 117px; left: 50%; display: flex; gap: 24px; align-items: center; min-height: 72px; padding: 0 33px; border-radius: 148.5px; background: var(--text); color: var(--on-light); font-weight: 600; box-shadow: 0 18px 60px rgb(0 0 0 / 0.4); transform: translateX(-50%); animation: swap 0.35s; translate: 0 0; }\n#lost { position: absolute; z-index: 8; top: 111px; left: 50%; display: flex; align-items: center; gap: 27px; min-height: 78px; padding: 0 36px; border-radius: 148.5px; background: #ffb224; color: #2b1a00; font-weight: 700; box-shadow: 0 18px 60px rgb(0 0 0 / 0.4); transform: translateX(-50%); white-space: nowrap; }\n#lost button { min-height: 66px; text-decoration: underline; text-underline-offset: 6px; }\n#toast { max-width: calc(100vw - 72px); white-space: nowrap; }\n#toast span { overflow: hidden; text-overflow: ellipsis; }\n#toast button { flex: none; }\n/* In the other places the top belongs to the search field. */\n.away #toast { top: auto; bottom: 39px; }\n#toast button { min-height: 66px; text-decoration: underline; text-underline-offset: 6px; }\n\n/* --- The small player: the same window, shrunk --- */\n#small { position: absolute; z-index: 9; inset: 0; display: none; align-content: space-between; padding: 18px 21px; background: linear-gradient(rgb(0 0 0 / 0.5), transparent 40%, rgb(0 0 0 / 0.8)); opacity: 0; transition: opacity 0.25s; -webkit-app-region: drag; }\n.mini:hover #small, .mini:not(.playing) #small { opacity: 1; }\n#small .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }\n#small .row > p { overflow: hidden; }\n#small b, #small small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#small b { font-size: 31.5px; font-weight: 900; font-stretch: 75%; line-height: 1.15; }\n#small small { color: var(--soft); font-size: 21px; }\n#small button { -webkit-app-region: no-drag; display: grid; flex: none; place-items: center; width: 66px; height: 66px; border-radius: 50%; }\n#small button:hover { background: rgb(255 255 255 / 0.2); }\n#small .play { background: var(--light); color: var(--on-light); }\n#small :is(.play, .next) svg { fill: currentColor; stroke: none; }\n.mini { --screen: 100vw; }\n.mini #small { display: grid; }\n.mini :is(#home, #dock, header, #deck, #lyrics, #about, #floor, #halo, #toast, #tip, #tour, #lost, #panel, #upnext, #offers, #search, #library, .tv:not([data-pos='0'])) { display: none; }\n.mini #now { inset: 0; visibility: visible; opacity: 1; transform: none; transition: none; }\n.mini #wall { top: 0; transform: none; transition: none; }\n.mini :is(.tv, #stage) { border-radius: 0; }\n\n/* --- Tips at the right moment, and the tour --- */\n#tip { position: absolute; z-index: 7; top: 117px; left: 50%; display: flex; align-items: center; gap: 21px; max-width: calc(100vw - 72px); min-height: 93px; padding: 12px 15px 12px 33px; border: 1.5px solid rgb(255 255 255 / 0.14); border-radius: 33px; background: color-mix(in oklch, var(--room) 86%, transparent); backdrop-filter: blur(27px); box-shadow: 0 27px 90px rgb(0 0 0 / 0.5); font-size: 25.5px; font-weight: 600; transform: translateX(-50%); animation: tip 0.6s cubic-bezier(0.2, 0.9, 0.3, 1.2); }\n[dir='rtl'] #tip { padding: 12px 15px; }\n.away #tip { top: auto; bottom: 39px; }\n#tip > i { display: grid; flex: none; place-items: center; width: 69px; height: 69px; border-radius: 21px; background: var(--light); color: var(--on-light); }\n#tip svg { width: 54px; height: 54px; stroke-width: 2.6; }\n#tip button { flex: none; min-height: 63px; padding: 0 24px; border-radius: 148.5px; background: rgb(255 255 255 / 0.12); font-size: 22.5px; }\n#tip button:hover { background: rgb(255 255 255 / 0.22); }\n#tip button:not(.got) { background: var(--light); color: var(--on-light); font-weight: 700; }\n@keyframes tip { from { opacity: 0; transform: translate(-50%, -16px) scale(0.94); } }\n#tip :is(.roll, .tap, .caret, .grow, .sweep, .slide, .pop) { animation: 1.5s infinite ease-in-out; transform-box: fill-box; transform-origin: center; }\n#tip .roll { animation-name: roll; }\n@keyframes roll { from { transform: translateY(-3px); opacity: 0.2; } 40% { opacity: 1; } to { transform: translateY(7.5px); opacity: 0; } }\n#tip .tap { animation-name: tap; }\n#tip .tap.b { animation-delay: 0.75s; }\n@keyframes tap { 0%, 30%, to { fill: transparent; } 12% { fill: rgb(0 0 0 / 0.28); } }\n#tip .caret { animation: caret 1s infinite steps(2, jump-none); }\n@keyframes caret { from { opacity: 1; } to { opacity: 0; } }\n#tip .grow { animation-name: grow; }\n@keyframes grow { from { transform: scale(0.7); } 60%, to { transform: scale(1.25); } }\n#tip .sweep { stroke-dasharray: 20; animation-name: sweep; }\n@keyframes sweep { from { stroke-dashoffset: 20; } 70%, to { stroke-dashoffset: 0; } }\n#tip .slide { animation-name: slide; animation-direction: alternate; }\n@keyframes slide { to { transform: translateY(-11px); } }\n#tip .pop { animation-name: pop; }\n@keyframes pop { 0%, to { transform: scale(0.75); opacity: 0.6; } 45% { transform: scale(1.1); opacity: 1; } }\n\n#tour { position: absolute; z-index: 9; inset: 0; display: grid; place-items: center; background: color-mix(in oklch, var(--room) 70%, transparent); backdrop-filter: blur(39px); animation: swap 0.5s; }\n#tour .tour-card { display: grid; gap: 15px; width: min(840px, calc(100vw - 72px)); text-align: center; animation: tour 0.6s cubic-bezier(0.2, 0.9, 0.3, 1); }\n@keyframes tour { from { opacity: 0; transform: translateY(30px); } }\n#tour h1 { margin-top: 39px; font-size: 66px; font-weight: 900; font-stretch: 75%; line-height: 1.05; }\n#tour .tour-card > p { color: var(--soft); font-size: 27px; text-wrap: balance; }\n#tour .t-steps { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; margin-top: 33px; }\n#tour .t-steps > :first-child { justify-self: start; }\n#tour .t-steps > :last-child { justify-self: end; }\n#tour .t-steps button { min-height: 75px; padding: 0 36px; border-radius: 148.5px; color: var(--soft); font-size: 25.5px; font-weight: 600; }\n#tour .t-steps button:hover { color: var(--text); }\n#tour .t-steps .main { background: var(--light); color: var(--on-light); font-weight: 800; }\n#tour .t-steps .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); color: var(--on-light); }\n.t-dots { display: flex; gap: 12px; }\n.t-dots i { width: 12px; height: 12px; border-radius: 148.5px; background: rgb(255 255 255 / 0.25); transition: width 0.3s; }\n.t-dots .on { width: 39px; background: var(--light); }\n/* The scenes: the thing itself happens in them, again and again */\n.scene { position: relative; height: 405px; overflow: hidden; border-radius: 45px; background: radial-gradient(ellipse at 50% 120%, color-mix(in oklch, var(--light) 42%, transparent), transparent 70%), rgb(255 255 255 / 0.06); }\n.typing { display: grid; align-content: center; justify-items: center; gap: 18px; }\n.typing .t-field { display: flex; align-items: center; justify-content: flex-start; gap: 7.5px; width: 450px; height: 81px; margin-bottom: 12px; padding: 0 30px; border-radius: 27px; background: rgb(255 255 255 / 0.16); }\n.typing .t-field b { height: 19.5px; border-radius: 13.5px; background: var(--text); animation: typed 4s infinite steps(7); }\n.typing .t-field u { width: 4.5px; height: 39px; border-radius: 3px; background: var(--light); animation: caret 0.9s infinite steps(2, jump-none); }\n@keyframes typed { from { width: 0; } 32%, 92% { width: 192px; } to { width: 0; } }\n.typing .t-line { width: 450px; height: 51px; border-radius: 18px; background: linear-gradient(to var(--from, left), rgb(255 255 255 / 0.3) 78px, rgb(255 255 255 / 0.1) 78px); opacity: 0; animation: lines 4s infinite; }\n.typing .t-line:nth-child(2) { background: linear-gradient(to left, var(--on-light) 78px, var(--light) 78px); }\n[dir='ltr'] .typing .t-line { transform: scaleX(-1); }\n.typing .t-line:nth-child(3) { animation-delay: 0.1s; }\n.typing .t-line:nth-child(4) { animation-delay: 0.2s; }\n@keyframes lines { 0%, 34% { opacity: 0; translate: 0 18px; } 44%, 90% { opacity: 1; translate: 0 0; } to { opacity: 0; } }\n.wheeling .t-screens { position: absolute; inset: 0; }\n.wheeling .t-screens i { position: absolute; top: 69px; left: calc(50% - 157.5px); width: 315px; height: 177px; border-radius: 24px; background: linear-gradient(135deg, oklch(0.8 0.15 calc(var(--hue) + var(--turn))), oklch(0.45 0.13 calc(var(--hue) + var(--turn) + 40))); animation: screens 6s infinite cubic-bezier(0.6, 0, 0.2, 1); }\n.wheeling i:nth-child(1) { --turn: 0; }\n.wheeling i:nth-child(2) { --turn: 110; animation-delay: -4.5s !important; }\n.wheeling i:nth-child(3) { --turn: 200; animation-delay: -3s !important; }\n.wheeling i:nth-child(4) { --turn: 290; animation-delay: -1.5s !important; }\n@keyframes screens { 0%, 18% { transform: none; opacity: 1; z-index: 2; } 25%, 43% { transform: translateX(calc(285px * var(--side))) scale(0.62); opacity: 0.45; z-index: 1; } 50%, 68% { transform: translateX(calc(480px * var(--side))) scale(0.4); opacity: 0; } 69% { transform: translateX(calc(-320px * var(--side))) scale(0.4); opacity: 0; } 75%, 93% { transform: translateX(calc(-190px * var(--side))) scale(0.62); opacity: 0.45; z-index: 1; } to { transform: none; opacity: 1; z-index: 2; } }\n.t-mouse { position: absolute; bottom: 33px; left: calc(50% - 28.5px); width: 57px; height: 87px; border: 4.5px solid var(--text); border-radius: 30px; }\n.t-mouse b { position: absolute; top: 13.5px; left: calc(50% - 3.75px); width: 7.5px; height: 18px; border-radius: 4.5px; background: var(--light); animation: turned 1.5s infinite; }\n@keyframes turned { 0%, 55% { transform: none; opacity: 1; } 80% { transform: translateY(19.5px); opacity: 0; } 81% { transform: translateY(-5px); opacity: 0; } to { transform: none; opacity: 1; } }\n.seeking { display: grid; align-content: center; justify-items: center; gap: 60px; }\n.t-track { position: relative; width: 570px; height: 12px; border-radius: 13.5px; background: rgb(255 255 255 / 0.2); }\n.t-track b { position: absolute; inset-block: 0; inset-inline-start: 0; border-radius: 13.5px; background: var(--light); animation: moves 4s infinite cubic-bezier(0.3, 0, 0.2, 1); }\n.t-track b::after { content: ''; position: absolute; inset-inline-end: -11px; top: -7px; width: 33px; height: 33px; border-radius: 50%; background: var(--text); }\n@keyframes moves { 0%, 8% { width: 30%; } 16%, 24% { width: 44%; } 32%, 40% { width: 58%; } 48%, 60% { width: 72%; } 70%, 80% { width: 58%; } 90%, to { width: 30%; } }\n.t-caps { display: flex; gap: 21px; }\n.t-caps kbd { display: grid; place-items: center; width: 105px; height: 93px; border-radius: 24px; background: var(--raised); box-shadow: inset 0 -5px 0 rgb(0 0 0 / 0.3); font-size: 40.5px; font-weight: 800; animation: pressed 4s infinite; }\n.t-caps kbd:nth-child(2) { animation-name: pressedNext; }\n@keyframes pressedNext { 0%, 7%, 15%, 23%, 31%, 39%, 47%, to { background: var(--raised); color: var(--text); translate: 0 0; } 10%, 26%, 42% { background: var(--light); color: var(--on-light); translate: 0 4.5px; } }\n@keyframes pressed { 0%, 60%, 70%, 80%, 90%, to { background: var(--raised); color: var(--text); translate: 0 0; } 65%, 85% { background: var(--light); color: var(--on-light); translate: 0 4.5px; } }\n.t-room { position: absolute; inset: 51px 135px; border-radius: 27px; background: rgb(0 0 0 / 0.35); overflow: hidden; }\n.t-room b { position: absolute; z-index: 2; inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; border-radius: 18px; background: linear-gradient(135deg, var(--light), oklch(0.5 0.15 calc(var(--hue) + 40))); animation: shrink 4.5s infinite cubic-bezier(0.6, 0, 0.2, 1); }\n@keyframes shrink { 0%, 25% { inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; } 40%, 85% { inset-block-start: 201px; inset-inline-start: 411px; width: 138px; height: 81px; } to { inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; } }\n.t-room i { position: absolute; inset-inline-start: 33px; width: 330px; height: 57px; border-radius: 16.5px; background: rgb(255 255 255 / 0.17); opacity: 0; animation: lines 4.5s infinite; }\n.t-room i:nth-child(2) { top: 39px; }\n.t-room i:nth-child(3) { top: 117px; animation-delay: 0.08s; }\n.t-room i:nth-child(4) { top: 195px; animation-delay: 0.16s; }\n.keys .again { width: 100%; justify-content: center; }\n.keys .again button { min-height: 57px; padding: 0 27px; border-radius: 148.5px; background: var(--raised); color: var(--text); font-weight: 600; }\n.keys .again button:hover { background: var(--lifted); }\n\n@media (max-width: 1290px) {\n  header { grid-template-columns: auto 1fr auto; }\n  nav { justify-content: center; gap: 0; }\n  nav button { padding: 0 18px; }\n  #return { max-width: none; padding: 9px; }\n  #return span { display: none; }\n  :root { --screen: min(calc(100vw - 60px), calc((100vh - 495px) * 16 / 9)); }\n  .tv:not([data-pos='0']) { opacity: 0; pointer-events: none; }\n  .aside #wall { transform: none; opacity: 0.18; }\n  :root { --panel: min(660px, calc(100vw - 60px)); }\n  #panel { inset-inline-start: 30px; }\n  .open:not(.big) #names { padding: 0; }\n  #lyrics { inset-inline-start: 36px; width: calc(100vw - 72px); }\n  #library { grid-template: auto minmax(0, 1fr) / 1fr; gap: 21px; }\n  #lists { grid-template: auto minmax(0, 1fr) / repeat(3, auto); justify-content: start; gap: 0 42px; max-height: 44vh; }\n  #lists > button { font-size: 51px; }\n  #lists > button small { display: none; }\n  #mine { grid-column: 1 / -1; width: calc(100vw - 2 * max(7vw, 36px)); margin-top: 9px; }\n  #songs { align-self: stretch; max-height: none; }\n  .away.started:not(.undocked, .moved) #songs { align-self: stretch; max-height: none; padding-inline-end: calc(var(--peek) + 36px); mask: none; }\n  #results li, #results li[aria-selected='true'] { grid-template-columns: 165px 1fr auto; }\n  #results:not(.ideas) li > :last-child { display: none; }\n  #results.ideas { grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); }\n}\n/* The row under the song always has air in it: it looks at its own width, and not at that of the window. */\n#deck { container: deck / inline-size; }\n@container deck (max-width: 1140px) {\n  #names { column-gap: 24px; }\n  .feel { gap: 12px; }\n  .feel button { width: 72px; height: 72px; }\n  .feel svg { width: 37.5px; height: 37.5px; }\n  .tools { gap: 0; }\n  .transport { gap: 12px; }\n  .volume { gap: 6px; }\n  .volume button { width: 60px; height: 60px; }\n  .volume output { font-size: 22.5px; }\n}\n\n/* --- The listener's own playlists --- */\n.ways { display: flex; gap: 12px; }\n#mine .make { background: var(--light); color: var(--on-light); }\n#mine .make:hover { background: color-mix(in oklch, var(--light) 80%, #fff); }\n#mine li.part { padding: 18px 9px 6px; color: var(--soft); font-size: 21px; font-weight: 600; }\n#mine li.part:first-child { padding-top: 3px; }\ni.four { grid-template-columns: 1fr 1fr; }\ni.four img { height: 100%; aspect-ratio: 1; }\n#songs .title:has(.again) { display: flex; align-items: center; gap: 9px; min-height: 78px; margin-top: 15px; }\n.again { display: grid; place-items: center; width: 54px; height: 54px; border-radius: 50%; color: var(--soft); }\n.again:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.again svg { width: 28.5px; height: 28.5px; }\n#songs .fitting:not(:hover, :focus-within) { opacity: 0.72; }\n#songs .fitting .extras { opacity: 1; }\n#songs .fitting > span { opacity: 0; }\n#songs .fitting .extras button { background: rgb(255 255 255 / 0.12); color: var(--text); }\n#songs .fitting .extras button:hover { background: var(--light); color: var(--on-light); }\n#sheet { position: absolute; z-index: 8; inset: 0; display: grid; place-items: center; background: rgb(0 0 0 / 0.5); animation: appear 0.2s; }\n#sheet[hidden] { display: none; }\n.paper { display: grid; gap: 21px; box-sizing: border-box; width: min(750px, calc(100vw - 60px)); max-height: calc(100vh - 90px); padding: 36px; border-radius: 39px; background: var(--raised); box-shadow: 0 60px 180px rgb(0 0 0 / 0.6), 0 0 0 1.5px rgb(255 255 255 / 0.07); animation: tour 0.35s cubic-bezier(0.2, 0.9, 0.3, 1); }\n.paper h2 { font-size: 40.5px; font-weight: 900; font-stretch: 75%; line-height: 1.1; }\n.paper h3 { margin: 3px 0 -6px; color: var(--soft); font-size: 22.5px; font-weight: 500; }\n.paper input { box-sizing: border-box; width: 100%; min-width: 0; height: 81px; padding: 0 27px; border: 0; border-radius: 24px; outline: 0; background: rgb(255 255 255 / 0.09); color: var(--text); font: inherit; font-size: 30px; font-weight: 600; text-align: var(--text-side); }\n.paper input:focus { background: rgb(255 255 255 / 0.13); box-shadow: inset 0 0 0 3px var(--light); }\n.paper input::placeholder { color: var(--soft); font-weight: 500; }\n[dir='rtl'] .paper input:placeholder-shown { direction: rtl; }\n.chips { display: flex; flex-wrap: wrap; gap: 10.5px; }\n.chips button { min-height: 60px; padding: 0 24px; border-radius: 148.5px; background: rgb(255 255 255 / 0.09); font-size: 23.25px; font-weight: 600; transition: background 0.15s, color 0.15s; }\n.chips button:hover { background: rgb(255 255 255 / 0.18); }\n.chips button[aria-pressed='true'] { background: var(--light); color: var(--on-light); }\n.paper .other { width: 264px; height: 60px; padding: 0 24px; border-radius: 148.5px; font-size: 23.25px; }\n.paper .ends { display: flex; justify-content: end; gap: 12px; margin-top: 9px; }\n.paper .ends button { display: flex; align-items: center; gap: 10.5px; min-height: 72px; padding: 0 33px; border-radius: 148.5px; font-size: 24.75px; font-weight: 600; transition: background 0.15s; }\n.paper .ends button:hover { background: rgb(255 255 255 / 0.12); }\n.paper .ends .main { background: var(--light); color: var(--on-light); font-weight: 800; }\n.paper .ends .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); }\n.paper .ends .new { margin-inline-end: auto; padding-inline: 21px 30px; background: rgb(255 255 255 / 0.09); }\n.paper .ends svg { width: 28.5px; height: 28.5px; stroke-width: 2.3; }\n.paper .song { display: grid; grid-template-columns: 138px minmax(0, 1fr); gap: 21px; align-items: center; }\n.paper .song img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 15px; }\n.paper .song div > * { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.paper .song b { font-size: 27px; line-height: 1.25; }\n.paper .song span, .paper small { color: var(--soft); }\n.paper ul { overflow-y: auto; scrollbar-width: none; max-height: 44vh; margin: 0 -8px; }\n.paper li button { display: grid; grid-template-columns: 75px minmax(0, 1fr) auto 45px; gap: 21px; align-items: center; width: 100%; padding: 9px 12px; border-radius: 22.5px; text-align: start; transition: background 0.15s; }\n.paper li button:hover { background: rgb(255 255 255 / 0.09); }\n.paper li b { overflow: hidden; font-size: 25.5px; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.paper li i { display: grid; place-items: center; overflow: hidden; aspect-ratio: 1; border-radius: 15px; background: rgb(255 255 255 / 0.09); color: var(--soft); }\n.paper li i img { display: block; width: 100%; height: 100%; object-fit: cover; }\n.paper li .check { width: 42px; border-radius: 50%; color: transparent; }\n.paper li [aria-pressed='true'] .check { background: var(--light); color: var(--on-light); }\n.paper .check svg { width: 27px; height: 27px; stroke-width: 2.8; }\n.mini #sheet { display: none; }\n@media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition: none !important; animation: none !important; } }\n\n/* Only what a TV has not, or has in another way. The rest is ui/style.css as it is. */\n#container, #app-background, body > div:not(#selah) { visibility: hidden !important; }\n#selah { position: fixed; z-index: 2147483000; inset: 0; color: var(--text); font: 400 24px/1.45 'Noto Sans Hebrew', sans-serif; text-align: start; user-select: none; } /* YouTube writes on the whole page */\n.win:first-child, [data-do='mini'] { display: none !important; }\n[dir='rtl'] #return { inset-inline-start: 33px; }\n#tv-player { position: absolute; inset: 0; }\n#tv-player video { position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important; margin: 0 !important; object-fit: contain !important; transform: none !important; }\nheader > nav { grid-column: 2; }\nheader > .win:last-of-type { grid-column: 3; }\n[dir='ltr'] header > .win:last-of-type { grid-column: 1; }\n/* Where the remote is, seen from the sofa */\n#app :focus-visible { outline: 4.5px solid var(--text); outline-offset: 6px; }\n#app #query:focus-visible { outline: none; }\n#field:focus-within { outline: 4.5px solid var(--text); outline-offset: 6px; }\n:is(#songs, .tracks, .strip, .wall) li:focus-visible { outline-offset: -3px; background: rgb(255 255 255 / 0.13); }\n#songs li:focus > span { opacity: 1; }\n#lists > button { border-radius: 21px; }\n.paper li button:focus-visible, .chips button:focus-visible { outline-offset: -3px; }\n/* The TV has an older engine, which knows only this way to hide a scroll bar. */\n#selah ::-webkit-scrollbar { display: none; }\n/* A place that is not seen costs nothing, also while the light of the room changes. */\n:is(#home, #search, #library)[inert] { content-visibility: hidden; transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s, content-visibility 0.4s allow-discrete; }\n.row:has(#closing) { display: none; } /* there is no clock to go to */\n" }));
document.body.insertAdjacentHTML('beforeend', trust("<div id=\"selah\" class=\"empty\"><div id=\"veil\" aria-hidden=\"true\"></div>\n<div id=\"splash\" aria-hidden=\"true\"></div>\n<div id=\"splash-light\" aria-hidden=\"true\"></div>\n\n<div id=\"app\">\n  <canvas id=\"light\" width=\"32\" height=\"18\" aria-hidden=\"true\"></canvas>\n  <div id=\"shade\"></div>\n\n  <header>\n    <div class=\"win\">\n      <button type=\"button\" class=\"close\" data-do=\"close\" aria-label=\"סגירה\" title=\"סגירה\"><svg viewBox=\"0 0 24 24\"><path d=\"M5 5l14 14M19 5L5 19\" /></svg></button>\n      <button type=\"button\" data-do=\"maximize\" aria-label=\"הגדלת החלון\" title=\"הגדלת החלון\"><svg viewBox=\"0 0 24 24\"><rect x=\"5\" y=\"5\" width=\"14\" height=\"14\" rx=\"2\" /></svg></button>\n      <button type=\"button\" data-do=\"minimize\" aria-label=\"מזעור\" title=\"מזעור\"><svg viewBox=\"0 0 24 24\"><path d=\"M5 12h14\" /></svg></button>\n    </div>\n    <button type=\"button\" id=\"return\" data-do=\"return\" aria-label=\"חזרה למקום שממנו באת\" title=\"חזרה למקום שממנו באת\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 12h13.500M12.500 5.500 19 12l-6.500 6.500\" /></svg><span dir=\"auto\"></span></button>\n    <nav aria-label=\"מקומות\">\n      <button type=\"button\" data-view=\"home\" aria-current=\"page\">בית</button>\n      <button type=\"button\" data-view=\"now\">מתנגן</button>\n      <button type=\"button\" data-view=\"library\">הספרייה</button>\n      <button type=\"button\" data-view=\"search\" aria-label=\"חיפוש\" title=\"חיפוש\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"11\" cy=\"11\" r=\"6.5\" /><path d=\"M16 16l4.500 4.500\" /></svg></button>\n    </nav>\n    <div class=\"win\">\n      <button type=\"button\" data-do=\"settings\" aria-expanded=\"false\" aria-label=\"הגדרות\" title=\"הגדרות\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 7h9M19 7h1M4 17h1M11 17h9\" /><circle cx=\"16\" cy=\"7\" r=\"2.600\" /><circle cx=\"8\" cy=\"17\" r=\"2.600\" /></svg></button>\n      <button type=\"button\" data-do=\"mini\" aria-label=\"נגן קטן\" title=\"נגן קטן\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"14\" rx=\"2\" /><path d=\"M7 12h5v4H7z\" /></svg></button>\n    </div>\n  </header>\n\n  <section id=\"home\" class=\"view\">\n    <div id=\"hero\">\n      <div id=\"hero-picture\" aria-hidden=\"true\"></div>\n      <div id=\"hero-text\">\n        <small id=\"hero-label\"></small>\n        <h1 id=\"hero-title\" dir=\"auto\"></h1>\n        <p id=\"hero-artist\"></p>\n        <div class=\"row\">\n          <button type=\"button\" id=\"hero-play\" data-do=\"playHero\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M8 5v14l11-7z\" /></svg><span>נגן</span></button>\n          <div id=\"hero-extras\"></div>\n        </div>\n      </div>\n    </div>\n    <div id=\"rows\"></div>\n    <div id=\"offline\"><p>אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב</p><button type=\"button\" data-do=\"againHome\">לנסות שוב</button></div>\n  </section>\n\n  <main id=\"now\" class=\"view\" inert>\n    <div id=\"empty\">\n      <h1>מה שומעים?</h1>\n      <p>פשוט תתחיל להקליד שם של שיר או אמן</p>\n    </div>\n    <div id=\"wall\">\n      <div id=\"halo\"></div>\n      <canvas id=\"floor\" width=\"32\" height=\"18\" aria-hidden=\"true\"></canvas>\n      <div id=\"stage\"></div>\n      <div id=\"subs\" aria-live=\"off\"><div id=\"sub\" hidden><p></p><i></i><i></i><i></i><i></i></div></div>\n      <div id=\"offers\" role=\"group\" aria-label=\"מה אחרי השיר הזה\" inert></div>\n      <output id=\"flash\" aria-hidden=\"true\"></output>\n    </div>\n    <button type=\"button\" id=\"upnext\" title=\"לתור\" hidden><small>השיר הבא</small><b dir=\"auto\"></b></button>\n    <div id=\"lyrics\" aria-label=\"מילים\"><div id=\"lines\"></div></div>\n    <div id=\"about\"><span></span><button type=\"button\" data-do=\"wordsSooner\">להקדים</button><button type=\"button\" data-do=\"wordsLater\">לאחר</button><button type=\"button\" data-do=\"wordsAgain\">לבחור שורה מחדש</button></div>\n    <section id=\"deck\" aria-label=\"מתנגן\">\n      <div id=\"names\">\n        <h1 id=\"title\" dir=\"auto\"></h1>\n        <p id=\"artist\"></p>\n        <div class=\"feel\">\n          <button type=\"button\" data-do=\"like\" aria-label=\"אהבתי\"><svg viewBox=\"0 0 24 24\"><path d=\"M12 20S4 15 4 9.300A4.300 4.300 0 0 1 12 7a4.300 4.300 0 0 1 8 2.300C20 15 12 20 12 20z\" /></svg></button>\n          <button type=\"button\" data-do=\"keep\" aria-label=\"הוספה לפלייליסט\"><svg viewBox=\"0 0 24 24\"><rect x=\"3.500\" y=\"7.500\" width=\"13\" height=\"13\" rx=\"3\" /><path d=\"M8 4h9.500A2.500 2.500 0 0 1 20 6.500V16M10 11v6M7 14h6\" /></svg></button>\n          <button type=\"button\" data-do=\"dislike\" aria-label=\"לא אהבתי\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M7 4v10.500M7 14.500l4 6c1.600 0 2.500-1 2.500-2.500V14.500h4.700a2 2 0 0 0 2-2.400l-1.300-6.500A2 2 0 0 0 17 4H7M3.500 4H7v10.500H3.500z\" /></svg></button>\n        </div>\n      </div>\n      <div class=\"time\"><span id=\"passed\">0:00</span><input id=\"seek\" class=\"line\" type=\"range\" min=\"0\" step=\"1\" value=\"0\" aria-label=\"מיקום בשיר\"><span id=\"total\">0:00</span></div>\n      <div class=\"controls\">\n        <div class=\"tools\">\n          <button type=\"button\" data-do=\"sing\" aria-label=\"מילים\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 6h16M8 11h12M4 16h9\" /><circle cx=\"17.5\" cy=\"17\" r=\"2.2\" /><path d=\"M19.7 17v-5\" /></svg></button>\n          <button type=\"button\" data-do=\"subs\" aria-label=\"כתוביות\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"14\" rx=\"3\" /><path d=\"M7 15h3.500M13.500 15H17M7 11.500h6M16 11.500h1\" /></svg></button>\n          <button type=\"button\" data-do=\"big\" aria-label=\"מסך גדול\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"12\" rx=\"2\" /><path d=\"M8 21h8\" /></svg></button>\n        </div>\n        <div class=\"transport\">\n          <button type=\"button\" data-do=\"back\" aria-label=\"הקודם\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 5.500v13l9-6.500zM16 5.500h2.400v13H16z\" /></svg></button>\n          <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n          <button type=\"button\" data-do=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n        </div>\n        <div class=\"volume\">\n          <button type=\"button\" data-do=\"sound\" aria-label=\"צליל\" aria-expanded=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 4v6M6 14v6M12 4v2M12 10v10M18 4v9M18 17v3M4 12h4M10 8h4M16 15h4\" /></svg></button>\n          <button type=\"button\" data-do=\"mute\" aria-label=\"השתקה\"><svg viewBox=\"0 0 24 24\"><path d=\"M11 5 6.500 9H3v6h3.500L11 19z\" /><path class=\"if-heard\" d=\"M15 9a4.200 4.200 0 0 1 0 6M17.800 6.200a8.200 8.200 0 0 1 0 11.600\" /><path class=\"if-silent\" d=\"M16 9.500l5 5M21 9.500l-5 5\" /></svg></button>\n          <input id=\"volume\" class=\"line\" type=\"range\" min=\"0\" max=\"100\" aria-label=\"עוצמה\">\n          <output id=\"percent\" for=\"volume\"></output>\n        </div>\n      </div>\n    </section>\n    <aside id=\"panel\" aria-labelledby=\"panel-title\">\n      <header><button type=\"button\" class=\"leave\" data-do=\"closePanel\" aria-label=\"חזרה\" title=\"חזרה\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 12h13.500M12.500 5.500 19 12l-6.500 6.500\" /></svg></button><h2 id=\"panel-title\"></h2><button type=\"button\" id=\"help\" data-do=\"keys\" aria-expanded=\"false\" aria-controls=\"keys\" aria-label=\"מקשי קיצור\" title=\"מקשי קיצור\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"2.500\" y=\"6\" width=\"19\" height=\"12\" rx=\"2.500\" /><path d=\"M6.500 10h.01M10 10h.01M14 10h.01M17.500 10h.01M8 14h8\" /></svg></button></header>\n      <section id=\"sound\">\n        <canvas id=\"wave\" aria-hidden=\"true\"></canvas>\n        <div class=\"presets\" id=\"presets\" role=\"group\" aria-label=\"סוג הצליל\"></div>\n        <div>\n          <h3>מנגן דרך</h3>\n          <button type=\"button\" class=\"device\" id=\"device\" aria-expanded=\"false\" aria-controls=\"devices\"><i></i><b dir=\"auto\"></b><span>החלפה</span></button>\n          <div id=\"devices\" hidden></div>\n        </div>\n      </section>\n      <section id=\"settings\">\n        <div class=\"status\" role=\"group\" aria-label=\"מצב האפליקציה\">\n          <button type=\"button\" id=\"status-ads\" data-level=\"unknown\"><i><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 3l7.500 2.800V11c0 4.800-3 8.300-7.500 10-4.500-1.700-7.500-5.200-7.500-10V5.800z\" /></svg></i>פרסומות</button>\n          <button type=\"button\" id=\"status-link\" data-level=\"unknown\"><i><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"5.500\" width=\"18\" height=\"13\" rx=\"4\" /><path d=\"M10.200 9.200v5.600l4.600-2.800z\" /></svg></i>YouTube</button>\n          <button type=\"button\" id=\"status-card\" data-level=\"unknown\"><i><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M11 5 6.500 9H3v6h3.500L11 19zM15 9a4.200 4.200 0 0 1 0 6M17.800 6.200a8.200 8.200 0 0 1 0 11.600\" /></svg></i>סאונד</button>\n        </div>\n        <div id=\"trouble\" role=\"status\" hidden><p></p><button type=\"button\"></button></div>\n        <div class=\"rows\">\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"4\" id=\"orb\" /><path d=\"M12 2.500v2M12 19.500v2M2.500 12h2M19.500 12h2M5.300 5.300l1.400 1.400M17.300 17.300l1.400 1.400M18.700 5.300l-1.400 1.400M6.700 17.300l-1.400 1.400\" /></svg><span>אור נושם</span><input type=\"checkbox\" role=\"switch\" id=\"breathe\"></label>\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M4 6.500l7 5.500-7 5.500zM13 6.500l7 5.500-7 5.500z\" /></svg><span>דילוג אוטומטי</span><input type=\"checkbox\" role=\"switch\" id=\"skipping\"></label>\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"8\" y=\"4\" width=\"13\" height=\"9\" rx=\"2\" /><path d=\"M5 8v6a2 2 0 0 0 2 2h9M2.500 12v5a2 2 0 0 0 2 2H12\" /></svg><span>הצעות בסוף השיר</span><input type=\"checkbox\" role=\"switch\" id=\"offering\"></label>\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"12\" rx=\"2\" /><path d=\"M8 21h8\" /></svg><span>איכות</span><div class=\"choices\" id=\"quality\" role=\"group\" aria-label=\"איכות הווידאו\"></div></div>\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"4\" width=\"18\" height=\"16\" rx=\"3\" /><path d=\"M9.500 9.500l5 5M14.500 9.500l-5 5\" /></svg><span>כפתור ה־X</span><div class=\"choices\" id=\"closing\" role=\"group\" aria-label=\"מה קורה כשסוגרים את החלון\"></div></div>\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"8.500\" /><path d=\"M3.500 12h17M12 3.500c5 5 5 12 0 17M12 3.500c-5 5-5 12 0 17\" /></svg><span>שפה</span><div class=\"choices\" id=\"language\" role=\"group\" aria-label=\"שפה\"></div></div>\n          <div class=\"row\" id=\"account\" hidden><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"8.500\" r=\"4\" /><path d=\"M4.500 20c.8-4 3.700-6 7.500-6s6.700 2 7.500 6\" /></svg><span>חשבון Google<small id=\"account-name\" dir=\"auto\"></small></span><button type=\"button\" id=\"account-do\" data-do=\"account\"></button></div>\n        </div>\n        <ul class=\"numbers\">\n          <li title=\"שירים בלי פרסומות\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 3l7.500 2.800V11c0 4.800-3 8.300-7.500 10-4.500-1.700-7.500-5.200-7.500-10V5.800z\" /></svg><b id=\"count-songs\">0</b></li>\n          <li title=\"זמן שנחסך בדילוגים\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M4 6.500l7 5.500-7 5.500zM13 6.500l7 5.500-7 5.500z\" /></svg><b id=\"count-time\">0:00</b></li>\n          <li title=\"שירים ששמעת\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"8.500\" /><path d=\"M12 7.500V12l3 2\" /></svg><b id=\"heard-count\"></b><button type=\"button\" data-do=\"forget\" aria-label=\"ניקוי הרשימה\" title=\"ניקוי הרשימה\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 7h14M10 7V4.500h4V7M7 7l.8 12.500h8.400L17 7M10.500 11v5M13.500 11v5\" /></svg></button></li>\n        </ul>\n        <ul class=\"keys\" id=\"keys\" hidden><li><kbd>רווח</kbd>עצירה</li><li><kbd id=\"key-next\"></kbd>קדימה בשיר</li><li><kbd id=\"key-back\"></kbd>אחורה בשיר</li><li><kbd dir=\"ltr\">↑ ↓</kbd>עוצמה</li><li><kbd>Backspace</kbd>חזרה</li><li><kbd>גלגלת</kbd>שיר אחר</li><li><kbd dir=\"ltr\">Shift + ← →</kbd>שיר אחר</li><li><kbd>גלגלת על הכתוביות</kbd>הגודל שלהן</li><li><kbd id=\"key-type\"></kbd>חיפוש</li><li><kbd dir=\"ltr\">Shift + Enter</kbd>מהחיפוש לתור</li><li class=\"again\"><button type=\"button\" data-do=\"tips\">סיור קצר</button></li><li class=\"credits\" dir=\"ltr\">SponsorBlock · LRCLIB · uBlock Origin · Electron</li></ul>\n      </section>\n    </aside>\n  </main>\n\n  <div id=\"dock\">\n    <button type=\"button\" class=\"peek\" data-do=\"openSong\" aria-label=\"לשיר שמתנגן\" title=\"לשיר שמתנגן\"></button>\n    <button type=\"button\" class=\"leave\" data-do=\"closeDock\" aria-label=\"לעצור ולסגור\" title=\"לעצור ולסגור\"><svg viewBox=\"0 0 24 24\"><path d=\"M6.500 6.500l11 11M17.500 6.500l-11 11\" /></svg></button>\n    <p><b id=\"dock-title\" dir=\"auto\"></b><small id=\"dock-artist\"></small></p>\n    <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n    <button type=\"button\" data-do=\"next\" class=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n  </div>\n\n  <section id=\"search\" class=\"view\" inert>\n    <label id=\"field\"><svg viewBox=\"0 0 24 24\"><circle cx=\"11\" cy=\"11\" r=\"6.5\" /><path d=\"M16 16l4.5 4.5\" /></svg><input id=\"query\" type=\"text\" placeholder=\"מה שומעים?\" autocomplete=\"off\" spellcheck=\"false\" aria-label=\"חיפוש\" dir=\"auto\"></label>\n    <div id=\"kinds\" role=\"group\" aria-label=\"מה לחפש\"></div>\n    <button type=\"button\" id=\"who\" hidden></button>\n    <ul id=\"results\" role=\"listbox\" aria-label=\"תוצאות\"></ul>\n    <div id=\"page\" hidden></div>\n  </section>\n\n  <section id=\"library\" class=\"view\" inert>\n    <div id=\"lists\"></div>\n    <ul id=\"songs\"></ul>\n  </section>\n\n  <div id=\"tip\" role=\"status\" hidden></div>\n  <div id=\"sheet\" role=\"dialog\" aria-label=\"פלייליסט\" hidden></div>\n  <div id=\"tour\" role=\"dialog\" aria-label=\"סיור קצר\" hidden></div>\n  <div id=\"toast\" role=\"status\" hidden></div>\n  <div id=\"lost\" role=\"status\" hidden><span>כרטיס הקול התנתק. ממשיכים כשהוא חוזר</span><button type=\"button\" data-do=\"otherDevice\">לבחור אחר</button></div>\n\n  <div id=\"small\">\n    <div class=\"row\">\n      <button type=\"button\" data-do=\"mini\" aria-label=\"חזרה למסך המלא\" title=\"חזרה למסך המלא\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5\" /></svg></button>\n      <button type=\"button\" data-do=\"close\" aria-label=\"סגירה\" title=\"סגירה\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 6l12 12M18 6L6 18\" /></svg></button>\n    </div>\n    <div class=\"row\">\n      <p><b id=\"small-title\" dir=\"auto\"></b><small id=\"small-artist\"></small></p>\n      <div class=\"row\">\n        <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n        <button type=\"button\" data-do=\"next\" class=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n      </div>\n    </div>\n  </div>\n</div>\n\n</div>"));
// The place of the video in the room. On the computer it is a page of its own; here the real
// video of YouTube's TV page is moved into it, and the messages stay in the same page.

function makePlayer() {
  const player = h('div', { id: 'tv-player' });
  player.send = (_, message) => document.dispatchEvent(new CustomEvent('hadar-do', { detail: JSON.stringify(message) }));
  document.addEventListener('hadar-say', ({ detail }) => player.dispatchEvent(Object.assign(new Event('ipc-message'), { args: [detail] })));
  // The player may make itself a new video element. Moved within one page, it plays on.
  const take = () => {
    const video = document.querySelector('.html5-video-player video');
    if (video && video.parentElement !== player && player.isConnected) player.replaceChildren(video);
  };
  setInterval(take, 250);
  return player;
}

// The opening: the light of the button goes on, the name comes, and one flies through the
// button into the room, which is already working behind it. A click or a key goes in at once.

const INTRO = ["data:image/webp;base64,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","data:image/webp;base64,UklGRuoKAABXRUJQVlA4WAoAAAAgAAAAzwIAzwIASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDgg/AgAAHCTAJ0BKtAC0AI+SSSRRqKiIaEgOigoUAkJaW7hbwD8wpCEtnSdG4qvq3Qq5Hoh/4/24+A4hVWNiLywDXU3uIvLANdTe4i8sA/CluIvLANdTe4i8sA11N7iLywDXU3uIvLANdTe4i8sA11N7iLywDXU3uIvLANdTe4i8sA11N7iLywDXU3uKQeBO16VfQpg2Pqo4oi763PRciRsReWAa+f4x32oNFZ32nEeqYEzRMYzTMCGywDUJ5EwDvrXN/GbvRc38Zu9FzfxlWsrvEYDYcReWAa6m+bOTxN0HcReWAa6m9xcBgGuCGbFIssR31rkSO5MMA3IJf/OYgGuCG4gzLxF/8snCVYBrqb3EXlgGuCG4cvywNWb4uT8ABcupeJnUW7L4wWN0X+Iv/ljYi8sDVSfjUKDpWKVZWRss+0u4i8sA11N7iLzDisrctwV4wIGnbRh3Asrqtb1j6qEd9a5vptsTLJce5DLBoLcvuIvl3vsUw89zkbC8Bgu7nI2Ie3xiYO55OX/8a6QgklWVjWrzKd3RnF4jFBbhzjItxMCLQaqhVkL+zMqqkIlbbO5aOLxFNQYOLcUJ2Ive0UilhOBvLANj7nHhbpnYugJ5uBKkh4a6m/2W4I6qApFo95tUsKm9xbSEe+5LE8FlovVYTOfSEqa5Z7qALrmCmk3o7+p/y2YBqDhrsgQv65hIDwHv/k8MqJIR+FRFl8W6+m5gqpqisfG4n5vTG5qvcReJdH9aDcReayzla/78ru5ML5AkBICPYARnskOIvKRrG7xeWCm8fpNvLGGHZCPR4b2eQJAV1VI1NF3jTQcNQcNdVfvPhf76m9KCjJ/v3rqeQJAZgCRVF5ZccMZx0ceaGpNOkUnJiNhOYEJASAkBIDL5JVANcWf7KJdr/5ZEgj/cyV/7y/GFoSAj0eG9nkDLHcv/lkC3zw/RxgPGpNsI4vCQz66uhCOY1Sbbq+Q9SLoqYB+jjAQbOVY2JiPbOJNSVeovElvnjfSNi4RDdd9+jBbA4S5vKFmn3jkvEYRX4XF5YKbyJWXZvcRbVWTlTrFXiR8YfX+WNiLwwtIh/pqAbCYqjqrhFIREX/vc1S7yK3EXlUhO6DYXF5YKbx/g7yTcRgALm5fOxpF4i/5sopNf/LIuSDQTUjmiYA1fte4i8vC3U3uIttkVtrFuIzHfG3aapQSTGiGZVVDsqqiTCvP/MNagHA+BPJs63RxfV4vEX/yxsReUi2WAXRhbTZi7mIy8UXljjW6OL7EXANQbzaovgvytpoqgG5UyIUqohmXCCovELagGupbhTVB1Zj8U/5Y2IvLANdTe4YKv7d6NdoKA3Oql2hW6m9xF5YBrqb3DBWNiLyv9UfkMbcN6MOzKeLxF+Np2VaovLANdTe+krK5GxJA6X+Md/T1hcc+4i8sA11N7kXaDoyseHh2VVRDMqqh2W5f/LGxF5YBrrT2zk+UVP3RWUUcqlqHMMA11N7iLyv9LGVVRDMqrFKqIZltQDXU3uIvLANdeX/yxsReWAa6m9xF5YBrqb3EXlgGupvcReWAa6m9xF5YBrqb3EXlgGupvcReWAa6m9xF5YBp4AD+/yxBnUeeOAAAMyugAAAAAAAAEyy4mdoHaAb2kjeh81oEcHPEhnPm48QBZMYuw5AEoyftuu0Mc/Cl2/l2CPyPEPW1vKIL5m2iuAAAGDJZdNDXN5AAGWwCJSF0X8Eo9RPUT04a3qOFtINzH77nr30/jOgvjcOHGREl60WxrIm+17LFl4LEvTzy6xZN79wbai09rlhB+811DQTlTfdaiayiF7KbTz9rlcEAbhZA6o0IpuGWFvgBzHTqxjl0158aXiKHbZsdSXAKqwrAzMFW3UhftbqKbTFXKQJQWlB/Qma4KT0ZL1RmZ8UkmOnobNyIPtCzA7tqNA1FRHEqRBntZBwZaxgEVarGdLB+9GBnLqF3HiO6F+IULZS5W4XvYQ4VWxgQM8jqTvSJDNdVkN6s3DTXeb7p0KDkI58Nxb4jiT3PFYArZ7TtnpO7R2Q1xlwW4bA9pZ+km0Df5d8oNB4QGXBqTStxeZCYp8KnSS99LVXnGcF4IHWkBU4WVDwwp8uem6cDDLOjO5REa1dizKJnQpcxHyqRmKko114HwRO8xtH9R1RwwgE6CF3WVguRztqGSJu99J3/k5UQrT194qfvcULBxUqVTxuONJF7y4exQmL2rnsKh5Xb6Jyf3NFgWhwrsZtVVlfRFVxPxD0azB5NxrpKM2ARMdCMIiLnjdmWoCddYXeypJkaqG4EK3paRNCn9inVta6nIvzQAZ8WWbXf/hwTre9/N8r4Z7RsU8hwZr1fhbYbtdigIuPJfclpe6VTjNJHnvuPq2SaRNJD3PZxFq20M0+nHpKHakz4zJLgVXJGOYnteIAv2Sv0scUBlRPs4tk+DIuJ6ct+uLvDAjONeIsXEne2rvLmEmJSBrlsh81WKvWF3TmxHBybrKoyaUCSCefoeSjXeT/g1hzCaADySMBg5LjWulGkLyGQDW04Gh3oHSBFQGfJ5l70OwC0OPer9twzArdT0SHh9oMpuPJhk2x4edXSyo+YkWHd6OMOB/rTS1l0csx3D8x/kSSkI4q1tDYqgPVlANR4KxG9XwmHIJVCK/GUtzliYAubFd3pPydwhZPXp37fNnIOKA/2yrtc5q92jestdofUm0epkONebytvHAcKqzs+26l/UN2GD9l+h/UG+AwBbsMwraC/3ZC3SWTTHkHotCX/SzaTJtZ3dBxSWUJsQUtVhVRC19W86+yKacgkcXr+2RH2OH0NTeXstWuMYqOcNRnIAPTtntxABEZ+ydLoLGo5bp8A3rHRQBza24C+3eZAVyFNOODN6sioBx0zE16GZ4JuQIkSJEiRI4+w4EdOm4KGYlgLxtYer4AgBU8wUoMhnogZHmiIRe5212fD05JqyxiIZNnorvp3bg2zU/gn9mQN3WiBrpsMjm75EgAACu2oZCl7BZIAmblgLKphqCGWW86Di+qC7B4Hchdg0tH3JNoeFxOBD+SuD6wVsWe5nCIqY+fJycAAAAAAAAAAAAAAAAAA","data:image/webp;base64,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","data:image/webp;base64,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","data:image/webp;base64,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","data:image/webp;base64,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","data:image/webp;base64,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","data:image/webp;base64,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","data:image/webp;base64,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","data:image/webp;base64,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","data:image/webp;base64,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","data:image/webp;base64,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"];
const INTRO_WORD = "data:image/webp;base64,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jGHojzXFQSYh/VfWT7teoD/Ff67/wOvf+8HsIfqaPERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERBCDvvUAgLDpGRq67u7u7u7u7utG62qPi9kVliYlu6vdvAaIryIiIiIiIiIN+bZsJEY8FdVVVVVVVVVVI31UZQZdTxfe++Kx+ie2BcjOo5DYiSlu64Mt6REREREREQxVUxRUCieZJGCYlxjq+8W5hijt8NVIxyG+/DIErlQnh1ZfwnVVTP9i9Mi7XkiTuVSWVPZMkS0PszHQniw7YaWCTDC3y4bK+NCTwE4VQEJK233kd2lEr1WtD68hCqn2E7pYOPOdFcjATgDUF+qkM4tPClbgRk86+ZUfPnQTt/pooqk49CDiZZBohmXfdoAsiDfp1VUYs3zMW+ayspv7RH0RsiO9v/gczIwYCrkOLo7Uml3Kz64KVDOVa21errJOxQvUCWJ4/zVF3Qy5a3Uy6xPlEYRg2YYBNWSi4RkS8PyOln++YJxwvn6MmcapoWOfQUmBYY2MFBoyryvzxjZAb0sSQrKN2E8yJYe6Cjw4i8hRdnfzGdC2r+BI5uv9j1KzXTcNoini75rFgsBVZ++PlGLwlLqSyqSCUNB0VxdXzr6/HBnxXpL2bgk3euj/ePm2pX8BfSAsvH680spi9ZiKEVbCoQZbyJ0s2AuWm2b7q+R8eVFq5NhrQi/FmG3HSpEBomVzqljplWV2HEA6x7xZN5+nYSDKU7qbJwnFS/d8a0ehDGngjsa1GYAy0eiIliE7BwAG3Y2QWCbA2OZAtYrpoCTsmQxX4RfV/YtlH5SKKgn9VOZQYqoPhOmhZFmYz8joyZcEzfVB1cSShqabLO78Qmv6K83BD2mOURAZcktbU6YrkcHyNXr1F375tOB8UMEGBXWpPI+EFa8SpesIvYlSswCxiXKu7VRCknLrQ6e2Q17/+T2h6D+9Og6fsE/ZLILL8n7WlNlKiGcDBb7x8erbW1SIRmIL1nxidt6eRm+btXPSGvspAMPijbnbJEH7Lhf9ztWyaallt1eASOTuhta+x09vbJMSIiIiIiIiIiIiIiIXm4bVmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZfVfp92Bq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";

// When the page of YouTube is put into the window, the whole window stands still for half a
// second. So that happens while the light is on and nothing moves, and one flies in after it.
let stillNow;
const introIsStill = new Promise((done) => (stillNow = done));
let playerCameAt = 0; // when its page was ready; the stop comes right after

(async () => {
  const splash = document.getElementById('splash');
  const light = document.getElementById('splash-light');
  const end = () => {
    stillNow();
    splash.remove();
    light.remove();
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return end();
  const load = async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    return image;
  };
  const late = new Promise((done) => setTimeout(done, 1500));
  const all = await Promise.race([Promise.all([load(INTRO_WORD), ...INTRO.map(load)]).catch(() => null), late]);
  if (!all) return end(); // the room doesn't wait for a picture
  const [word, ...frames] = all;

  // Where the button stands in the pictures, as a part of their size
  const CORNERS = [[0.419, 0.377], [0.419, 0.612], [0.63, 0.495]];
  const [midX, midY] = [0, 1].map((axis) => CORNERS.reduce((sum, corner) => sum + corner[axis], 0) / 3);
  const size = Math.min(innerHeight * 0.96, innerWidth * 1.1, 1300);
  const [left, top] = [innerWidth / 2 - size / 2, innerHeight * 0.44 - size / 2];
  const pictures = [splash, light].map((place) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = frames[0].naturalWidth;
    Object.assign(canvas.style, { left: `${left}px`, top: `${top}px`, width: `${size}px`, height: `${size}px`, transformOrigin: `${midX * 100}% ${midY * 100}%` });
    place.append(canvas);
    return canvas;
  });
  word.style.width = `${Math.min(size * 0.36, innerWidth * 0.6)}px`;
  word.style.top = `${top + size * 0.79}px`;
  splash.append(word);
  const paints = pictures.map((canvas) => canvas.getContext('2d'));

  const part = (time, from, length) => Math.max(0, Math.min(1, (time - from) / length));
  const soft = (x) => x * x * (3 - 2 * x);
  const STILL = 620; // the stop comes about half a second later, when all the light is on
  let fly = Infinity;
  let wasStopped = false;
  let last = performance.now();
  let startedAt = last;
  const hurry = () => {
    stillNow();
    fly = Math.min(fly, performance.now() - startedAt);
  };
  addEventListener('pointerdown', hurry, { once: true });
  addEventListener('keydown', hurry, { once: true });

  let shown = -1;
  (function draw() {
    const now = performance.now();
    const time = now - startedAt;
    if (time > STILL) stillNow();
    if (now - last > 120 && last > playerCameAt - 50) wasStopped = true;
    last = now;
    if (fly === Infinity && time > 1350 && (wasStopped || now - playerCameAt > 700 || time > 2600)) fly = time + 40;
    const at = soft(part(time, 0, 1000)) * (frames.length - 1);
    if (at !== shown) {
      shown = at;
      const first = Math.floor(at);
      for (const paint of paints) {
        paint.globalAlpha = 1;
        paint.drawImage(frames[first], 0, 0);
        paint.globalAlpha = at - first;
        if (at > first) paint.drawImage(frames[first + 1], 0, 0);
      }
    }
    const comes = 1 - (1 - part(time, 350, 500)) ** 3;
    word.style.opacity = comes * (1 - part(time, fly, 260));
    word.style.transform = `translate(-50%, ${(1 - comes) * 18}px)`;
    word.style.filter = comes < 1 ? `blur(${(1 - comes) * 8}px)` : '';

    const flown = part(time, fly, 780);
    if (flown > 0) {
      const scale = 1 + flown ** 2.6 * 30;
      for (const canvas of pictures) canvas.style.transform = `scale(${scale})`;
      const [cx, cy] = [left + midX * size, top + midY * size];
      const corners = CORNERS.map(([x, y]) => `${(cx + (x - midX) * size * scale).toFixed(1)} ${(cy + (y - midY) * size * scale).toFixed(1)}`);
      const button = `M${corners.join('L')}Z`;
      splash.style.clipPath = `path(evenodd, "M0 0H${innerWidth}V${innerHeight}H0Z ${button}")`; // the room is seen through it
      light.style.clipPath = `path("${button}")`;
      light.style.opacity = 1 - soft(part(time, fly + 80, 420));
    }
    if (flown < 1) requestAnimationFrame(draw);
    else end();
  })();
})();

;
// Gives times to words that came without them. The automatic captions know when each word
// is sung but often hear it wrong, so both texts are laid side by side, word against word.

const giveTimes = (() => {
  const FINALS = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
  const wordsOf = (text) =>
    text
      .normalize('NFD')
      .replace(/\p{M}|['’׳"״]/gu, '')
      .toLowerCase()
      .replace(/[ךםןףץ]/g, (letter) => FINALS[letter])
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);

  // From 0 to 1: how much two words sound the same.
  const known = new Map();
  function likeness(a, b) {
    if (a === b) return 1;
    const key = `${a} ${b}`;
    if (known.has(key)) return known.get(key);
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] !== b[j - 1]));
      row = next;
    }
    const result = 1 - row[b.length] / Math.max(a.length, b.length);
    known.set(key, result);
    return result;
  }

  // The best way to lay the words on what was heard, in order. Returns pairs of places.
  function lay(words, heard) {
    const wide = heard.length + 1;
    const scores = new Float32Array((words.length + 1) * wide);
    const steps = new Uint8Array(scores.length); // 1: together, 2: a word nobody heard, 3: heard but not written
    for (let i = 1; i <= words.length; i++) {
      for (let j = 1; j < wide; j++) {
        const at = i * wide + j;
        const like = likeness(words[i - 1], heard[j - 1].word);
        const together = like >= 0.5 ? scores[at - wide - 1] + like * Math.min(4, words[i - 1].length) : -1;
        const best = Math.max(together, scores[at - wide], scores[at - 1]);
        scores[at] = best;
        steps[at] = best === together ? 1 : best === scores[at - wide] ? 2 : 3;
      }
    }
    const pairs = [];
    for (let i = words.length, j = heard.length; i && j; ) {
      const step = steps[i * wide + j];
      if (step === 1) pairs.unshift([--i, --j]);
      else if (step === 2) i--;
      else j--;
    }
    return pairs;
  }

  const WORD = 0.3; // seconds, about
  const TITLE = /^[^\p{L}]*(?:פזמון|בית|גשר|מעבר|פתיחה|סיום|(?:pre|post)?[- ]?chorus|verse|bridge|intro|outro|hook)(?:[^\p{L}].*)?$/iu; // says what comes, isn't sung

  // The lines that were surely heard, in order: [{ line, time, end }]
  function anchors(rows, sung) {
    const sizes = rows.map((row) => row.length);
    const all = rows.flatMap((row, line) => row.map((word, place) => ({ word, line, place })));
    const found = rows.map(() => []); // when each line begins, according to each of its words
    for (const [i, j] of lay(all.map(({ word }) => word), sung)) {
      const { line, place } = all[i];
      found[line].push({ start: sung[j].time - place * WORD, end: sung[j].time });
    }
    // Most of the words of a line have to agree. One word alone can be an accident.
    const sure = found.flatMap((words, line) => {
      const middle = words.map(({ start }) => start).sort((a, b) => a - b)[words.length >> 1];
      const agree = words.filter(({ start }) => Math.abs(start - middle) < 2.5);
      if (!agree.length || agree.length < Math.min(2, sizes[line]) || agree.length < sizes[line] * 0.3) return [];
      return [{ line, time: agree[0].start, end: agree.at(-1).end, weight: agree.length, sum: agree.length, before: null }];
    });
    // Each after the one before it: the heaviest chain that keeps the order.
    let last = null;
    sure.forEach((one, i) => {
      for (const before of sure.slice(0, i)) {
        if (before.time < one.time - 0.2 && before.sum + one.weight > one.sum) [one.sum, one.before] = [before.sum + one.weight, before];
      }
      if (one.sum > (last?.sum ?? 0)) last = one;
    });
    const chain = [];
    for (; last; last = last.before) chain.unshift(last);
    return chain;
  }

  // Lines between those that were heard get their place by their number of words.
  function fill(rows, chain) {
    const times = rows.map(() => null);
    for (const { line, time } of chain) times[line] = time;
    const ends = [{ line: -1, time: null }, ...chain, { line: rows.length, time: null }];
    const sizeOf = (a, b) => rows.slice(a, b).reduce((sum, row) => sum + Math.max(1, row.length), 0);
    const pace = WORD * 1.4;
    for (let k = 1; k < ends.length; k++) {
      const [from, to] = [ends[k - 1], ends[k]];
      for (let line = from.line + 1; line < to.line; line++) {
        if (from.time === null) times[line] = to.time - sizeOf(line, to.line) * pace;
        else {
          const even = to.time === null ? pace : (to.time - from.time) / sizeOf(from.line, to.line);
          const step = to.line - from.line > 4 ? even : Math.min(pace * 1.6, even); // a few lines, and then music
          times[line] = from.time + sizeOf(from.line, line) * step;
        }
      }
    }
    return times;
  }

  // A chorus is often written once and sung three times. Where much was heard and nothing
  // is written, lines from elsewhere in the song are looked for.
  function repeats(rows, sung, chain, length) {
    const added = [];
    const ends = [{ line: -1, end: 0 }, ...chain, { line: rows.length, time: length }];
    for (let k = 1; k < ends.length; k++) {
      const [from, to] = [ends[k - 1], ends[k]];
      if (to.time - from.end < 7 || to.line - from.line > 4) continue;
      const between = sung.filter(({ time }) => time > from.end + 0.5 && time < to.time - 0.5);
      if (between.length < 8) continue;
      // Lines that follow each other, not pieces from here and there.
      const runs = [];
      for (const one of anchors(rows, between)) {
        const step = one.line - (runs.at(-1)?.at(-1).line ?? -9);
        if (step > 0 && step < 4) runs.at(-1).push(one);
        else runs.push([one]);
      }
      for (const run of runs) {
        if (run.reduce((sum, { weight }) => sum + weight, 0) < 4) continue;
        const first = run[0].line;
        const times = fill(rows.slice(first, run.at(-1).line + 1), run.map((one) => ({ ...one, line: one.line - first })));
        times.forEach((time, i) => added.push({ line: first + i, time, end: run.find(({ line }) => line === first + i)?.end ?? time + 1 }));
      }
    }
    return added;
  }

  // texts: the lines of the song. heard: [{ time, words }], in seconds. Returns the
  // lines with their times, and which part of them was really heard (0 to 1).
  return (texts, heard, length) => {
    known.clear();
    const isLine = (text) => wordsOf(text ?? '').length > 0 && !TITLE.test(text);
    const lines = texts.filter(isLine);
    const starts = texts.flatMap((text, i) => (isLine(text) ? [i > 0 && !isLine(texts[i - 1])] : [])); // of a new part
    const rows = lines.map(wordsOf);
    const sung = heard.flatMap(({ time, words }) => wordsOf(words).map((word, place) => ({ word, time: time + place * WORD })));
    const chain = anchors(rows, sung);
    if (chain.length < 5) return { lines: [], share: 0 };
    const times = fill(rows, chain);
    let again = repeats(rows, sung, chain, length);
    if (again.length) again = [...again, ...repeats(rows, sung, [...chain, ...again].sort((a, b) => a.time - b.time), length)];
    const heardLines = new Set(chain.map(({ line }) => line));
    const timed = [
      ...lines.map((words, line) => ({ words, time: times[line], isNew: starts[line], isSure: heardLines.has(line) })),
      ...again.map(({ line, time }) => ({ words: lines[line], time, isNew: starts[line], isSure: true })),
    ]
      .sort((a, b) => a.time - b.time)
      .filter(({ time, isSure }) => isSure || time < length - 2) // what is left over was never sung
      .map(({ words, time, isNew }) => ({ words, isNew, time: Math.max(0, Math.round(time * 100) / 100) }));
    return { lines: timed, share: chain.length / rows.length };
  };
})();

;
// Makes subtitles: short sentences, in which every word has its own time.
// { start, end, words: [{ time, text }], isWhole }: a whole one has no times inside.

const Subtitles = (() => {
  const LETTERS = 74; // in one subtitle, two lines
  const SECONDS = 6;
  const PAUSE = 0.85; // between the starts of two words: the sentence is over
  const NOISE = /\[[^\]]*\]|\([^)]*(?:music|applause|laugh|מוזיקה|מחיאות|צחוק)[^)]*\)|[♪♫]/gi;
  const clean = (text) => text.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').replace(/&gt;/g, '>').replace(NOISE, ' ');

  // --- What a machine heard: [{ time, words, isNew }], isNew where somebody else speaks ---

  function heardWords(events) {
    const words = [];
    let isNew = false;
    for (const { tStartMs = 0, segs = [] } of events ?? []) {
      for (const { utf8 = '', tOffsetMs = 0 } of segs) {
        const text = clean(utf8);
        if (text.includes('>>')) isNew = true;
        const parts = text.replace(/>>/g, ' ').split(/\s+/).filter(Boolean);
        parts.forEach((part, i) => {
          words.push({ time: (tStartMs + tOffsetMs) / 1000 + i * 0.22, text: part, isNew });
          isNew = false;
        });
      }
    }
    return words;
  }

  const length = (words) => words.reduce((sum, { text }) => sum + text.length + 1, -1);
  const spoken = ({ text }) => 0.16 + text.length * 0.055; // how long a word takes, about
  const ENDS = /[.!?…]["”״']?$/;

  // The sentences break where the speaker breathes.
  function fromHeard(words) {
    const parts = [];
    let part = [];
    const close = () => part.length && parts.push(part) && (part = []);
    for (const word of words) {
      const last = part.at(-1);
      if (last && (word.isNew || word.time - last.time > PAUSE + spoken(last) / 2 || (ENDS.test(last.text) && length(part) > 18))) close();
      part.push(word);
      while (length(part) > LETTERS || part.at(-1).time - part[0].time > SECONDS) {
        // The longest breath in the second half, and not right before the end
        let at = part.length - 1;
        let best = -1;
        for (let i = Math.max(1, Math.floor(part.length * 0.4)); i < part.length; i++) {
          const breath = part[i].time - part[i - 1].time - spoken(part[i - 1]) + (/[,;:]$/.test(part[i - 1].text) ? 0.3 : 0) - (part.length - i < 2 ? 0.25 : 0);
          if (breath > best) [at, best] = [i, breath];
        }
        parts.push(part.slice(0, at));
        part = part.slice(at);
      }
    }
    close();
    return withEnds(parts.map((list) => ({ start: list[0].time, words: list.map(({ time, text }) => ({ time, text })) })));
  }
  // Each one stays until the next, but not long after the last word.
  function withEnds(cues) {
    return cues.map((cue, i) => {
      const last = cue.words.at(-1);
      const said = Math.max(cue.end ?? 0, last.time + spoken(last) + 0.7, cue.start + 1.1);
      const next = cues[i + 1]?.start ?? Infinity;
      return { ...cue, end: Math.min(next - said < 0.35 ? next : said, next) }; // no blinking between two
    });
  }

  // --- What people wrote: the words are theirs, and the times come from what was heard ---

  const FINALS = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
  const sign = (text) => text.normalize('NFD').replace(/\p{M}|['’׳"״]/gu, '').toLowerCase().replace(/[ךםןףץ]/g, (one) => FINALS[one]).replace(/[^\p{L}\p{N}]+/gu, '');
  const isAlike = (a, b) => a === b || (Math.min(a.length, b.length) > 3 && (a.startsWith(b) || b.startsWith(a) || a.endsWith(b) || b.endsWith(a)));

  // The longest row of the same words in both, in order.
  function match(words, heard) {
    const wide = heard.length + 1;
    const score = new Uint16Array((words.length + 1) * wide);
    for (let i = words.length - 1; i >= 0; i--) {
      for (let j = heard.length - 1; j >= 0; j--) {
        score[i * wide + j] = words[i] && isAlike(words[i], heard[j].sign) ? score[(i + 1) * wide + j + 1] + 1 : Math.max(score[(i + 1) * wide + j], score[i * wide + j + 1]);
      }
    }
    const pairs = new Map();
    for (let i = 0, j = 0; i < words.length && j < heard.length; ) {
      if (words[i] && isAlike(words[i], heard[j].sign) && score[i * wide + j] === score[(i + 1) * wide + j + 1] + 1) pairs.set(i++, heard[j++].time);
      else if (score[(i + 1) * wide + j] >= score[i * wide + j + 1]) i++;
      else j++;
    }
    return pairs;
  }

  // lines: [{ time, end, words }]. reach: how far from the written time a word may be heard.
  function fromWritten(lines, heard = [], reach = 1.6) {
    const signs = heard.map(({ time, text }) => ({ time, sign: sign(text) })).filter((word) => word.sign);
    const seen = new Set();
    const rows = lines
      .map(({ time, end, words }) => ({ time, end, texts: clean(words).replace(/^\s*(?:>>|[-–])\s*/, '').split(/\s+/).filter(Boolean) }))
      .filter(({ time, texts }) => texts.length && !seen.has(`${time} ${texts}`) && seen.add(`${time} ${texts}`));
    const cues = [];
    rows.forEach(({ time, end, texts }, row) => {
      const till = Math.min(end || Infinity, rows[row + 1]?.time ?? Infinity, time + 9);
      const around = signs.filter((word) => word.time > time - reach && word.time < till + reach);
      const pairs = match(texts.map(sign), around);
      const times = texts.map((_, i) => pairs.get(i));
      const isSure = pairs.size >= Math.max(1, texts.length * 0.45);
      if (!pairs.size && signs.length && /^\(.*\)$/.test(texts.join(' '))) return; // (a door closes)
      if (!isSure) return cues.push({ start: time, end: till, isWhole: true, words: texts.map((text) => ({ time, text })) });
      fill(times, texts, till);
      cues.push({ start: times[0], end: till < times.at(-1) + 0.3 ? undefined : till, words: texts.map((text, i) => ({ time: times[i], text })) });
    });
    // In order, also where two of them were pulled to each other
    for (let i = 1; i < cues.length; i++) if (cues[i].start <= cues[i - 1].start) cues[i].start = cues[i - 1].start + 0.3;
    return withEnds(cues.flatMap(divide));
  }
  // Words that were not heard get their times from the ones around them.
  function fill(times, texts, till) {
    const first = times.findIndex((time) => time !== undefined);
    for (let i = first - 1; i >= 0; i--) times[i] = times[i + 1] - spoken({ text: texts[i] });
    for (let i = first + 1; i < times.length; i++) {
      if (times[i] !== undefined) continue;
      let next = i;
      while (next < times.length && times[next] === undefined) next++;
      const from = times[i - 1];
      const to = times[next] ?? Math.max(from + 0.2, Math.min(till, from + texts.slice(i - 1).reduce((sum, text) => sum + spoken({ text }), 0)));
      const all = length(texts.slice(i - 1, next).map((text) => ({ text }))) + 1;
      let done = 0;
      for (let k = i; k < next; k++) {
        done += texts[k - 1].length + 1;
        times[k] = from + ((to - from) * done) / all;
      }
      i = next;
    }
    for (let i = 1; i < times.length; i++) times[i] = Math.max(times[i], times[i - 1]);
  }
  // A long one becomes two.
  function divide(cue) {
    if (length(cue.words) <= LETTERS * 1.25 || cue.words.length < 4) return [cue];
    const half = Math.ceil(cue.words.length / 2);
    const from = cue.isWhole ? cue.start + (cue.end - cue.start) / 2 : cue.words[half].time;
    const second = cue.isWhole ? cue.words.slice(half).map(({ text }) => ({ time: from, text })) : cue.words.slice(half);
    return [...divide({ ...cue, end: from, words: cue.words.slice(0, half) }), ...divide({ ...cue, start: from, words: second })];
  }

  // Captions come a little early or late. lines: the same words with better times.
  function closer(written, lines) {
    const first = (words) => sign(clean(words).split(/\s+/).find((word) => sign(word)) ?? '');
    const known = lines.map(({ time, words }) => ({ time, first: first(words) }));
    return written.map((cue) => {
      const word = first(cue.words);
      const near = known.filter((line) => line.first === word && Math.abs(line.time - cue.time) < 0.8);
      const best = near.sort((a, b) => Math.abs(a.time - cue.time) - Math.abs(b.time - cue.time))[0];
      return best ? { ...cue, time: best.time } : cue;
    });
  }

  return { heardWords, fromHeard, fromWritten, closer };
})();

;
// Hebrew is written in the page and in the code. This is the same in English.
// {0} is replaced by a value.

const ENGLISH = {
  // Window and places
  'סגירה': 'Close',
  'הגדלת החלון': 'Maximize',
  'מזעור': 'Minimize',
  'מקומות': 'Places',
  'מתנגן': 'Playing',
  'חיפוש': 'Search',
  'הספרייה': 'Library',
  'הגדרות': 'Settings',
  'נגן קטן': 'Small player',
  'חזרה למסך המלא': 'Back to the full window',
  'חזרה למקום שממנו באת': 'Back to where you were',
  // Home
  'בית': 'Home',
  'להמשיך מאיפה שעצרת': 'Continue',
  'בשבילך': 'For you',
  'חם בישראל עכשיו': 'Hot in Israel now',
  'חדש מהאמנים שלך': 'New from your artists',
  'כי שמעת את {0}': 'Because you played {0}',
  'אהבת, ומזמן לא שמעת': 'Liked, and not played for a while',
  'לפי ז׳אנר': 'By genre',
  'מזרחית': 'Mizrahi',
  'ראפ ישראלי': 'Israeli rap',
  'פופ': 'Pop',
  'ישראלי רגוע': 'Israeli, calm',
  'רוק': 'Rock',
  'היפ הופ': 'Hip hop',
  'דאנס': 'Dance',
  'R&B וסול': 'R&B and soul',
  'לטיני': 'Latin',
  'קיי־פופ': 'K-pop',
  'אימון': 'Workout',
  'ישראלי של פעם': 'Israeli throwbacks',
  'לנגן את כל השורה': 'Play the whole row',
  'עוד שירים': 'More songs',
  'חזרה בשורה': 'Back in the row',
  'להמשיך': 'Continue',
  'נשארו {0} דק׳': '{0} min left',
  'ממשיכים מ־{0}': 'Going on from {0}',
  'מההתחלה': 'From the start',
  'לשיר שמתנגן': 'To the song that plays',
  'לעצור ולסגור': 'Stop and close',
  // Playing
  'מה שומעים?': 'What’s playing?',
  'פשוט תתחיל להקליד שם של שיר או אמן': 'Just start typing a song or an artist',
  'השיר הבא': 'Up next',
  'השיר הבא · {0} בתור': 'Up next · {0} queued',
  'לתור': 'To the queue',
  'מה אחרי השיר הזה': 'What to play after this song',
  'לנגן עכשיו': 'Play now',
  'לנגן אחרי השיר הזה': 'Play after this song',
  'להוסיף לתור': 'Add to the queue',
  'להוריד מהתור': 'Remove from the queue',
  'השיר הזה מתנגן עכשיו': 'This song is playing now',
  'הבא בתור: {0}': 'Up next: {0}',
  'נוסף לתור: {0}': 'Added to the queue: {0}',
  'ירד מהתור: {0}': 'Removed from the queue: {0}',
  'בחרת': 'Your picks',
  'ואחר כך, מההמלצות': 'Then, recommended',
  'הצעות בסוף השיר': 'Ideas at the end of a song',
  'מהחיפוש לתור': 'From search to the queue',
  'נגן': 'Play',
  'מיקום בשיר': 'Position in the song',
  'אהבתי': 'Like',
  'לא אהבתי': 'Dislike',
  'לא נציע יותר את {0}': 'Won’t offer {0} again',
  'נציע פחות שירים של {0}': 'Will offer less of {0}',
  '{0} חזר להמלצות': '{0} may be offered again',
  'להחזיר להמלצות': 'May be offered again',
  '״לא אהבתי״ מדלג, ולא מביא את השיר הזה שוב': '“Dislike” skips, and never brings this song again',
  'מילים': 'Lyrics',
  'צליל': 'Sound',
  'כתוביות': 'Subtitles',
  'לבחור שורה מחדש': 'Choose the line again',
  'אין כתוביות לסרטון הזה': 'This video has no subtitles',
  'פתח את המילים ולחץ על השורה ששרים עכשיו': 'Open the words and click the line that is sung now',
  'לחץ על השורה ששרים עכשיו, והמילים יסתנכרנו': 'Click the line that is sung now, and the words follow',
  'מסך גדול': 'Big screen',
  'הקודם': 'Previous',
  'נגן או עצור': 'Play or pause',
  'הבא': 'Next',
  'השתקה': 'Mute',
  'עוצמה': 'Volume',
  'השיר הזה לא זמין, עוברים לבא': 'This song isn’t available, playing the next one',
  'השיר הזה לא נטען, עוברים לבא': 'This song didn’t load, playing the next one',
  'אין אינטרנט. השיר ימשיך כשהחיבור יחזור': 'No internet. The song will go on when it’s back',
  'דילגנו על {0}': 'Skipped: {0}',
  'חזרה': 'Go back',
  'חסות': 'sponsor',
  'קידום עצמי': 'self-promotion',
  'בקשת לייק': 'like reminder',
  'פתיח': 'intro',
  'סיום': 'outro',
  'קטע בלי מוזיקה': 'a part without music',
  // Lyrics
  'מחפש את המילים…': 'Looking for the lyrics…',
  'מילים אוטומטיות של YouTube, ייתכנו טעויות': 'Automatic lyrics by YouTube, may contain mistakes',
  'המילים בלי תזמון. אפשר לגלול': 'These lyrics have no timing. You can scroll',
  'המילים לא בזמן?': 'Out of sync?',
  'לאחר': 'Later',
  'להקדים': 'Earlier',
  'לא מצאתי מילים לשיר הזה': 'No lyrics found for this song',
  'המילים מאוחרות ב־{0} שניות': 'Lyrics {0} seconds later',
  'המילים מוקדמות ב־{0} שניות': 'Lyrics {0} seconds earlier',
  'המילים בתזמון המקורי': 'Lyrics back to their own timing',
  // Search and library
  'תוצאות': 'Results',
  'כתוב שם של שיר, אמן או כמה מילים מהשיר': 'Type a song, an artist or a few words from the song',
  'לפי מה שאתה שומע': 'Based on what you play',
  'להתחלה': 'To start with',
  'שמעת לאחרונה': 'Played lately',
  'לא מצאתי כלום על ״{0}״': 'Nothing found for “{0}”',
  'אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב': 'Can’t reach YouTube. Check your internet and try again',
  'השירים שאהבתי': 'Liked',
  'שמעתי': 'Played',
  'בהמשך': 'Up next',
  'לחיצה על הלב ליד שיר שומרת אותו כאן': 'Press the heart next to a song to keep it here',
  'כאן יופיעו השירים ששמעת': 'Songs you play will appear here',
  'כאן יופיעו השירים הבאים': 'The next songs will appear here',
  'שיר אחד': '1 song',
  '{0} שירים': '{0} songs',
  // On the TV
  'עוד לחיצה אחת לסגירה': 'Press once more to close',
  // Tips and the tour
  'הבנתי': 'Got it',
  'לחפש? פשוט תתחיל להקליד, מכל מקום': 'Looking for a song? Just start typing, anywhere',
  'גלגלת בעכבר מחליפה שיר': 'The mouse wheel changes the song',
  'יש מילים מסונכרנות לשיר הזה': 'This song has lyrics that follow it',
  'להציג': 'Show',
  'החצים במקלדת זזים 5 שניות בשיר': 'The arrow keys move 5 seconds in the song',
  'אפשר לגרור את הכתוביות. גלגלת עליהן משנה את הגודל': 'Subtitles can be dragged. The wheel over them changes their size',
  'לחיצה כפולה על הסרטון פותחת מסך גדול': 'Double-click the video for the big screen',
  'Shift + Enter מוסיף לתור, בלי לעצור את השיר': 'Shift + Enter adds to the queue, and the song goes on',
  'העתקת קישור לפלייליסט מ־YouTube? לחץ כאן Ctrl + V': 'Copied a link to a YouTube playlist? Press Ctrl + V here',
  'הנגן הקטן נשאר מעל כל החלונות': 'The small player stays above every window',
  'את החלון הקטן אפשר לגרור לכל מקום': 'The small window can be dragged anywhere',
  'לנסות': 'Try it',
  'סיור קצר': 'Short tour',
  'דילוג': 'Skip',
  'יאללה, מוזיקה': 'Let’s play',
  'מקלידים, והשיר מתנגן': 'Type, and it plays',
  'מכל מקום באפליקציה, בלי ללחוץ על כלום קודם. Enter מנגן': 'From anywhere in the app, without a click before. Enter plays',
  'גלגלת מחליפה שיר': 'The wheel changes the song',
  'למטה לשיר הבא, למעלה לקודם': 'Down for the next one, up for the one before',
  'החצים זזים בתוך השיר': 'The arrows move in the song',
  '5 שניות בכל לחיצה. למעלה ולמטה זו העוצמה, ורווח עוצר': '5 seconds each time. Up and down are the volume, and Space pauses',
  'חוזרים, והסרטון נשאר איתך': 'Go back, and the video stays with you',
  'החץ למעלה מחזיר אותך לאותו מקום, והשיר ממשיך בפינה': 'The arrow at the top returns you to the same place, and the song goes on in the corner',
  // Playlists
  'הפלייליסטים שלי': 'My playlists',
  'ייבוא מ־YouTube': 'Import from YouTube',
  'להדביק קישור לפלייליסט': 'Paste a link to a playlist',
  'זה לא נראה כמו קישור לפלייליסט': 'This doesn’t look like a link to a playlist',
  'פלייליסט': 'Playlist',
  'לייקים מ־YouTube': 'Liked on YouTube',
  'מביא את הפלייליסט…': 'Getting the playlist…',
  'מביא את הפלייליסט… {0} שירים': 'Getting the playlist… {0} songs',
  'מביא את השירים…': 'Getting the songs…',
  'הפלייליסט בספרייה: {0}': 'In your library: {0}',
  'הפלייליסט מעודכן: {0}': 'Up to date: {0}',
  'הוסר מהספרייה: {0}': 'Removed from the library: {0}',
  'אין מקום לעוד פלייליסטים. אפשר להסיר אחד ולנסות שוב': 'No room for more playlists. Remove one and try again',
  'הפלייליסט פרטי או לא קיים. ב־YouTube אפשר לשנות אותו ל״לא רשום״': 'This playlist is private or doesn’t exist. On YouTube it can be changed to “Unlisted”',
  'אין בפלייליסט הזה שירים שאפשר לנגן': 'Nothing in this playlist can be played',
  'לנגן הכול': 'Play all',
  'לערבב': 'Shuffle',
  'לעדכן מ־YouTube': 'Update from YouTube',
  'להסיר מהספרייה': 'Remove from the library',
  'להסיר מ״אהבתי״': 'Remove from Liked',
  // The listener's own playlists
  'פלייליסט חדש': 'New playlist',
  'עריכת פלייליסט': 'Edit playlist',
  'שם הפלייליסט': 'Name of the playlist',
  'הפלייליסט שלי': 'My playlist',
  'קטגוריה': 'Category',
  'קטגוריה אחרת': 'Another category',
  'בלי קטגוריה': 'No category',
  'עוד': 'More',
  'אימון': 'Workout',
  'נסיעה': 'Driving',
  'רגוע': 'Calm',
  'מסיבה': 'Party',
  'ריכוז': 'Focus',
  'אהבה': 'Love',
  'לא עכשיו': 'Not now',
  'ליצור': 'Create',
  'לשמור': 'Save',
  'סיום': 'Done',
  'לפתוח': 'Open',
  'ייבוא': 'Import',
  'הוספה לפלייליסט': 'Add to a playlist',
  'להסיר מהפלייליסט': 'Remove from the playlist',
  'נוסף ל״{0}״: {1}': 'Added to “{0}”: {1}',
  'הוסר מ״{0}״: {1}': 'Removed from “{0}”: {1}',
  'מתאים לפלייליסט הזה': 'Goes well with this playlist',
  'הצעות אחרות': 'Other suggestions',
  'עוד אין כאן שירים. הסימן של הפלייליסט ליד כל שיר מוסיף אותו לכאן': 'No songs here yet. The playlist sign beside every song adds it here',
  // Kinds of results, and the pages of artists and albums
  'מה לחפש': 'What to look for',
  'הכול': 'All',
  'שירים': 'Songs',
  'קליפים': 'Videos',
  'הופעות': 'Live',
  'אלבומים': 'Albums',
  'סינגלים': 'Singles',
  'אמנים': 'Artists',
  'אמן': 'Artist',
  'אלבום': 'Album',
  'סינגל': 'Single',
  '{0} מאזינים בחודש': '{0} monthly listeners',
  'הכי מושמעים': 'Most played',
  'אולי גם יתאים לך': 'You might also like',
  'לא מצאתי כאן שירים שאפשר לנגן': 'Nothing here can be played',
  '{0} הוסר מ״אהבתי״': '{0} was removed from Liked',
  '{0} שע׳ {1} דק׳': '{0} h {1} min',
  '{0} דק׳': '{0} min',
  // The Google account
  'חשבון Google': 'Google account',
  'חיבור': 'Connect',
  'ניתוק': 'Disconnect',
  'ממשיכים בדפדפן…': 'Go on in the browser…',
  'לספרייה': 'To the library',
  'מחובר. {0} פלייליסטים בספרייה': 'Connected. {0} playlists in the library',
  'חשבון Google נותק, והפלייליסטים שלו הוסרו מכאן': 'The Google account is disconnected, and its playlists were removed from here',
  'החיבור לחשבון Google הסתיים. אפשר להתחבר שוב בהגדרות': 'The Google account is no longer connected. Connect it again in the settings',
  'Google מגבילה כמה אפשר לשאול ביום. ננסה שוב מחר': 'Google limits how much can be asked in a day. Try again tomorrow',
  'צריך להפעיל את YouTube Data API בפרויקט ב־Google': 'The YouTube Data API has to be enabled in the Google project',
  'Google לא ענתה כמו שצריך. נסה שוב עוד מעט': 'Google didn’t answer properly. Try again in a while',
  // Sound
  'סוג הצליל': 'Kind of sound',
  'רגיל': 'Normal',
  'בס חזק': 'Big bass',
  'ווקאל': 'Vocals',
  'מסיבה': 'Party',
  'רך': 'Soft',
  'לילה': 'Night',
  'מנגן דרך': 'Playing through',
  'החלפה': 'Change',
  'ברירת המחדל': 'Default',
  'מה ש־Windows בוחר': 'Whatever Windows picks',
  'כרטיס הקול התנתק. ממשיכים כשהוא חוזר': 'The sound card is gone. The song goes on when it’s back',
  'לבחור אחר': 'Pick another',
  // Settings
  'יש גרסה חדשה': 'A new version is ready',
  'להפעיל עכשיו': 'Restart now',
  'להורדה': 'Download',
  'שפה': 'Language',
  'איכות': 'Quality',
  'האיכות תשתנה מהשיר הבא': 'The quality changes from the next song',
  'איכות הווידאו': 'Video quality',
  'אור נושם': 'Breathing light',
  'דילוג אוטומטי': 'Auto skip',
  'כפתור ה־X': 'The X button',
  'מה קורה כשסוגרים את החלון': 'What happens when the window is closed',
  'ליד השעון': 'To the tray',
  'סגירה מלאה': 'Quit',
  'המוזיקה ממשיכה, והאפליקציה מחכה ליד השעון': 'The music goes on, and the app waits next to the clock',
  'המוזיקה נעצרת והאפליקציה נסגרת': 'The music stops and the app closes',
  'פתיחה': 'Open',
  'יציאה': 'Quit',
  'עדיין כאן, ליד השעון. ליציאה: לחיצה ימנית על האייקון': 'Still here, next to the clock. To quit: right click on the icon',
  'זמן שנחסך בדילוגים': 'Time saved by skipping',
  'שירים ששמעת': 'Songs you played',
  'ניקוי הרשימה': 'Clear the list',
  'מקשי קיצור': 'Keyboard shortcuts',
  'פרסומות': 'Ads',
  'סאונד': 'Sound',
  'הרשימה נוקתה': 'List cleared',
  'ביטול': 'Undo',
  'שירים בלי פרסומות': 'Songs without ads',
  'רווח': 'Space',
  'עצירה': 'Pause',
  'גלגלת': 'Wheel',
  'קדימה בשיר': 'Forward in the song',
  'אחורה בשיר': 'Back in the song',
  'שיר אחר': 'Another song',
  'גלגלת על הכתוביות': 'Wheel over subtitles',
  'הגודל שלהן': 'Their size',
  // Is everything working?
  'מצב האפליקציה': 'How the app is doing',
  'בודק…': 'Checking…',
  'עובדת': 'Working',
  'נבדקה עכשיו': 'Checked just now',
  'לפני {0} דק׳': '{0} min ago',
  'עוד לא נבדק': 'Not checked yet',
  'כשיתנגן שיר': 'When a song plays',
  'לא הצלחתי לבדוק': 'Couldn’t check',
  'מצב גיבוי': 'Backup mode',
  'עברה פרסומת': 'An ad got in',
  'פרסומת עברה': 'An ad got in',
  'פרסומת אחת עברה, והושתקה. נבדק שוב, והחסימה עובדת': 'One ad got in and was muted. Checked again, and blocking works',
  'YouTube כנראה השתנה. אפשר לחפש שיטה אחרת': 'YouTube has probably changed. Another way can be tried',
  'אין פרסומות, אבל חלק מהשירים יחכו כמה שניות': 'No ads, but some songs wait a few seconds',
  'לתקן': 'Fix',
  'לנסות שוב': 'Try again',
  'לבדוק שוב': 'Check again',
  'מחובר': 'Connected',
  'איטי': 'Slow',
  'אין חיבור': 'No connection',
  'בדוק את האינטרנט. האפליקציה תמשיך לבד כשהוא יחזור': 'Check your internet. The app goes on by itself when it’s back',
  'החיבור ל־YouTube איטי, ושירים עלולים להיפתח לאט': 'The connection to YouTube is slow, songs may open slowly',
  'לא נמצא': 'Not found',
  'מנותק': 'Disconnected',
  'אין סאונד': 'No sound',
  'Windows לא מוצא שום כרטיס קול. בדוק את החיבור': 'Windows finds no sound card. Check that it is plugged in',
  'כרטיס הקול שבחרת לא מחובר. השיר מחכה לו': 'The sound card you picked is unplugged. The song waits for it',
  'כרטיס הקול לא עונה. מנסה לפתוח אותו שוב': 'The sound card doesn’t answer. Trying to open it again',
  'גרסה {0}': 'version {0}',
};

let isEnglish = false;
const t = (text, ...values) =>
  (isEnglish ? ENGLISH[text] ?? text : text).replace(/\{(\d)\}/g, (_, i) => values[i]);

// Parts of one line, each in its own direction
const inLine = (...parts) => parts.filter(Boolean).map((part) => `${/[\u05d0-\u05ea]/.test(part) ? '\u2067' : '\u2066'}${part}\u2069`).join(' · ');

// Every Hebrew text in the page itself, with the place it stands in.
const HEBREW = /[\u05d0-\u05ea]/;
const written = [];
for (const element of document.querySelectorAll('title, body *')) {
  for (const node of element.childNodes) {
    const text = node.nodeType === Node.TEXT_NODE ? node.data.trim() : '';
    if (HEBREW.test(text)) written.push({ text, set: (value) => (node.data = value) });
  }
  for (const name of ['aria-label', 'title', 'placeholder']) {
    const text = element.getAttribute(name);
    if (text && HEBREW.test(text)) written.push({ text, set: (value) => element.setAttribute(name, value) });
  }
}

function useLanguage(language) {
  isEnglish = language === 'en';
  document.documentElement.lang = language;
  document.documentElement.dir = isEnglish ? 'ltr' : 'rtl';
  for (const { text, set } of written) set(t(text));
}

;
// What to play when nothing was typed yet: songs like the ones that are really listened to.
// Everything is learned here, on this computer.

const FRESH = 6 * 60 * 60_000;
let ideasWait = null; // { left, lists, seeds }: answers still on their way

// The songs that say most about the listener: liked, or heard often and lately. A song
// counts as heard after half a minute (see countHeard), so the ones passed over don't.
function seeds() {
  const isLiked = new Set(saved.liked.map(({ id }) => id));
  const known = new Map([...saved.liked, ...saved.recent].map((song) => [song.id, song]));
  const place = new Map(saved.recent.map(({ id }, i) => [id, i]));
  const weight = ({ id }) => (saved.heard[id] ?? 0) * 2 + (isLiked.has(id) ? 3 : 0) + 2 / (1 + (place.get(id) ?? 60) / 10);
  const all = [...known.values()].filter((song) => !isUnwanted(song));
  const loved = all.filter(({ id }) => saved.heard[id] || isLiked.has(id));
  const best = (loved.length ? loved : all).sort((a, b) => weight(b) - weight(a));
  const artists = new Set(); // different artists, so the ideas are not all of one kind
  return best.filter((song) => {
    const { artist } = names(song);
    return !artists.has(artist) && artists.add(artist);
  }).slice(0, 4);
}

function countHeard() {
  const { id } = current();
  save({ heard: { ...saved.heard, [id]: (saved.heard[id] ?? 0) + 1 } });
}

function askForIdeas() {
  const from = seeds();
  const key = from.map(({ id }) => id).sort().join();
  const isFresh = saved.ideas.key === key && saved.ideas.songs.length && Date.now() - saved.ideas.at < FRESH;
  if (isFresh || ideasWait) return;
  ideasWait = { left: Math.max(1, from.length), lists: [], key };
  if (from.length) for (const { id } of from) order('mix', { id, purpose: 'ideas' });
  else order('search', { text: isEnglish ? 'top hits official video' : 'להיטים ישראליים קליפ רשמי', purpose: 'ideas' });
  const asked = ideasWait;
  setTimeout(() => ideasWait === asked && finishIdeas(), 12_000);
}
function takeIdeas(songs) {
  if (!ideasWait) return;
  ideasWait.lists.push(songs ?? []);
  ideasWait.left--;
  if (!ideasWait.left) finishIdeas();
}
function finishIdeas() {
  const { key } = ideasWait;
  const found = ideasWait.lists.map(wanted);
  ideasWait = null;
  const lately = new Set(saved.recent.slice(0, 25).map(({ id }) => id));
  const titles = new Set(); // the same song comes in many versions
  const perArtist = {};
  const songs = [];
  // One from each list in turn.
  for (let i = 0; i < 25 && songs.length < 12; i++) {
    for (const list of found) {
      const song = list[i];
      if (!song || songs.length >= 12 || lately.has(song.id) || song.length > 900) continue;
      const { track, artist } = names(song);
      const title = `${track} ${artist}`.toLowerCase();
      if (titles.has(title)) continue;
      titles.add(title);
      const main = artist.split(/ ו(?=[\u05d0-\u05ea])| and |,|&/)[0].trim();
      perArtist[main] = (perArtist[main] ?? 0) + 1;
      if (perArtist[main] > 3) continue;
      songs.push(slim(song));
    }
  }
  if (!songs.length) return;
  save({ ideas: { at: Date.now(), key, songs } });
  if (view === 'search' && !byId('query').value.trim()) showIdeas();
  if (view === 'home' && !rowPlace('you') && key) showHome();
}

// Pictures instead of a list, so there is something to look at and point to.
function showIdeas() {
  asked = '';
  const list = byId('results');
  list.className = 'ideas';
  const row = inRow(); // only full rows
  const good = wanted(saved.ideas.songs);
  const ideas = good.slice(0, Math.max(1, Math.floor(Math.min(12, good.length) / row)) * row);
  const lately = saved.recent.filter((song) => !isUnwanted(song)).slice(0, row);
  found = [...ideas, ...lately];
  picked = 0;
  const cards = (songs, from) =>
    songs.map((song, i) => {
      const card = h('li', { role: 'option', 'aria-selected': from + i === 0 }, cover(song.id), songText(names(song)), extras(song, ['next', 'add', 'keep']));
      card.addEventListener('click', () => choose(from + i));
      return card;
    });
  const title = (text) => h('li', { className: 'title', role: 'presentation' }, text);
  list.scrollTop = 0;
  list.replaceChildren(
    ...(ideas.length ? [title(saved.ideas.key ? t('לפי מה שאתה שומע') : t('להתחלה')), ...cards(ideas, 0)] : []),
    ...(lately.length ? [title(t('שמעת לאחרונה')), ...cards(lately, ideas.length)] : []),
    ...(found.length ? [] : [h('li', { id: 'hint' }, t('כתוב שם של שיר, אמן או כמה מילים מהשיר'))])
  );
}
function pickIdea(i) {
  picked = Math.max(0, Math.min(found.length - 1, i));
  const cards = [...byId('results').querySelectorAll('[role=option]')];
  cards.forEach((card, at) => card.setAttribute('aria-selected', at === picked));
  cards[picked]?.scrollIntoView({ block: 'nearest' });
}
const isIdeas = () => byId('results').className === 'ideas';
// How many cards stand in one row right now
const inRow = () => getComputedStyle(byId('results')).gridTemplateColumns.split(' ').length;

;
// What plays after this song: first the songs that were asked for by hand (marked `mine`),
// then the ones that go well with them. No song stands in the queue twice.

const upcoming = () => queue.slice(index + 1);
const isMine = ({ mine }) => mine;

function setUpcoming(songs) {
  const seen = new Set([current().id]);
  const next = songs.filter(({ id }) => !seen.has(id) && seen.add(id));
  const past = queue.slice(0, index).filter(({ id }) => !seen.has(id));
  queue = [...past, current(), ...next];
  index = past.length;
  queueChanged();
}
function queueChanged() {
  save({ queue, index });
  showScreens();
  showNext();
  if (view === 'library' && shownList === QUEUE && !dragged) showLibrary(true);
}

// Another song right now. What was asked for by hand still comes after it.
function playNow(song) {
  const others = ({ id }) => id !== song.id;
  const past = queue.slice(Math.max(0, index - 20), index + 1).filter(others);
  queue = [...past, slim(song), ...upcoming().filter(isMine).filter(others)];
  playAt(past.length);
}
function playList(songs, at = 0) {
  const mine = upcoming().filter(({ mine: wanted, id }) => wanted && id !== songs[at].id);
  const taken = new Set(mine.map(({ id }) => id));
  const past = songs.slice(0, at).filter(({ id }) => !taken.has(id)).map(slim);
  queue = [...past, slim(songs[at]), ...mine, ...songs.slice(at + 1).filter(({ id }) => !taken.has(id)).map(slim)];
  playAt(past.length);
}
function addSong(song, isNext) {
  if (!current()) return playNow(song);
  if (song.id === current().id) return toast(t('השיר הזה מתנגן עכשיו'));
  const before = upcoming();
  const rest = before.filter(({ id }) => id !== song.id);
  rest.splice(isNext ? 0 : rest.filter(isMine).length, 0, { ...slim(song), mine: true });
  setUpcoming(rest);
  know('queue');
  toast(t(isNext ? 'הבא בתור: {0}' : 'נוסף לתור: {0}', names(song).track), t('ביטול'), () => setUpcoming(before));
}
function removeSong(song) {
  const before = upcoming();
  setUpcoming(before.filter(({ id }) => id !== song.id));
  toast(t('ירד מהתור: {0}', names(song).track), t('ביטול'), () => setUpcoming(before));
}
// The others keep their places, also those that stood before it.
function playFromQueue(song) {
  setUpcoming([song, ...upcoming()]);
  step(1);
}

// --- Not the same songs again ---

const LATELY = 4 * 60 * 60_000;
const plainText = (text) => ` ${text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’׳"״]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
function signsOf(song) {
  const { track, artist } = names(song);
  const bare = plainText(track.replace(/[([{][^)\]}]*[)\]}]/g, ' ')); // "(Live)"
  return { track: bare.trim() ? bare : plainText(track), artist: plainText(artist), all: plainText(`${song.title} ${song.author}`) };
}
// One song in two videos: a clip and its lyrics, a concert, a cover. The name and the artist
// of one of them are both written on the other.
function isSameSong(a, b) {
  const isIn = (one, other) =>
    (other.track.includes(one.track) && other.all.includes(one.artist)) ||
    (other.artist.includes(one.track) && other.track.includes(one.artist)); // "song - artist"
  if ([a, b].some(({ track, artist }) => artist.includes(track) || track.includes(artist))) return a.track === b.track && a.artist === b.artist;
  return isIn(a, b) || isIn(b, a);
}
function freshOf(songs) {
  const inQueue = new Set(queue.map(({ id }) => id));
  const able = songs.filter(({ id, length }) => !inQueue.has(id) && length < 1200);
  const lately = saved.recent.filter(({ at }) => Date.now() - at < LATELY);
  const known = [...queue, ...lately].map(signsOf);
  const fresh = able.filter((song) => {
    const signs = signsOf(song);
    return !known.some((other) => isSameSong(signs, other)) && known.push(signs);
  });
  // The music never stops: when almost everything was heard already, it is heard again.
  return fresh.length > 2 ? fresh : [...fresh, ...able.filter((song) => !fresh.includes(song))];
}

// --- Buttons on a song in a list ---

const EXTRAS = {
  next: { label: 'לנגן אחרי השיר הזה', path: '<path d="M20 7h-8M20 12h-8M20 17H4" /><path class="solid" d="M8.500 5v9L3.500 9.500z" />', run: (song) => addSong(song, true) },
  add: { label: 'להוסיף לתור', path: '<path d="M20 7H4M20 12H4M20 17h-7M6.500 14v6M3.500 17h6" />', run: (song) => addSong(song) },
  keep: { label: 'הוספה לפלייליסט', path: '<rect x="3.500" y="7.500" width="13" height="13" rx="3" /><path d="M8 4h9.500A2.500 2.500 0 0 1 20 6.500V16M10 11v6M7 14h6" />', run: (song) => openKeeper(song), isQuiet: true },
  take: { label: 'הוספה לפלייליסט', path: '<path d="M12 5v14M5 12h14" />', run: (song) => takeSuggestion(song), isQuiet: true },
  drop: { label: 'להסיר מהפלייליסט', path: '<path d="M6.500 6.500l11 11M17.500 6.500l-11 11" />', run: (song) => dropSong(song), isQuiet: true },
  unlike: { label: 'להסיר מ״אהבתי״', path: '<path class="solid" d="M12 20S4 15 4 9.300A4.300 4.300 0 0 1 12 7a4.300 4.300 0 0 1 8 2.300C20 15 12 20 12 20z" />', run: (song) => unlike(song) },
  restore: { label: 'להחזיר להמלצות', path: '<path d="M9 7 4.500 11.500 9 16M4.500 11.500H15a4.500 4.500 0 0 1 0 9h-3" />', run: (song) => restoreSong(song) },
  remove: { label: 'להוריד מהתור', path: '<path d="M6.500 6.500l11 11M17.500 6.500l-11 11" />', run: removeSong },
};
const drawing = (path) => `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
function extras(song, kinds) {
  return h('div', { className: 'extras' }, ...kinds.map((kind) => {
    const { label, path, run, isQuiet } = EXTRAS[kind];
    const button = h('button', { type: 'button', 'data-kind': kind, title: t(label), 'aria-label': t(label) });
    button.selahHtml = drawing(path);
    button.addEventListener('mousedown', (event) => event.preventDefault()); // the search field keeps the keyboard
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      run(song);
      if (isQuiet) return;
      button.selahHtml = drawing('<path d="m5 12.500 4.500 4.500L19 7.500" />');
      setTimeout(() => (button.selahHtml = drawing(path)), 1500);
    });
    return button;
  }));
}

// --- Dragging a song to another place in the queue ---

let dragged = null;
let wasDragged = false; // the click at the end of a drag is not a click
function canDrag(row, take = takeOrder) {
  row.addEventListener('pointerdown', (event) => {
    if (event.button || event.target.closest('button')) return;
    const list = row.parentElement;
    let pointer = event.clientY;
    const inList = () => pointer - list.getBoundingClientRect().top + list.scrollTop;
    const from = inList();
    let grip = 0; // from the top of the row to the mouse
    let timer;

    const swap = (other, isAfter) => {
      const old = other.offsetTop;
      other[isAfter ? 'after' : 'before'](row);
      other.animate([{ transform: `translateY(${old - other.offsetTop}px)` }, { transform: 'none' }], { duration: 190, easing: 'ease-out' });
    };
    const follow = () => {
      const { top, bottom } = list.getBoundingClientRect();
      list.scrollTop += pointer < top + 50 ? -9 : pointer > bottom - 50 ? 9 : 0;
      for (let next; (next = row.nextElementSibling) && inList() > next.offsetTop + next.offsetHeight / 2; ) swap(next, true);
      for (let last; (last = row.previousElementSibling)?.previousElementSibling || last?.dataset.id; ) {
        if (inList() > last.offsetTop + last.offsetHeight / 2) break;
        swap(last, false);
      }
      row.style.transform = `translateY(${inList() - grip - row.offsetTop}px)`;
    };
    const move = ({ clientY }) => {
      pointer = clientY;
      if (dragged || Math.abs(inList() - from) < 6) return;
      dragged = row;
      grip = from - row.offsetTop;
      row.classList.add('dragged');
      timer = setInterval(follow, 16);
    };
    const drop = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', drop);
      document.removeEventListener('pointercancel', drop);
      clearInterval(timer);
      if (!dragged) return;
      dragged = null;
      wasDragged = true;
      setTimeout(() => (wasDragged = false));
      take(list, row);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', drop);
    document.addEventListener('pointercancel', drop);
  });
}
// A song belongs to the part of the list it was put in. The song that plays may have changed
// in the meantime, so the places are read from the list, and the songs from the queue.
function takeOrder(list, row) {
  const songs = new Map(upcoming().map((song) => [song.id, song]));
  const rows = [...list.children];
  const border = rows.findIndex((part) => part.dataset.part === 'rest');
  const ordered = [];
  rows.forEach(({ dataset: { id } }, at) => {
    const song = songs.get(id);
    if (!song) return;
    songs.delete(id);
    const mine = border < 0 ? isMine(song) || (rows[at] === row && at === 0) : at < border;
    ordered.push(mine ? { ...slim(song), mine } : slim(song));
  });
  setUpcoming([...ordered, ...songs.values()]);
}

// --- The end of a song: what comes next, and two other ways to go on ---

const OFFERED = 20; // seconds before the end
let offered = { id: '', songs: [] };

function songEnd() {
  const { length } = state;
  const last = saved.skipping && segments.find(({ end, isDone }) => !isDone && end > length - 1.5);
  return last ? last.start : length;
}
// The others are by other artists, so there is something to choose between.
function pickOffers() {
  const [next, ...others] = upcoming();
  const artists = new Set([names(next).artist]);
  const near = others.filter((song) => !isMine(song)).slice(0, 15);
  const different = near.filter((song) => !artists.has(names(song).artist) && artists.add(names(song).artist));
  return [next, ...new Set([...different, ...near])].slice(0, 3);
}
function showOffers() {
  const left = songEnd() - state.time;
  const next = queue[index + 1];
  const isNear = saved.offers && isStarted && state.isReady && next && state.length > 60 && left < OFFERED + 6;
  if (isNear && (offered.id !== current().id || !offered.songs.some(({ id }) => id === next.id))) {
    // Whoever chose the next song by hand is not asked again.
    offered = { id: current().id, songs: isMine(next) ? [] : pickOffers() };
    drawOffers();
  }
  const isShown = Boolean(isNear && left < OFFERED && offered.songs.length > 1);
  classList.toggle('offering', isShown);
  byId('offers').inert = !isShown;
  if (isShown) byId('offers').style.setProperty('--left', `${Math.max(0, Math.min(1, 1 - left / OFFERED)) * 100}%`);
}
function drawOffers() {
  byId('offers').replaceChildren(
    ...offered.songs.map((song) => {
      const button = h('button', { type: 'button' }, h('i', {}, cover(song.id)), h('b', { dir: 'auto' }, names(song).track), h('span', {}, names(song).artist));
      button.addEventListener('click', () => {
        if (queue[index + 1]?.id === song.id) return step(1);
        setUpcoming([{ ...slim(song), mine: true }, ...upcoming()]);
        markOffer();
      });
      return button;
    })
  );
  markOffer();
}
function markOffer() {
  [...byId('offers').children].forEach((button, i) => {
    const isNext = offered.songs[i].id === queue[index + 1]?.id;
    button.setAttribute('aria-pressed', isNext);
    button.title = t(isNext ? 'לנגן עכשיו' : 'לנגן אחרי השיר הזה');
  });
}

;
// The listener's own playlists: from a link to YouTube, or from their Google account.
// They are only read. What is changed here never changes anything there.

const STALE = 6 * 60 * 60_000;
const unpack = ([id, title, author, length]) => ({ id, title, author, length });
let playlists = JSON.parse(localStorage.getItem('playlists') ?? '[]').map((list) => ({ ...list, songs: list.songs?.map(unpack) ?? null }));
let hiddenLists = JSON.parse(localStorage.getItem('playlists-hidden') ?? '[]');
let account = { isReady: false, isConnected: false, name: '' };
const coming = new Map(); // id -> whether the listener asked for it and waits

// Kept apart from the rest, which is written much more often, and as short as possible.
function keepPlaylists() {
  try {
    localStorage.setItem('playlists', JSON.stringify(playlists.map((list) => ({ ...list, songs: list.songs?.map(({ id, title, author, length }) => [id, title, author, length]) ?? null }))));
    localStorage.setItem('playlists-hidden', JSON.stringify(hiddenLists));
    return true;
  } catch {
    toast(t('אין מקום לעוד פלייליסטים. אפשר להסיר אחד ולנסות שוב'));
    return false;
  }
}
const playlistOf = (id) => (id === DISLIKED ? dislikedList() : playlists.find((list) => list.id === id));
const nameOf = (list) => (list.isLikes ? t('לייקים מ־YouTube') : list.name || t('פלייליסט'));

function playlistIn(text) {
  const words = text.trim();
  return /(?:youtube\.com|youtu\.be)\/\S*[?&]list=([\w-]{10,80})/.exec(words)?.[1] ?? /^(?:PL|OLAK5uy_|RDCLAK5uy_)[\w-]{10,70}$/.exec(words)?.[0] ?? '';
}

// --- From a link ---

function importPlaylist(id) {
  isPasting = false;
  if (id === 'LL' || id === 'WL') return sayProblem('missing');
  if (playlistOf(id)) return openPlaylist(id);
  if (coming.get(id)) return;
  coming.set(id, true);
  toast(t('מביא את הפלייליסט…'), undefined, undefined, 60_000);
  order('playlist', { id });
  if (view === 'library') showLibrary(true);
}
function takePlaylist({ id, name, songs, got, problem }) {
  if (!coming.has(id)) return;
  const isWaiting = coming.get(id);
  if (got) return isWaiting && toast(t('מביא את הפלייליסט… {0} שירים', got.toLocaleString('en')), undefined, undefined, 60_000);
  coming.delete(id);
  const known = playlistOf(id);
  if (problem) {
    if (isWaiting) sayProblem(problem);
    return drawPlaylists(id);
  }
  if (known) Object.assign(known, { name, songs, at: Date.now() });
  else playlists = [{ id, name, from: 'link', songs, at: Date.now() }, ...playlists];
  if (!keepPlaylists() && !known) playlists.shift();
  else if (isWaiting && !known) {
    openPlaylist(id);
    toast(t('הפלייליסט בספרייה: {0}', songCount(songs.length)));
  } else {
    if (isWaiting) toast(t('הפלייליסט מעודכן: {0}', songCount(songs.length)));
    drawPlaylists(id);
  }
}
const PROBLEMS = {
  missing: 'הפלייליסט פרטי או לא קיים. ב־YouTube אפשר לשנות אותו ל״לא רשום״',
  empty: 'אין בפלייליסט הזה שירים שאפשר לנגן',
  offline: 'אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב',
  signedOut: 'החיבור לחשבון Google הסתיים. אפשר להתחבר שוב בהגדרות',
  quota: 'Google מגבילה כמה אפשר לשאול ביום. ננסה שוב מחר',
  notEnabled: 'צריך להפעיל את YouTube Data API בפרויקט ב־Google',
  failed: 'Google לא ענתה כמו שצריך. נסה שוב עוד מעט',
};
const sayProblem = (problem) => problem !== 'cancelled' && toast(t(PROBLEMS[problem] ?? PROBLEMS.failed), undefined, undefined, 8000);

// --- From the account ---

async function askAccount(action, about) {
  const { answer, problem } = await bridge.google(action, about);
  if (problem === 'signedOut') {
    account = { ...account, isConnected: false };
    showAccount();
  }
  return { answer, problem };
}
let isConnecting = false;
let accountAt = 0; // when the names of the playlists were read last
async function connectAccount() {
  if (isConnecting) return bridge.google('cancel');
  isConnecting = true;
  showAccount();
  const { answer, problem } = await askAccount('connect');
  isConnecting = false;
  if (answer) account = answer;
  showAccount();
  if (problem) return sayProblem(problem);
  hiddenLists = [];
  await readAccount(true);
}
async function disconnectAccount() {
  const { answer } = await askAccount('disconnect');
  if (answer) account = answer;
  accountAt = 0;
  playlists = playlists.filter(({ from }) => from !== 'google');
  keepPlaylists();
  showAccount();
  drawPlaylists();
  toast(t('חשבון Google נותק, והפלייליסטים שלו הוסרו מכאן'));
}
async function readAccount(isAsked) {
  if (!account.isConnected || (!isAsked && Date.now() - accountAt < 10 * 60_000)) return;
  accountAt = Date.now();
  const { answer, problem } = await askAccount('playlists');
  if (problem) {
    accountAt = 0;
    return isAsked && sayProblem(problem);
  }
  const theirs = answer.filter(({ id }) => !hiddenLists.includes(id)).map((list) => {
    const known = playlistOf(list.id);
    // Songs came or went: they are read again when the playlist is opened.
    return { ...list, from: 'google', songs: known?.songs ?? null, at: known && known.count === list.count ? known.at : 0 };
  });
  const ids = new Set(theirs.map(({ id }) => id));
  playlists = [...playlists.filter(({ id, from }) => from !== 'google' && !ids.has(id)), ...theirs];
  keepPlaylists();
  drawPlaylists();
  if (isAsked) toast(t('מחובר. {0} פלייליסטים בספרייה', theirs.length), t('לספרייה'), () => goTo('library'), 8000);
}
function showAccount() {
  byId('account').hidden = !account.isReady;
  byId('account-name').textContent = isConnecting ? t('ממשיכים בדפדפן…') : account.isConnected ? account.name : '';
  byId('account-do').textContent = t(isConnecting ? 'ביטול' : account.isConnected ? 'ניתוק' : 'חיבור');
}

// --- Both ---

async function updatePlaylist(list, isAsked) {
  if (coming.has(list.id)) return;
  coming.set(list.id, isAsked);
  if (isAsked) toast(t('מביא את הפלייליסט…'), undefined, undefined, 60_000);
  if (list.from === 'link') return order('playlist', { id: list.id });
  const { answer: songs, problem } = await askAccount('songs', { id: list.id, isLikes: list.isLikes });
  coming.delete(list.id);
  const known = playlistOf(list.id); // may have been removed meanwhile
  if (!known) return;
  if (problem) {
    if (isAsked || !known.songs) sayProblem(problem);
    known.at = Date.now() - STALE + 5 * 60_000; // not again right away
    known.songs ??= [];
  } else {
    Object.assign(known, { songs, at: Date.now() });
    keepPlaylists();
    if (isAsked) toast(t('הפלייליסט מעודכן: {0}', songCount(songs.length)));
  }
  drawPlaylists(list.id);
}
function removePlaylist(list) {
  const before = { playlists, hiddenLists };
  playlists = playlists.filter((other) => other !== list);
  if (list.from === 'google') hiddenLists = [...hiddenLists, list.id];
  shownList = 0;
  keepPlaylists();
  drawPlaylists();
  toast(t('הוסר מהספרייה: {0}', nameOf(list)), t('ביטול'), () => {
    ({ playlists, hiddenLists } = before);
    keepPlaylists();
    openPlaylist(list.id);
  });
}
function openPlaylist(id) {
  shownList = id;
  goTo('library');
}
// Draws the library again if it is seen, and keeps the place in it.
function drawPlaylists(id) {
  if (view === 'library' && (!id || id === shownList || !playlistOf(shownList))) showLibrary(true);
}
function shuffled(songs) {
  const mixed = [...songs];
  for (let i = mixed.length - 1; i > 0; i--) {
    const other = Math.floor(Math.random() * (i + 1));
    [mixed[i], mixed[other]] = [mixed[other], mixed[i]];
  }
  return mixed;
}

// What stands above the songs: play, mix, and for a playlist also update and remove
function listBar(name, songs, list) {
  const start = (chosen) => {
    playList(chosen);
    goTo('now');
  };
  const button = (label, path, run, className = '') => {
    const element = h('button', { type: 'button', className, title: t(label), 'aria-label': t(label) });
    element.selahHtml = drawing(path);
    element.addEventListener('click', run);
    return element;
  };
  const seconds = songs.reduce((sum, { length }) => sum + length, 0);
  const hours = Math.floor(seconds / 3600);
  const time = hours ? t('{0} שע׳ {1} דק׳', hours, Math.round((seconds % 3600) / 60)) : t('{0} דק׳', Math.round(seconds / 60));
  return h('li', { className: 'bar' },
    h('div', {}, h('b', { dir: 'auto' }, name), h('span', {}, inLine(isOwn(list) && list.category && categoryName(list.category), songCount(songs.length), songs.length && time))),
    h('div', { className: 'do' },
      ...(songs.length ? [
        button('לנגן הכול', '<path class="solid" d="M8 5v14l11-7z" />', () => start(songs), 'main'),
        button('לערבב', '<path d="M3 7h3.500c5.500 0 5.500 10 11 10H21M3 17h3.500c1.800 0 3-1 4-2.300M13.500 9.300c1-1.300 2.200-2.300 4-2.300H21M18.500 4.500 21 7l-2.500 2.500M18.500 14.500 21 17l-2.500 2.500" />', () => start(shuffled(songs))),
      ] : []),
      ...(isOwn(list) ? [
        button('עריכת פלייליסט', '<path d="M5 19l1-4L16.500 4.500a2 2 0 0 1 3 3L9 18z" />', () => openMaker({ list })),
        button('להסיר מהספרייה', '<path d="M5 7h14M10 7V4.500h4V7M7 7l.8 12.500h8.400L17 7M10.500 11v5M13.500 11v5" />', () => removePlaylist(list)),
      ] : list ? [
        button('לעדכן מ־YouTube', '<path d="M19.500 12a7.500 7.500 0 1 1-2.200-5.300L19.500 9M19.500 4.500V9H15" />', () => updatePlaylist(list, true)),
        button('להסיר מהספרייה', '<path d="M5 7h14M10 7V4.500h4V7M7 7l.8 12.500h8.400L17 7M10.500 11v5M13.500 11v5" />', () => removePlaylist(list)),
      ] : [])
    )
  );
}

// --- Their place in the library ---

let isPasting = false;
function pasteField() {
  const input = h('input', { type: 'text', placeholder: t('להדביק קישור לפלייליסט'), autocomplete: 'off', spellcheck: false, dir: 'auto', 'aria-label': t('להדביק קישור לפלייליסט') });
  const close = () => {
    isPasting = false;
    drawPlaylists();
  };
  input.addEventListener('input', () => {
    const id = playlistIn(input.value);
    if (id) importPlaylist(id);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
    if (event.key !== 'Enter') return;
    const id = playlistIn(input.value);
    if (id) importPlaylist(id);
    else if (input.value.trim()) toast(t('זה לא נראה כמו קישור לפלייליסט'));
  });
  input.addEventListener('blur', () => setTimeout(() => isPasting && !input.value && input.isConnected && close(), 150));
  setTimeout(() => input.focus());
  // A link that was copied already only waits for Enter.
  navigator.clipboard.readText().then((text) => {
    if (!input.value && playlistIn(text)) input.value = text.trim();
    input.select();
  }, () => {});
  return input;
}
function note() {
  const holder = h('span', {});
  holder.selahHtml = drawing('<path d="M9.500 17.500V6l9-2v11.500" /><circle cx="7" cy="17.500" r="2.500" /><circle cx="16" cy="15.500" r="2.500" />');
  return holder.firstChild;
}
function playlistPart() {
  const add = h('button', { type: 'button', className: 'import' });
  add.selahHtml = `${drawing('<path d="M12 5v14M5 12h14" />')}`;
  add.append(t('ייבוא'));
  add.title = t('ייבוא מ־YouTube');
  add.addEventListener('click', () => {
    isPasting = true;
    showLibrary(true);
  });
  const make = h('button', { type: 'button', className: 'import make' });
  make.selahHtml = drawing('<path d="M12 5v14M5 12h14" />');
  make.append(t('פלייליסט חדש'));
  make.addEventListener('click', () => openMaker());
  const row = (list) => {
    const first = list.id === DISLIKED ? null : list.songs?.[0]?.id ?? list.cover;
    const count = list.songs?.length ?? list.count;
    const button = h('button', { type: 'button', 'aria-pressed': list.id === shownList },
      isOwn(list) ? picturesOf(list) : h('i', {}, first ? h('img', { alt: '', draggable: false, loading: 'lazy', src: `https://i.ytimg.com/vi/${first}/mqdefault.jpg` }) : list.id === DISLIKED ? document.querySelector('[data-do=dislike] svg').cloneNode(true) : note()),
      h('b', { dir: 'auto' }, nameOf(list)), h('small', {}, coming.has(list.id) ? '…' : count === undefined ? '' : count.toLocaleString('en')));
    button.addEventListener('click', () => {
      shownList = list.id;
      showLibrary();
    });
    return h('li', {}, button);
  };
  // The listener's own ones by their categories, and then all the others
  const own = ownLists();
  const others = [...playlists.filter((list) => !isOwn(list)), dislikedList()].filter(Boolean);
  const title = (text) => h('li', { className: 'part' }, text);
  const names = [...new Set(own.map(({ category }) => category ?? ''))].sort((a, b) => !a - !b);
  const rows = [
    ...names.flatMap((name) => [...(name || names.length > 1 ? [title(name ? categoryName(name) : t('בלי קטגוריה'))] : []), ...own.filter(({ category }) => (category ?? '') === name).map(row)]),
    ...(own.length && others.length ? [title(t('עוד'))] : []),
    ...others.map(row),
  ];
  return h('section', { id: 'mine' }, h('header', {}, h('h2', {}, t('הפלייליסטים שלי')), ...(isPasting ? [pasteField()] : [h('div', { className: 'ways' }, make, add)])), h('ul', {}, ...rows));
}
document.addEventListener('paste', (event) => {
  if (event.target.closest?.('input')) return;
  const id = playlistIn(event.clipboardData.getData('text'));
  if (id) importPlaylist(id);
});

;
// Playlists that the listener makes here, each with a name and a category. They stand among
// the other playlists, and are kept only on this computer.

const CATEGORIES = ['אימון', 'נסיעה', 'רגוע', 'מסיבה', 'ריכוז', 'אהבה'];
const isOwn = (list) => list?.from === 'mine';
const ownLists = () => playlists.filter(isOwn);
const isKept = (list, song) => list.songs.some(({ id }) => id === song.id);
// The ready categories are written in the language of the room; the others as they were typed.
const categoryName = (category) => (CATEGORIES.includes(category) ? t(category) : category);
const categories = () => [...new Set([...CATEGORIES, ...ownLists().map(({ category }) => category).filter(Boolean)])];

function saveOwn() {
  const isSaved = keepPlaylists();
  drawPlaylists();
  return isSaved;
}
function changeSongs(list, songs) {
  list.songs = songs;
  list.at = Date.now();
  return saveOwn();
}
function keepSong(list, song) {
  if (isKept(list, song)) return;
  const before = list.songs;
  if (!changeSongs(list, [...before, slim(song)])) return changeSongs(list, before);
  toast(t('נוסף ל״{0}״: {1}', nameOf(list), names(song).track), t('ביטול'), () => changeSongs(list, list.songs.filter(({ id }) => id !== song.id)));
}
function dropSong(song) {
  const list = playlistOf(shownList);
  if (!isOwn(list)) return;
  const place = list.songs.findIndex(({ id }) => id === song.id);
  changeSongs(list, list.songs.filter(({ id }) => id !== song.id));
  toast(t('הוסר מ״{0}״: {1}', nameOf(list), names(song).track), t('ביטול'), () => {
    const others = list.songs.filter(({ id }) => id !== song.id);
    changeSongs(list, [...others.slice(0, place), slim(song), ...others.slice(place)]);
  });
}
// After a song was dragged. The rows under the list are only suggestions.
function takeOwnOrder(rows) {
  const list = playlistOf(shownList);
  if (!isOwn(list)) return;
  const songs = new Map(list.songs.map((song) => [song.id, song]));
  const ordered = [...rows.children].map(({ dataset }) => songs.get(dataset.id)).filter(Boolean);
  changeSongs(list, [...new Set([...ordered, ...list.songs])]);
}

// --- A small window over the room: to make a list, and to choose one ---

let sheetFrom = null; // what had the keyboard before
const isSheetOpen = () => !byId('sheet').hidden;
function openSheet(title, ...parts) {
  if (!isSheetOpen()) sheetFrom = document.activeElement;
  byId('sheet').replaceChildren(h('div', { className: 'paper' }, h('h2', {}, title), ...parts));
  byId('sheet').onclick = ({ target }) => target === byId('sheet') && closeSheet();
  byId('sheet').hidden = false;
}
function closeSheet() {
  byId('sheet').hidden = true;
  byId('sheet').replaceChildren();
  if (sheetFrom?.isConnected && sheetFrom !== document.body) sheetFrom.focus();
  sheetFrom = null;
}
const wordButton = (label, run, className = '') => {
  const button = h('button', { type: 'button', className }, label);
  button.addEventListener('click', run);
  return button;
};

// A new playlist, or another name and category for one that is there
function openMaker({ list, song } = {}) {
  let category = list?.category ?? '';
  const input = h('input', { type: 'text', maxLength: 60, autocomplete: 'off', spellcheck: false, dir: 'auto', placeholder: t('שם הפלייליסט'), 'aria-label': t('שם הפלייליסט'), value: list?.name ?? '' });
  const other = h('input', { type: 'text', maxLength: 24, autocomplete: 'off', spellcheck: false, dir: 'auto', className: 'other', placeholder: t('קטגוריה אחרת'), 'aria-label': t('קטגוריה אחרת') });
  const chips = h('div', { className: 'chips', role: 'group', 'aria-label': t('קטגוריה') });
  const draw = () => chips.replaceChildren(...categories().map((name) => {
    const chip = wordButton(categoryName(name), () => {
      category = category === name ? '' : name;
      other.value = '';
      mark();
    });
    chip.dataset.name = name;
    return chip;
  }), other);
  const mark = () => {
    for (const chip of chips.querySelectorAll('button')) chip.setAttribute('aria-pressed', !other.value.trim() && chip.dataset.name === category);
  };
  const finish = () => {
    const chosen = other.value.trim() || category;
    const name = input.value.trim() || (chosen ? categoryName(chosen) : t('הפלייליסט שלי'));
    closeSheet();
    if (list) {
      Object.assign(list, { name, category: chosen });
      return saveOwn();
    }
    const made = { id: `mine-${Date.now().toString(36)}`, name, category: chosen, from: 'mine', songs: song ? [slim(song)] : [], at: Date.now() };
    playlists = [made, ...playlists];
    if (!saveOwn()) return playlists.shift();
    if (!song) return openPlaylist(made.id);
    toast(t('נוסף ל״{0}״: {1}', name, names(song).track), t('לפתוח'), () => openPlaylist(made.id));
  };
  for (const field of [input, other]) {
    field.addEventListener('keydown', (event) => event.key === 'Enter' && finish());
    field.addEventListener('input', mark);
  }
  draw();
  mark();
  openSheet(t(list ? 'עריכת פלייליסט' : 'פלייליסט חדש'), ...(song ? [songLine(song)] : []), input, h('h3', {}, t('קטגוריה')), chips,
    h('div', { className: 'ends' }, wordButton(t('לא עכשיו'), closeSheet), wordButton(t(list ? 'לשמור' : 'ליצור'), finish, 'main')));
  setTimeout(() => {
    input.focus();
    input.select();
  });
}
const songLine = (song) => h('div', { className: 'song' }, smallCover(song.id), songText(names(song)));

// In which of the lists a song is. Pressing one puts it in, or takes it out.
function openKeeper(song) {
  if (!song) return;
  if (!ownLists().length) return openMaker({ song });
  const rows = ownLists().map((list) => {
    const button = h('button', { type: 'button' }, picturesOf(list), h('b', { dir: 'auto' }, nameOf(list)), h('small', {}, categoryName(list.category ?? '')), h('i', { className: 'check' }));
    button.lastChild.selahHtml = drawing('<path d="m5 12.500 4.500 4.500L19 7.500" />');
    const mark = () => button.setAttribute('aria-pressed', isKept(list, song));
    button.addEventListener('click', () => {
      changeSongs(list, isKept(list, song) ? list.songs.filter(({ id }) => id !== song.id) : [...list.songs, slim(song)]);
      mark();
    });
    mark();
    return h('li', {}, button);
  });
  const add = wordButton('', () => openMaker({ song }), 'new');
  add.selahHtml = drawing('<path d="M12 5v14M5 12h14" />');
  add.append(t('פלייליסט חדש'));
  openSheet(t('הוספה לפלייליסט'), songLine(song), h('ul', {}, ...rows), h('div', { className: 'ends' }, add, wordButton(t('סיום'), closeSheet, 'main')));
}
// The first four songs, as the cover
function picturesOf(list) {
  const ids = list.songs.slice(0, 4).map(({ id }) => id);
  const holder = h('i', { className: ids.length === 4 ? 'four' : '' });
  if (!ids.length) holder.append(note());
  else holder.append(...(ids.length === 4 ? ids : ids.slice(0, 1)).map(smallCover));
  return holder;
}

// --- What would go well with a playlist ---

const SUGGESTED = 6;
const FITTING = { אימון: 'workout', מסיבה: 'party', רגוע: 'calm', ריכוז: 'calm' }; // rows of the home
const pools = new Map(); // id of the list -> songs, the best first
let poolWait = null; // { id, left, lists }
function suggestionsFor(list) {
  if (!pools.has(list.id)) {
    pools.set(list.id, []);
    askForPool(list);
  }
  const known = list.songs.map(signsOf);
  const perArtist = {};
  return wanted(pools.get(list.id)).filter((song) => {
    const signs = signsOf(song);
    if (isKept(list, song) || known.some((other) => isSameSong(signs, other))) return false;
    const { artist } = names(song);
    perArtist[artist] = (perArtist[artist] ?? 0) + 1;
    return perArtist[artist] < 3 && known.push(signs);
  }).slice(0, SUGGESTED);
}
function askForPool(list) {
  const from = shuffled(list.songs).slice(0, 3);
  if (!from.length) {
    // Nothing is in it yet: what is loved most, and songs of its category
    const heard = [...saved.recent].filter(({ id }) => saved.heard[id] > 1);
    const loved = shuffled([...new Map([...saved.liked, ...heard].map((song) => [song.id, song])).values()]);
    pools.set(list.id, mixOf([kept[FITTING[list.category]]?.songs ?? [], loved, saved.ideas.songs]));
    return;
  }
  poolWait = { id: list.id, left: from.length, lists: [] };
  const asked = poolWait;
  for (const { id } of from) order('mix', { id, purpose: 'fit' });
  setTimeout(() => poolWait === asked && finishPool(), 9000);
}
const mixOf = (lists) => {
  const mixed = [];
  for (let i = 0; i < 30; i++) for (const list of lists) if (list[i]) mixed.push(list[i]);
  return [...new Map(mixed.filter(({ length }) => length < 900).map((song) => [song.id, song])).values()];
};
function takeFitting(songs) {
  if (!poolWait) return;
  poolWait.lists.push(songs ?? []);
  if (!--poolWait.left) finishPool();
}
function finishPool() {
  const { id, lists } = poolWait;
  poolWait = null;
  const more = mixOf(lists);
  if (more.length) pools.set(id, more);
  drawPlaylists(id);
}
function suggestionRows(list) {
  const songs = suggestionsFor(list);
  // The first songs change what fits, and so does every fifth one.
  if (!songs.length) return [];
  const again = h('button', { type: 'button', className: 'again', title: t('הצעות אחרות'), 'aria-label': t('הצעות אחרות') });
  again.selahHtml = drawing('<path d="M19.500 12a7.500 7.500 0 1 1-2.200-5.300L19.500 9M19.500 4.500V9H15" />');
  again.addEventListener('click', () => {
    if (!list.songs.length) pools.delete(list.id);
    else {
      const seen = new Set(songs.map(({ id }) => id));
      const rest = pools.get(list.id).filter(({ id }) => !seen.has(id));
      pools.set(list.id, rest);
      if (rest.length < SUGGESTED * 2) askForPool(list);
    }
    drawPlaylists(list.id);
  });
  return [
    h('li', { className: 'title', 'data-part': 'fitting' }, t('מתאים לפלייליסט הזה'), again),
    ...songs.map((song) => {
      const row = h('li', { 'data-id': song.id, className: 'fitting' }, smallCover(song.id), songText(names(song)), extras(song, ['take']), h('span', {}, clock(song.length)));
      row.addEventListener('click', () => {
        if (song.id !== current()?.id) playNow(song); // to hear it before it is chosen
        else toggle();
      });
      return row;
    }),
  ];
}
function takeSuggestion(song) {
  const list = playlistOf(shownList);
  if (!isOwn(list)) return;
  keepSong(list, song);
  if (list.songs.length === 1 || list.songs.length % 5 === 0) askForPool(list);
}

;
// Songs the listener doesn't want to be offered again. Kept only here, and nothing is sent.
// They can still be searched for and played on purpose.

const TIRED = 3; // so many songs of one artist, and the artist is offered less
let badSigns = null; // of all of them; made again when the list changes
const artistOf = (song) => plainText(names(song).artist);
const signsOfDisliked = () => (badSigns ??= saved.disliked.map(signsOf));
const isDisliked = (song) => Boolean(song) && saved.disliked.some(({ id }) => id === song.id);
// The same song in another video too: the clip, the words, a concert
function isUnwanted(song) {
  if (isDisliked(song)) return true;
  const signs = signsOf(song);
  return signsOfDisliked().some((other) => isSameSong(signs, other));
}
function isTiredOf(artist) {
  const count = (songs) => songs.filter((song) => artistOf(song) === artist).length;
  const bad = count(saved.disliked);
  return bad >= TIRED && bad > count(saved.liked);
}
// What may be offered. Of an artist one is tired of, only one song in each list.
function wanted(songs) {
  if (!saved.disliked.length) return songs;
  const seen = new Set();
  const tired = new Map();
  return songs.filter((song) => {
    if (isUnwanted(song)) return false;
    const artist = artistOf(song);
    if (!tired.has(artist)) tired.set(artist, isTiredOf(artist));
    return !tired.get(artist) || (!seen.has(artist) && seen.add(artist));
  });
}
function saveDisliked(disliked, changes = {}) {
  badSigns = null;
  save({ disliked: disliked.slice(0, 500), ...changes });
  showLike();
}

function dislike() {
  const song = slim(current());
  if (isDisliked(song)) return restoreSong(song);
  const before = { disliked: saved.disliked, liked: saved.liked, queue: [...queue], index, time: state.time };
  const { track, artist } = names(song);
  const wasTired = isTiredOf(artistOf(song));
  saveDisliked([song, ...saved.disliked], { liked: saved.liked.filter(({ id }) => id !== song.id), places: saved.places.filter(({ id }) => id !== song.id) });

  // What was asked for by hand stays, whatever it is.
  const next = upcoming();
  const fine = new Set(wanted(next.filter((one) => !isMine(one))));
  queue = [...queue.slice(0, index + 1), ...next.filter((one) => isMine(one) || fine.has(one))];
  for (const card of document.querySelectorAll('#rows .card')) if (card.song && isUnwanted(card.song)) card.remove();
  if (origin.view === 'search' && isIdeas()) origin.isOld = true;
  if (queue[index + 1]) playAt(index + 1);
  else {
    queueChanged();
    if (state.isPlaying) toggle();
  }
  const text = !wasTired && isTiredOf(artistOf(song)) ? t('נציע פחות שירים של {0}', artist) : t('לא נציע יותר את {0}', track);
  toast(text, t('ביטול'), () => {
    saveDisliked(before.disliked, { liked: before.liked });
    ({ queue } = before);
    playAt(before.index, before.time);
  }, 8000);
}
function restoreSong(song) {
  const before = saved.disliked;
  saveDisliked(before.filter(({ id }) => id !== song.id));
  toast(t('{0} חזר להמלצות', names(song).track), t('ביטול'), () => {
    saveDisliked(before);
    drawPlaylists();
  });
  drawPlaylists();
}

// Their list stands among the playlists, once there is something in it.
const DISLIKED = 'disliked';
const dislikedList = () => (saved.disliked.length ? { id: DISLIKED, name: t('לא אהבתי'), songs: saved.disliked, at: Date.now() } : undefined);

;
// The home of the room: everything there is to play, in rows. One large picture shows the
// song that is pointed at.

const HOUR = 60 * 60_000;
const LONG = 8 * 60; // from here on, a video is something to go on with later
const ROWS = [
  { key: 'continue', title: () => t('להמשיך מאיפה שעצרת'), songs: unfinished, least: 1 },
  { key: 'you', title: () => t('בשבילך'), songs: () => (saved.ideas.key ? wanted(saved.ideas.songs) : []) },
  { key: 'hot', title: () => t('חם בישראל עכשיו'), ask: { kind: 'list', id: 'VLPL4fGSI1pDJn40HnUeplGxSQCiEo6X49co' }, hours: 8 },
  { key: 'new', title: () => t('חדש מהאמנים שלך'), ask: askForNew, hours: 20 },
  { key: 'because', title: () => t('כי שמעת את {0}', names(lastHeard()).track), ask: () => lastHeard() && { kind: 'mix', id: lastHeard().id }, hours: 48 },
  { key: 'forgotten', title: () => t('אהבת, ומזמן לא שמעת'), songs: forgotten },
  { key: 'mizrahi', genre: 'מזרחית', ask: { kind: 'mix', id: ['2epkZXzWpGU', 'kJSfgWW0wdc'] } },
  { key: 'rap', genre: 'ראפ ישראלי', ask: { kind: 'mix', id: ['eDfcyn5jLII', 'yUr_PlWs0RA', 'nFjDqwtXdKw'] } },
  { key: 'pop', genre: 'פופ', ask: { kind: 'clips', id: 'ggMPOg1uX1BmNzc2V2p0YXJ5' } },
  { key: 'calm', genre: 'ישראלי רגוע', ask: { kind: 'mix', id: ['z27MZP_4P_U', 'K1qMN8qiCbQ', 'nI8n20UpaBY'] } },
  { key: 'rock', genre: 'רוק', ask: { kind: 'clips', id: 'ggMPOg1uXzJKTm5jUEZ5Uzlu' } },
  { key: 'hiphop', genre: 'היפ הופ', ask: { kind: 'clips', id: 'ggMPOg1uX2E4aVJuU05GOVQ0' } },
  { key: 'dance', genre: 'דאנס', ask: { kind: 'list', id: 'VLRDCLAK5uy_nfs_t4FUu00E5ED6lveEBBX1VMYe1mFjk' } },
  { key: 'soul', genre: 'R&B וסול', ask: { kind: 'clips', id: 'ggMPOg1uX2JxQ2hxc2J5UFhR' } },
  { key: 'latin', genre: 'לטיני', ask: { kind: 'clips', id: 'ggMPOg1uX29wWTRjMHV1dWN5' } },
  { key: 'kpop', genre: 'קיי־פופ', ask: { kind: 'clips', id: 'ggMPOg1uX0JrbjBDOFFPSzJW' } },
  { key: 'party', genre: 'מסיבה', ask: { kind: 'mood', id: 'ggMPOg1uX2w1aW1CRDFTSUNo' } },
  { key: 'workout', genre: 'אימון', ask: { kind: 'mood', id: 'ggMPOg1uXzIxYkNac21YZ2Z0' } },
  { key: 'decade', genre: 'ישראלי של פעם', ask: { kind: 'list', id: 'VLRDCLAK5uy_mH-UJRfzXBya2gaq6Gm467GcPcFqcGQfU' } },
];
const titleOf = (row) => (row.genre ? t(row.genre) : row.title());

// --- Rows that are known here ---

// Where each long video was left. Songs always start from the beginning.
function rememberPlace() {
  const { time, length } = state;
  const song = current();
  if (length < LONG || !state.isReady) return;
  const others = saved.places.filter(({ id }) => id !== song.id);
  const isOver = time > length - Math.max(30, length * 0.03);
  save({ places: time < 30 || isOver ? others : [{ ...slim(song), length, time }, ...others].slice(0, 20) });
}
const placeOf = (id) => saved.places.find((place) => place.id === id)?.time ?? 0;
const isResting = () => !isStarted || classList.contains('undocked'); // nothing plays, and nothing is seen
function unfinished() {
  const last = isResting() && current() && { ...slim(current()), time: saved.time };
  return [...(last ? [last] : []), ...saved.places.filter(({ id }) => id !== current()?.id)];
}
function forgotten() {
  const lately = new Set(saved.recent.slice(0, 25).map(({ id }) => id));
  const songs = saved.liked.filter(({ id }) => !lately.has(id));
  return songs.length < 4 ? [] : songs.reverse();
}
const lastHeard = () => saved.recent.find((song) => saved.heard[song.id] && song.length < LONG && !isUnwanted(song));
function askForNew() {
  const artists = [...new Set([...seeds(), ...wanted(saved.recent.slice(0, 12))].filter((song) => !isTiredOf(artistOf(song))).map((song) => names(song).artist))].slice(0, 5);
  return artists.length ? { kind: 'new', artists } : null;
}

// --- Rows that YouTube has ---

const kept = JSON.parse(localStorage.getItem('home') ?? '{}'); // row -> { at, about, songs }
const askedRows = new Map(); // row -> when
function askForRow(row) {
  const ask = typeof row.ask === 'function' ? row.ask() : row.ask;
  if (!ask) return fillRow(row, []);
  if (Date.now() - (askedRows.get(row.key) ?? 0) < 20_000) return;
  askedRows.set(row.key, Date.now());
  const day = Math.floor(Date.now() / (24 * HOUR));
  order('row', { key: row.key, ...ask, id: Array.isArray(ask.id) ? ask.id[day % ask.id.length] : ask.id });
}
// What a row is about: when that changes, the old songs don't fit any more.
const aboutOf = ({ key }) => (key === 'because' ? lastHeard()?.id : '') ?? '';
function takeRow({ key, songs }) {
  const row = ROWS.find((one) => one.key === key);
  askedRows.delete(key);
  if (songs) {
    const good = songs.filter(({ id, title, length }) => id && title && length > 75 && length < 900);
    // Not the same first songs every day
    const from = row.genre && good.length > 30 ? (Math.floor(Date.now() / (24 * HOUR)) * 11) % good.length : 0;
    kept[key] = { at: Date.now(), about: aboutOf(row), songs: [...good.slice(from), ...good.slice(0, from)].slice(0, 30).map(slim) };
    localStorage.setItem('home', JSON.stringify(kept));
  }
  const place = rowPlace(key);
  if (place?.classList.contains('empty-row')) songs ? fillRow(row, kept[key].songs) : place.classList.add('failed');
  showOffline();
}
const rowPlace = (key) => document.querySelector(`#rows section[data-key="${key}"]`);
function showOffline() {
  const isAlone = !byId('rows').querySelector('.card') && Boolean(byId('rows').querySelector('.failed'));
  classList.toggle('nothing', isAlone);
}

// --- Showing them ---

// Never two rows in one frame
const near = [];
function makeNext() {
  makeRow(ROWS.find(({ key }) => key === near[0]));
  near.shift();
  if (near.length) requestAnimationFrame(makeNext);
}
// A row is made only when it comes near, so the home opens at once and scrolls lightly.
const seen = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    seen.unobserve(target);
    near.push(target.dataset.key);
    if (near.length === 1) requestAnimationFrame(makeNext);
  }
}, { rootMargin: '700px 0px' });

function showHome() {
  seen.disconnect();
  classList.remove('nothing');
  pointed = { row: 0, card: 0 };
  byId('rows').scrollTop = 0;
  byId('rows').replaceChildren(...ROWS.map((row) => h('section', { 'data-key': row.key, className: 'empty-row' })));
  rowPlace('mizrahi').before(genres());
  let made = 0;
  for (const row of ROWS) {
    if (row.songs ? row.songs().length < (row.least ?? 4) : row.key === 'because' && !lastHeard()) {
      rowPlace(row.key).remove();
      continue;
    }
    rowPlace(row.key).append(h('h2', {}, titleOf(row)), h('ul'));
    if (made++ < 3) makeRow(row);
    else seen.observe(rowPlace(row.key));
  }
  point(0, 0, true);
  askForIdeas();
}
function makeRow(row) {
  if (row.songs) return fillRow(row, row.songs());
  const { at = 0, about = '', songs = [] } = kept[row.key] ?? {};
  const fits = songs.length > 0 && about === aboutOf(row);
  if (fits) fillRow(row, songs);
  else rowPlace(row.key)?.querySelector('ul').replaceChildren(...Array.from({ length: 8 }, () => h('li', { className: 'ghost' }, h('i'))));
  // An old row is still shown. The new one is there the next time.
  if (!fits || Date.now() - at > (row.hours ?? 24) * HOUR) askForRow(row);
}
function genres() {
  const place = h('section', { className: 'genres' }, h('h2', {}, t('לפי ז׳אנר')));
  const list = h('div', {});
  for (const row of ROWS.filter(({ genre }) => genre)) {
    const button = h('button', { type: 'button' }, titleOf(row));
    button.addEventListener('click', () => {
      const to = rowPlace(row.key);
      if (to) byId('rows').scrollTo({ top: to.offsetTop - 10, behavior: 'smooth' });
    });
    list.append(button);
  }
  place.append(list);
  return place;
}

function fillRow(row, songs) {
  if (row.ask) songs = wanted(songs);
  const place = rowPlace(row.key);
  if (!place) return;
  if (songs.length < (row.least ?? 4)) return place.remove();
  // What another row shows already is not shown again, as long as enough is left.
  const shown = new Set([...document.querySelectorAll('#rows .card')].map(({ dataset }) => dataset.id));
  const others = songs.filter(({ id }) => !shown.has(id));
  const list = (row.ask && others.length > 7 ? others : songs).slice(0, 20);
  const strip = h('ul', {}, ...list.map((song, i) => card(row, song, i)));
  const playAll = h('button', { type: 'button', className: 'all', title: t('לנגן את כל השורה'), 'aria-label': t('לנגן את כל השורה') });
  playAll.selahHtml = drawing('<path class="solid" d="M8 5v14l11-7z" />');
  playAll.addEventListener('click', () => {
    playList(list);
    goTo('now');
  });
  place.classList.remove('empty-row', 'failed');
  place.replaceChildren(h('h2', {}, titleOf(row), ...(row.key === 'continue' ? [] : [playAll])), strip, turner(strip, -1), turner(strip, 1));
  const update = () => {
    const far = Math.abs(strip.scrollLeft);
    place.classList.toggle('has-before', far > 4);
    place.classList.toggle('has-after', far < strip.scrollWidth - strip.clientWidth - 4);
  };
  strip.addEventListener('scroll', update, { passive: true });
  requestAnimationFrame(update);
  if (!hero) point(0, 0, true);
}
function turner(strip, way) {
  const button = h('button', { type: 'button', className: way > 0 ? 'turn after' : 'turn before', 'aria-label': t(way > 0 ? 'עוד שירים' : 'חזרה בשורה'), tabIndex: -1 });
  button.selahHtml = drawing('<path d="M14.500 6l-6 6 6 6" />');
  button.addEventListener('click', () => strip.scrollBy({ left: strip.clientWidth * 0.8 * way * (isEnglish ? 1 : -1), behavior: 'smooth' }));
  return button;
}
function card(row, song, i) {
  const image = h('img', { crossOrigin: 'anonymous', alt: '', draggable: false, decoding: 'async', loading: i < 8 ? 'eager' : 'lazy', src: `https://i.ytimg.com/vi/${song.id}/mqdefault.jpg` });
  const element = h('li', { className: 'card', 'data-id': song.id }, h('i', {}, image), songText(names(song)));
  if (row.key === 'continue') {
    element.classList.add('half');
    element.append(h('em', { style: `--done: ${(song.time / song.length) * 100}%` }));
    if (timeLeft(song)) element.append(h('small', {}, timeLeft(song)));
  }
  element.song = song;
  element.addEventListener('pointerenter', ({ clientX, clientY }) => {
    clearTimeout(pointTimer);
    if (!element.querySelector('.extras')) element.append(extras(song, ['next', 'add', 'keep'])); // only where they are needed
    // The arrows move the rows under a mouse that stands still. That is not pointing.
    if (`${clientX},${clientY}` === mouseAtKey) return;
    mouseAtKey = '';
    // Not every card on the way, and none while the rows run under the mouse
    const wait = () => {
      const rest = 150 - (performance.now() - movedAt);
      if (rest > 0) pointTimer = setTimeout(wait, rest);
      else if (element.isConnected) pointTo(element);
    };
    pointTimer = setTimeout(wait, 110);
  });
  element.addEventListener('pointerleave', () => clearTimeout(pointTimer));
  element.addEventListener('click', () => playFromHome(song));
  return element;
}
function playFromHome(song) {
  if (isResting() && song.id === current()?.id) toggle();
  else playNow(song);
  goTo('now');
}

// The small window can be put anywhere. Near its own corner it goes back into it, and then
// the lists make room for it again.
let wasDockMoved = false; // the click at the end of a move is not a click
function placeDock() {
  const place = saved.dockPlace;
  classList.toggle('moved', Boolean(place));
  if (!place) return;
  document.body.style.setProperty('--dock-x', place.x);
  document.body.style.setProperty('--dock-y', place.y);
}
function canMoveDock() {
  const dock = byId('dock');
  placeDock();
  dock.addEventListener('pointerdown', (down) => {
    if (down.button || down.target.closest('.leave, .play, .next')) return;
    const from = dock.getBoundingClientRect();
    const before = saved.dockPlace;
    let isHeld = false;
    const move = ({ clientX, clientY }) => {
      if (!isHeld && Math.hypot(clientX - down.clientX, clientY - down.clientY) < 6) return;
      if (!isHeld) {
        isHeld = true;
        classList.add('carrying');
        know('dock');
      }
      const [wide, high] = [innerWidth - from.width - 48, innerHeight - from.height - 88];
      let x = Math.max(0, Math.min(1, (from.left + clientX - down.clientX - 24) / wide));
      let y = Math.max(0, Math.min(1, (innerHeight - from.bottom - (clientY - down.clientY) - 22) / high));
      // The edges pull a little.
      if (x * wide < 26) x = 0;
      if ((1 - x) * wide < 26) x = 1;
      if (y * high < 26) y = 0;
      if ((1 - y) * high < 26) y = 1;
      const isHome = y === 0 && x === (isEnglish ? 1 : 0);
      saved.dockPlace = isHome ? null : { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) };
      placeDock();
    };
    const drop = (event) => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', drop);
      document.removeEventListener('pointercancel', drop);
      if (!isHeld) return;
      classList.remove('carrying');
      if (event.type === 'pointercancel') saved.dockPlace = before;
      placeDock();
      save({});
      wasDockMoved = true;
      setTimeout(() => (wasDockMoved = false));
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', drop);
    document.addEventListener('pointercancel', drop);
  });
}

// The small window in the corner is closed: the song stops, and waits in the first row of the home.
function closeDock() {
  if (state.isPlaying) toggle();
  save({ time: state.time });
  classList.remove('leaving');
  classList.add('undocked');
  if (view === 'home' && byId('rows').scrollTop < 60) showHome();
}

// --- The one that is pointed at, by the mouse or by the arrows ---

let pointed = { row: 0, card: 0 };
let pointTimer;
let movedAt = 0; // when the rows were scrolled last
let mouse = '';
let mouseAtKey = ''; // where it stood when an arrow was pressed
document.addEventListener('pointermove', ({ clientX, clientY, target }) => {
  mouse = `${clientX},${clientY}`;
  if (!mouseAtKey || mouse === mouseAtKey) return;
  mouseAtKey = '';
  const card = target.closest?.('.card');
  if (card) pointTo(card);
});
window.addEventListener('online', () => classList.contains('nothing') && showHome());
let hero = null; // the song in the large picture
const cardRows = () => [...document.querySelectorAll('#rows section')].map((row) => [...row.querySelectorAll('.card')]).filter(({ length }) => length);
function pointTo(element) {
  const rows = cardRows();
  const row = rows.findIndex((cards) => cards.includes(element));
  pointed = { row, card: rows[row].indexOf(element) };
  for (const one of document.querySelectorAll('#rows .card.at')) one.classList.remove('at');
  element.classList.add('at');
  showHero(element.song, element.closest('section').querySelector('h2').firstChild.textContent);
}
function point(row, at, isQuiet) {
  const rows = cardRows();
  byId('hero').hidden = !rows.length;
  if (!rows.length) return (hero = null);
  row = Math.max(0, Math.min(rows.length - 1, row));
  const element = rows[row][Math.max(0, Math.min(rows[row].length - 1, at))];
  pointTo(element);
  if (isQuiet) return;
  // The row comes up to the picture, and the song into sight.
  byId('rows').scrollTo({ top: row ? element.closest('section').offsetTop - 8 : 0, behavior: 'smooth' });
  const strip = element.parentElement;
  const [mine, all] = [element.getBoundingClientRect(), strip.getBoundingClientRect()];
  const room = 70; // so the next one is seen too
  const by = mine.left < all.left + room ? mine.left - all.left - room : mine.right > all.right - room ? mine.right - all.right + room : 0;
  strip.scrollBy({ left: by, behavior: 'smooth' });
}
function homeKey(key) {
  mouseAtKey = mouse;
  clearTimeout(pointTimer);
  const next = isEnglish ? 'ArrowRight' : 'ArrowLeft';
  if (key === 'Enter') hero && playFromHome(hero);
  else if (key === 'ArrowDown') point(pointed.row + 1, 0);
  else if (key === 'ArrowUp') point(pointed.row - 1, 0);
  else point(pointed.row, pointed.card + (key === next ? 1 : -1));
}

const timeLeft = ({ time, length }) => (time && length >= LONG ? t('נשארו {0} דק׳', Math.max(1, Math.round((length - time) / 60))) : '');
function showHero(song, label) {
  const { track, artist } = names(song);
  byId('hero-label').textContent = [label, timeLeft(song)].filter(Boolean).join(' · ');
  byId('hero-play').lastChild.textContent = t(song.time ? 'להמשיך' : 'נגן');
  if (hero?.id === song.id) return (hero = song);
  hero = song;
  byId('hero-title').textContent = track;
  byId('hero-artist').textContent = artist;
  byId('hero-extras').replaceChildren(extras(song, ['next', 'add', 'keep']));
  const text = byId('hero-text');
  text.classList.remove('swap');
  void text.offsetWidth;
  text.classList.add('swap');
  const image = cover(song.id);
  image.addEventListener('load', () => {
    if (hero?.id !== song.id || image.naturalWidth <= 120) return;
    for (const old of byId('hero-picture').querySelectorAll('.on')) {
      old.classList.remove('on');
      setTimeout(() => old.remove(), 700);
    }
    byId('hero-picture').append(image);
    void image.offsetWidth;
    image.classList.add('on');
    classList.add('pictured');
  });
}

;
// In the search: what kind of thing is looked for, and the pages of artists and albums.

const KINDS = [['all', 'הכול'], ['songs', 'שירים'], ['clips', 'קליפים'], ['live', 'הופעות'], ['albums', 'אלבומים'], ['artists', 'אמנים']];
let kind = 'all';
let who = null; // the artist whose name was typed
let kindButtons = [];
function startPages() {
  kindButtons = KINDS.map(([name]) => {
    const button = h('button', { type: 'button', 'data-kind': name });
    button.addEventListener('click', () => setKind(name));
    return button;
  });
  byId('kinds').append(...kindButtons);
  setKind('all', true);
  byId('who').addEventListener('click', () => who && openPage(who));
  byId('page').addEventListener('scroll', ({ target }) => target.style.setProperty('--gone', Math.min(1, target.scrollTop / (innerHeight * 0.45))), { passive: true });
}

function setKind(name, isQuiet) {
  const isNew = kind !== name;
  kind = name;
  for (const [i, button] of kindButtons.entries()) {
    button.textContent = t(KINDS[i][1]);
    button.setAttribute('aria-pressed', button.dataset.kind === kind);
  }
  if (!isNew || isQuiet) return;
  ask(true);
}
function showWho(artist) {
  who = artist ?? null;
  const button = byId('who');
  button.hidden = !who;
  button.classList.remove('at');
  if (!who) return;
  button.replaceChildren(face(who), h('div', {}, h('b', { dir: 'auto' }, who.name), h('span', {}, inLine(t('אמן'), aboutOfPage(who)))), arrow());
}

const FORMS = { single: 'סינגל', ep: 'EP', album: 'אלבום' };
const aboutOfPage = ({ audience, form, about }) => inLine(audience && t('{0} מאזינים בחודש', audience), form && t(FORMS[form]), about);
// The pictures of artists are round, those of albums are square.
function face({ page, picture }) {
  const holder = h('i', { className: `face ${page}` });
  if (picture) holder.append(h('img', { alt: '', draggable: false, loading: 'lazy', referrerPolicy: 'no-referrer', src: picture }));
  return holder;
}
function arrow() {
  const sign = h('i', { className: 'sign go' });
  sign.selahHtml = drawing('<path d="M14.500 6l-6 6 6 6" />');
  return sign;
}
function pageRow(item) {
  return h('li', { role: 'option', className: 'to-page' }, face(item), h('div', {}, h('b', { dir: 'auto' }, item.name), h('span', {}, aboutOfPage(item))), h('span', {}));
}

// --- The page itself ---

const FRESH_PAGE = 20 * 60_000;
const keptPages = new Map(); // key -> { at, ...what is on it }
let pages = []; // the open one is the last; the others are the way back
const openedPage = () => pages.at(-1);
const keyOf = ({ page, id, params = '' }) => `${page} ${id} ${params} ${isEnglish}`;

function openPage(item) {
  if (openedPage()) openedPage().top = byId('page').scrollTop;
  pages.push({ ...item, key: keyOf(item) });
  byId('query').blur();
  if (view !== 'search') goTo('search', true);
  showPage();
}
function closePage() {
  pages.pop();
  if (pages.length) return showPage();
  showPage();
  showPicked();
}
function closePages() {
  if (!pages.length) return;
  pages = [];
  showPage();
}
function showPage() {
  const open = openedPage();
  byId('page').hidden = !open;
  byId('search').classList.toggle('paging', Boolean(open));
  if (!open) return byId('page').replaceChildren();
  const known = keptPages.get(open.key);
  drawPage(known);
  byId('page').scrollTop = open.top ?? 0;
  if (!known || Date.now() - known.at > FRESH_PAGE) askForPage(open);
}
function askForPage({ page, id, params, key, name }) {
  order('page', { page, id, params, key, name });
  setTimeout(() => openedPage()?.key === key && !keptPages.has(key) && takePage({ key, problem: true }), 15_000);
}
function takePage({ key, problem, ...about }) {
  const isEmpty = !['songs', 'clips', 'albums', 'singles', 'live'].some((name) => about[name]?.length);
  if (problem && keptPages.has(key)) return;
  if (!problem) {
    keptPages.delete(key);
    keptPages.set(key, { at: Date.now(), isEmpty, ...about });
    if (keptPages.size > 40) keptPages.delete(keptPages.keys().next().value);
  }
  if (openedPage()?.key !== key) return;
  const top = byId('page').scrollTop;
  drawPage(problem ? { problem } : keptPages.get(key));
  byId('page').scrollTop = top;
}

function roundButton(label, path, run, className = '') {
  const button = h('button', { type: 'button', className, title: t(label), 'aria-label': t(label) });
  button.selahHtml = drawing(path);
  button.addEventListener('click', run);
  return button;
}
function drawPage(about) {
  const open = openedPage();
  const { name = '', picture = '' } = { ...open, ...(about?.name ? { name: about.name } : {}) };
  const songs = about?.songs ?? [];
  const start = (list) => {
    playList(list);
    goTo('now');
  };
  const text = [aboutOfPage(about?.name ? about : open), open.page === 'album' && songs.length ? `${songCount(songs.length)} · ${t('{0} דק׳', Math.round(songs.reduce((sum, { length }) => sum + length, 0) / 60))}` : ''].filter(Boolean).join(' · ');
  const head = h('div', { className: 'head' },
    roundButton('חזרה', '<path d="M5 12h13.500M12.500 5.500 19 12l-6.500 6.500" />', closePage, 'leave'),
    ...(open.page === 'album' ? [face({ page: 'album', picture: about?.picture || picture })] : []),
    h('div', {},
      h('h1', { dir: 'auto' }, name),
      h('p', {}, text),
      ...(songs.length ? [h('div', { className: 'do' },
        roundButton('לנגן הכול', '<path class="solid" d="M8 5v14l11-7z" />', () => start(songs), 'main'),
        roundButton('לערבב', '<path d="M3 7h3.500c5.500 0 5.500 10 11 10H21M3 17h3.500c1.800 0 3-1 4-2.300M13.500 9.300c1-1.300 2.200-2.300 4-2.300H21M18.500 4.500 21 7l-2.500 2.500M18.500 14.500 21 17l-2.500 2.500" />', () => start(shuffled(songs)))
      )] : [])
    )
  );
  const parts = [];
  if (!about) parts.push(h('ul', { className: 'tracks waiting' }, ...Array.from({ length: 5 }, () => h('li', { className: 'ghost' }, h('i')))));
  else if (about.problem || about.isEmpty) parts.push(h('p', { id: 'hint' }, t(about.problem ? 'אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב' : 'לא מצאתי כאן שירים שאפשר לנגן')));
  else if (open.page === 'artist') parts.push(...artistParts(open, about));
  else if (open.page === 'grid') parts.push(h('div', { className: 'wall' }, ...about.albums.map((item) => {
    const element = tile(item);
    element.addEventListener('click', () => openPage(item));
    return element;
  })));
  else parts.push(tracks(songs, open.page === 'album'));
  const wide = open.page === 'artist' && about?.picture ? [h('img', { className: 'wide', alt: '', draggable: false, referrerPolicy: 'no-referrer', src: about.picture })] : [];
  byId('page').className = open.page;
  byId('page').replaceChildren(...wide, head, ...parts);
}

const FEW = 5;
function tracks(songs, isNumbered, shown = songs.length) {
  return h('ul', { className: `tracks${isNumbered ? ' numbered' : ''}` }, ...songs.slice(0, shown).map((song, i) => {
    const { track, artist } = names(song);
    const isPlaying = isStarted && song.id === current()?.id;
    const row = h('li', { 'data-id': song.id, className: isPlaying ? 'playing-now' : '' }, isNumbered ? h('em', {}, i + 1) : smallCover(song.id), songText({ track, artist }), extras(song, ['next', 'add', 'keep']), h('span', {}, clock(song.length)));
    row.addEventListener('click', () => {
      if (isPlaying && current()?.id === song.id) return goTo('now');
      playList(songs, i);
      goTo('now');
    });
    return row;
  }));
}
// A song with a picture, an album or an artist
function tile(item) {
  const isSong = !item.page;
  const { track, artist } = isSong ? names(item) : { track: item.name, artist: aboutOfPage(item) };
  const element = h('li', { className: `tile ${item.page ?? 'clip'}`, 'data-id': item.id }, isSong ? h('i', { className: 'face' }, smallCover(item.id)) : face(item), h('div', {}, h('b', { dir: 'auto' }, track), h('span', {}, isSong ? `${artist} · ${clock(item.length)}` : artist)));
  if (isSong) element.append(extras(item, ['next', 'add', 'keep']));
  return element;
}
function shelf(title, items, more, open) {
  if (!items?.length) return [];
  const list = h('ul', { className: 'strip' }, ...items.map((item, i) => {
    const element = tile(item);
    element.addEventListener('click', () => {
      if (item.page) return openPage(item);
      playList(items, i);
      goTo('now');
    });
    return element;
  }));
  const place = h('section', {}, heading(title, more && items.length >= 8 ? () => openPage({ ...more, name: `${open.name} · ${title}` }) : null), list, turner(list, -1), turner(list, 1));
  const update = () => {
    const far = Math.abs(list.scrollLeft);
    place.classList.toggle('has-before', far > 4);
    place.classList.toggle('has-after', far < list.scrollWidth - list.clientWidth - 4);
  };
  list.addEventListener('scroll', update, { passive: true });
  requestAnimationFrame(update);
  return [place];
}
function heading(title, run) {
  const all = h('button', { type: 'button', className: 'more' }, t('הכול'));
  all.addEventListener('click', () => run());
  return h('h2', {}, title, ...(run ? [all] : []));
}
function artistParts(open, { songs, clips, live, albums, singles, alike, more = {} }) {
  const name = { name: open.name };
  const popular = [];
  if (songs.length) {
    const place = h('section', {});
    const draw = (isAll) => place.replaceChildren(heading(t('הכי מושמעים'), !isAll && songs.length > FEW ? () => draw(true) : null), tracks(songs, false, isAll ? songs.length : FEW));
    draw(false);
    popular.push(place);
  }
  return [
    ...popular,
    ...shelf(t('קליפים'), clips, more.clips && { page: 'list', ...more.clips }, name),
    ...shelf(t('אלבומים'), albums, more.albums && { page: 'grid', ...more.albums }, name),
    ...shelf(t('סינגלים'), singles, more.singles && { page: 'grid', ...more.singles }, name),
    ...shelf(t('הופעות'), live, more.live && { page: 'list', ...more.live }, name),
    ...shelf(t('אולי גם יתאים לך'), alike, null, name),
  ];
}

;
// The words of a song come with the times of its album. A clip begins later, stops for a
// scene in the middle and goes on. Here the times are moved to where the words are really
// heard in this video.

const fitTimes = (() => {
  const FINALS = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
  const wordsOf = (text) =>
    text
      .normalize('NFD')
      .replace(/\p{M}|['’׳"״]/gu, '')
      .toLowerCase()
      .replace(/[ךםןףץ]/g, (letter) => FINALS[letter])
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);

  const STEP = 0.25; // seconds, between two shifts that are told apart
  const NEAR = 0.75; // a word is in its place when it was heard this near
  const CHANGE = 2.2; // lines that have to agree before another shift is believed

  // Every pair of the same word votes for the shift between its two times. Rare words say more.
  function shiftsOf(rows, places, count) {
    const votes = new Map();
    for (const { words } of rows) {
      for (const { word, time } of words) {
        for (const heard of places.get(word) ?? []) {
          const key = Math.round((heard - time) / STEP);
          votes.set(key, (votes.get(key) ?? 0) + 1 / count.get(word));
        }
      }
    }
    const sum = (key) => (votes.get(key) ?? 0) + (votes.get(key - 1) ?? 0) + (votes.get(key + 1) ?? 0);
    const best = [];
    for (const key of [...votes.keys()].sort((a, b) => sum(b) - sum(a))) {
      if (best.every((other) => Math.abs(other - key) > 2)) best.push(key);
      if (best.length === 24) break;
    }
    return best.map((key) => key * STEP);
  }

  const nearest = (times, time) => {
    let [low, high] = [0, times.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (times[middle] < time) low = middle + 1;
      else high = middle;
    }
    const [before, after] = [times[low - 1] ?? -Infinity, times[low] ?? Infinity];
    return time - before < after - time ? before : after;
  };
  const middleOf = (list) => list.sort((a, b) => a - b)[list.length >> 1];

  // lines: [{ time, words }] with the times of the album. sung: [{ time, words }], what was
  // heard in the video. Returns the lines in the times of the video, and which part of them
  // was found there (0 to 1).
  return (lines, sung) => {
    const none = { lines: [], share: 0 };
    const rows = lines.map(({ time, words }, i) => {
      const list = wordsOf(words);
      const pace = Math.min(0.3, Math.max(0.12, ((lines[i + 1]?.time ?? Infinity) - time) / (list.length + 1)));
      return { time, words: list.map((word, place) => ({ word, time: time + place * pace })) };
    });
    const places = new Map();
    for (const { time, words } of sung) {
      wordsOf(words).forEach((word, place) => places.set(word, [...(places.get(word) ?? []), time + place * 0.28]));
    }
    for (const times of places.values()) times.sort((a, b) => a - b);
    const count = new Map();
    for (const { words } of rows) for (const { word } of words) count.set(word, (count.get(word) ?? 0) + 1);
    for (const [word, times] of places) if (count.has(word)) count.set(word, Math.sqrt(count.get(word) * times.length));

    const shifts = shiftsOf(rows, places, count);
    if (!shifts.length) return none;
    // How much of each line is heard with each shift
    const heard = rows.map(({ words }) =>
      shifts.map((shift) => {
        let [found, all] = [0, 0];
        for (const { word, time } of words) {
          const weight = Math.min(4, word.length);
          all += weight;
          if (Math.abs(nearest(places.get(word) ?? [], time + shift) - time - shift) < NEAR) found += weight;
        }
        return all ? found / all : 0;
      }),
    );
    // The best way through the song. It is dear to change the shift, and time never goes back:
    // where a clip leaves out a verse, the lines of that verse are left out too.
    const scores = [heard[0]];
    const from = [shifts.map(() => null)];
    for (let i = 1; i < rows.length; i++) {
      from.push([]);
      scores.push(shifts.map((shift, k) => {
        let [best, value] = [[i - 1, k], scores[i - 1][k]];
        shifts.forEach((other, j) => {
          if (j === k) return;
          let last = i - 1;
          while (last > 0 && i - last < 40 && rows[last].time + other > rows[i].time + shift - 0.3) last--;
          if (rows[last].time + other > rows[i].time + shift - 0.3) return;
          if (scores[last][j] - CHANGE > value) [best, value] = [[last, j], scores[last][j] - CHANGE];
        });
        from[i].push(best);
        return value + heard[i][k];
      }));
    }
    const path = rows.map(() => null);
    for (let at = [rows.length - 1, scores.at(-1).indexOf(Math.max(...scores.at(-1)))]; at; at = from[at[0]][at[1]]) path[at[0]] = at[1];

    // The exact shift of each part: the middle of what its words say
    const exact = [];
    let changes = -1;
    for (let i = 0; i < rows.length; ) {
      let end = i + 1;
      while (end < rows.length && path[end] === path[i]) end++;
      if (path[i] === null) {
        for (; i < end; i++) exact.push(null);
        continue;
      }
      changes++;
      const shift = shifts[path[i]];
      const said = rows.slice(i, end).flatMap(({ words }) =>
        words.slice(0, 3).flatMap(({ word, time }) => {
          const by = nearest(places.get(word) ?? [], time + shift) - time;
          return Math.abs(by - shift) < NEAR ? [by] : [];
        }));
      const by = said.length > 3 ? middleOf(said) : shift;
      for (; i < end; i++) exact.push(by);
    }
    const isHeard = rows.map((_, i) => heard[i][path[i]] ?? 0);
    const real = rows.filter(({ words }) => words.length);
    const share = real.length ? isHeard.reduce((sum, part) => sum + (part >= 0.4 ? 1 : 0), 0) / real.length : 0;
    return {
      share: share - changes * 0.02, // the simplest story is mostly the true one
      lines: lines
        .map((line, i) => ({ ...line, time: Math.max(0, Math.round((line.time + (exact[i] ?? 0)) * 100) / 100), heard: isHeard[i] }))
        .filter((_, i) => exact[i] !== null)
        .sort((a, b) => a.time - b.time),
    };
  };
})();

if (typeof module !== 'undefined') module.exports = fitTimes;

;
// Subtitles over the video. The sentences are made in ../src/subtitles.js, and shown here by
// the exact clock of the video.

let subs = { id: '', cues: [] };
let subsHeard = null; // { id, heard, isWritten }: what the player answered
let subsAt = -1; // the one that is seen now
let subsLoop = 0;

function setSubs(on) {
  save({ subs: on });
  document.querySelector('[data-do=subs]').setAttribute('aria-pressed', on);
  if (on) findSubs(true);
  else hideSub();
}
let subsAsked = { id: '', byHand: false };
async function findSubs(byHand = false) {
  hideSub();
  const song = current();
  if (!saved.subs || !song) return;
  if (subs.id === song.id && subs.cues.length) return followSubs();
  if (subsAsked.id === song.id) return (subsAsked.byHand ||= byHand);
  subsAsked = { id: song.id, byHand };
  // The page knows about this video only once it plays.
  for (let i = 0; i < 80 && !(state.isReady && state.id === song.id); i++) {
    await pause(250);
    if (song.id !== current()?.id) return;
  }
  order('subtitles', { id: song.id });
}
function takeSubs({ id, written, heard, isFine }) {
  if (id !== current()?.id) return;
  const { byHand } = subsAsked;
  subsAsked = { id: '', byHand: false };
  const found = Subtitles.heardWords(heard);
  subsHeard = { id, words: found, written };
  subs = { id, cues: written ? Subtitles.fromWritten(written, found) : Subtitles.fromHeard(found) };
  takeLyricsForSubs();
  if (!subs.cues.length && byHand && words === 'untimed') toast(t('פתח את המילים ולחץ על השורה ששרים עכשיו'));
  else if (!subs.cues.length && byHand) toast(t(isFine ? 'אין כתוביות לסרטון הזה' : 'אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב'));
  followSubs();
}
// A machine doesn't understand singing well. When the words of the song are known, they are
// shown instead, at the moments the machine heard them.
function takeLyricsForSubs() {
  const { id, words: heard, written } = subsHeard ?? {};
  const song = current();
  if (id !== song?.id || (state.length || song.length) >= LONG || words !== 'timed') return;
  const times = lines.map(({ time, words: text }) => ({ time: time + shift(), words: text }));
  if (written && heard.length) return; // people wrote it, and a machine heard when
  // Who moved the words by hand trusts the ears more than the machine.
  subs = { id, cues: written ? Subtitles.fromWritten(Subtitles.closer(written, times)) : Subtitles.fromWritten(times, shift() ? [] : heard, 1.2) };
  subsAt = -1;
  followSubs();
}

// --- The clock: the player tells the time five times a second, with the moment it looked ---

function exactTime() {
  if (!state.isPlaying || !state.isReady || !state.at) return state.time;
  const since = (performance.timeOrigin + performance.now() - state.at) / 1000;
  return state.time + Math.min(0.6, Math.max(0, since)) * (state.rate || 1) - (state.delay || 0);
}
function hideSub() {
  cancelAnimationFrame(subsLoop);
  subsLoop = 0;
  subsAt = -1;
  byId('sub').hidden = true;
}
function followSubs() {
  if (subsLoop) return;
  const next = () => {
    if (!saved.subs || subs.id !== current()?.id || !subs.cues.length) return hideSub();
    subsLoop = requestAnimationFrame(next);
    showSub(exactTime() + 0.03); // the moment the picture reaches the eye
  };
  next();
}
function showSub(time) {
  if (holding) return; // the sentence in the hand stays as it is
  const { cues } = subs;
  // Mostly it is still the same one, or the next.
  let at = subsAt >= 0 && time >= cues[subsAt].start && time < (cues[subsAt + 1]?.start ?? Infinity) ? subsAt : cues.findLastIndex(({ start }) => start <= time);
  if (at >= 0 && time >= cues[at].end) at = -1;
  // Under the mouse the last one waits for the next, so it can be taken hold of.
  if (at < 0 && !byId('sub').hidden && !classList.contains('quiet') && byId('sub').matches(':hover')) return;
  if (at !== subsAt) {
    subsAt = at;
    const words = at < 0 ? [] : cues[at].words;
    const line = h('p', { dir: 'auto' }, ...words.flatMap(({ text }, i) => [i ? ' ' : '', h('span', {}, text)]));
    byId('sub').hidden = at < 0;
    if (at >= 0) byId('sub').firstChild.replaceWith(line);
  }
  if (at < 0) return;
  const spans = byId('sub').firstChild.children;
  cues[at].words.forEach((word, i) => {
    const isSaid = word.time <= time;
    if (spans[i].classList.contains('said') !== isSaid) spans[i].classList.toggle('said', isSaid);
  });
}

// --- Their place and size ---
// Dragged anywhere on the picture, and made larger or smaller from the corners or with the
// wheel. The place is kept as a part of the picture, so it is the same on every screen.

const SIZES = { min: 0.6, max: 2.4 };
const between = (low, value, high) => Math.min(high, Math.max(low, value));
let holding = false;

function placeSubs({ place, size } = {}) {
  const { style, classList: marks } = byId('sub');
  const { x, y } = place ?? { x: 0.5, y: 1 };
  marks.toggle('placed', Boolean(place));
  style.setProperty('--x', x);
  style.setProperty('--y', y);
  style.setProperty('--size', size ?? 1);
}
function canHoldSubs() {
  const box = byId('sub');
  let kept = { place: saved.subsPlace ?? null, size: saved.subsSize ?? 1 };
  const change = (changes) => placeSubs((kept = { ...kept, ...changes }));
  const keep = () => save({ subsPlace: kept.place, subsSize: kept.size });
  placeSubs(kept);

  box.addEventListener('pointerdown', (event) => {
    if (event.button || holding) return;
    const start = { x: event.clientX, y: event.clientY };
    const from = box.getBoundingClientRect();
    const area = byId('subs').getBoundingClientRect();
    const corner = event.target.closest('i');
    const { size, place } = kept;
    // While they grow, this point of them stays where it is.
    const still = { x: from.x + from.width / 2, y: from.y + from.height * (place?.y ?? 1) };
    // Their usual place catches them when they come near, and then they are as they were.
    const space = Math.max(1, area.height - from.height);
    const usual = 1 - (isBig() ? area.height * 0.06 : area.width * 0.028) / space;
    const far = ({ x, y }) => Math.hypot(x - still.x, y - still.y);

    const resize = (now) => {
      const next = between(SIZES.min, (size * far(now)) / Math.max(20, far(start)), SIZES.max);
      change({ size: Math.abs(next - 1) < 0.03 ? 1 : Number(next.toFixed(3)) });
    };
    const drag = (now) => {
      const middle = (still.x + now.x - start.x - area.x) / area.width;
      const isCentred = Math.abs(middle - 0.5) < 0.015;
      const x = isCentred ? 0.5 : between(0, middle, 1);
      const y = between(0, (from.y + now.y - start.y - area.y) / space, 1);
      const isUsual = isCentred && Math.abs(y - usual) < 0.02;
      classList.toggle('centred', isCentred);
      change({ place: isUsual ? null : { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) } });
    };
    const move = ({ clientX: x, clientY: y }) => {
      if (!holding) {
        if (Math.hypot(x - start.x, y - start.y) < 5) return;
        holding = true;
        classList.add('holding');
      }
      (corner ? resize : drag)({ x, y });
    };
    const drop = ({ type }) => {
      box.removeEventListener('pointermove', move);
      box.removeEventListener('pointerup', drop);
      box.removeEventListener('lostpointercapture', drop);
      if (!holding) return type === 'pointerup' && !corner && clickScreen(); // the video is under them
      holding = false;
      classList.remove('holding', 'centred');
      keep();
      rest();
    };
    box.setPointerCapture(event.pointerId);
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', drop);
    box.addEventListener('lostpointercapture', drop);
  });
  box.addEventListener('wheel', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.ctrlKey || holding) return;
    change({ size: Number(between(SIZES.min, kept.size - Math.sign(event.deltaY) * 0.05, SIZES.max).toFixed(2)) });
    keep();
  }, { passive: false });
}

;
// Is everything working? Three lights in the settings, and a dot on their button when
// something is wrong. Green is shown only for what was really checked.

const MINUTE = 60_000;

// --- What is known ---

const ads = { result: '', at: 0, isChecking: false, passedIn: '' }; // passedIn: the song an ad got into
const link = { ms: null, failures: 0, askedAt: 0 }; // the connection to YouTube
let hasDevices = false; // whether the sound devices were read already

function adsStatus() {
  if (ads.isChecking) return { level: 'busy', text: 'בודק…' };
  if (ads.passedIn && ads.result === 'works') {
    return { level: 'warn', text: 'עברה פרסומת', help: 'פרסומת אחת עברה, והושתקה. נבדק שוב, והחסימה עובדת' };
  }
  if (ads.passedIn) {
    return { level: 'bad', text: 'פרסומת עברה', help: 'YouTube כנראה השתנה. אפשר לחפש שיטה אחרת', action: check, label: 'לתקן' };
  }
  if (ads.result === 'backup') {
    return { level: 'warn', text: 'מצב גיבוי', help: 'אין פרסומות, אבל חלק מהשירים יחכו כמה שניות', action: check, label: 'לנסות שוב' };
  }
  if (ads.result === 'works') return { level: 'ok', text: 'עובדת', note: ago(ads.at) };
  if (ads.result === 'failed') return { level: 'unknown', text: 'לא הצלחתי לבדוק' };
  return { level: 'unknown', text: 'עוד לא נבדק', note: t('כשיתנגן שיר') };
}

function linkStatus() {
  if (!navigator.onLine || link.failures > 1) {
    return { level: 'bad', text: 'אין חיבור', help: 'בדוק את האינטרנט. האפליקציה תמשיך לבד כשהוא יחזור', action: ping, label: 'לנסות שוב' };
  }
  if (link.ms === null) return { level: 'busy', text: 'בודק…' };
  if (link.ms > 1500) return { level: 'warn', text: 'איטי', help: 'החיבור ל־YouTube איטי, ושירים עלולים להיפתח לאט', action: ping, label: 'לבדוק שוב' };
  return { level: 'ok', text: 'מחובר', note: `${link.ms} ms` };
}

function cardStatus() {
  if (!hasDevices) return { level: 'busy', text: 'בודק…' };
  const choose = { action: () => actions.otherDevice(), label: 'לבחור אחר' };
  if (!devices.names.length) return { level: 'bad', text: 'לא נמצא', help: 'Windows לא מוצא שום כרטיס קול. בדוק את החיבור' };
  if (saved.device && !devices.names.includes(saved.device)) {
    return { level: 'warn', text: 'מנותק', note: shortName(saved.device), help: 'כרטיס הקול שבחרת לא מחובר. השיר מחכה לו', ...choose };
  }
  if (state.isLost) return { level: 'bad', text: 'אין סאונד', help: 'כרטיס הקול לא עונה. מנסה לפתוח אותו שוב', ...choose };
  return { level: 'ok', text: 'מחובר', note: shortName(saved.device || devices.usual) };
}

function ago(at) {
  const minutes = Math.floor((Date.now() - at) / MINUTE);
  return minutes < 1 ? t('נבדקה עכשיו') : t('לפני {0} דק׳', minutes);
}

// --- Checking ---

let checkTimer;
function check() {
  if (ads.isChecking || !isStarted || !state.isReady) return;
  ads.isChecking = true;
  order('check');
  clearTimeout(checkTimer);
  checkTimer = setTimeout(() => showChecked({ result: 'unknown' }), 40_000);
  showStatus();
}
function showChecked({ result }) {
  clearTimeout(checkTimer);
  ads.isChecking = false;
  if (result === 'fixed') ads.passedIn = '';
  ads.result = { works: 'works', fixed: 'works', backup: 'backup' }[result] ?? 'failed';
  ads.at = Date.now();
  showStatus();
}
function adPassed({ id }) {
  ads.passedIn = id;
  ads.result = '';
  showStatus();
  setTimeout(check, 3000); // the player looks for another way by itself; this tells how it went
}
// A song began to play, and no ad came before it.
function songStarted() {
  if (ads.passedIn === current().id) return;
  ads.passedIn = '';
  save({ stats: { ...saved.stats, songs: saved.stats.songs + 1 } });
  if (Date.now() - ads.at > 30 * MINUTE) setTimeout(check, 4000);
  showStatus();
}
function addSkipped(seconds) {
  save({ stats: { ...saved.stats, seconds: Math.max(0, saved.stats.seconds + seconds) } });
  showNumbers();
}

function ping() {
  const askedAt = (link.askedAt = Date.now());
  order('ping', { askedAt });
  setTimeout(() => link.askedAt === askedAt && pong({ askedAt, ms: null }), 6000); // no answer
}
function pong({ askedAt, ms }) {
  if (askedAt !== link.askedAt) return;
  link.askedAt = 0;
  link.failures = ms === null ? link.failures + 1 : 0;
  if (ms !== null) link.ms = ms;
  else if (link.failures === 1) setTimeout(ping, 1500); // once is not yet a problem
  showStatus();
}

// --- Showing ---

const LEVELS = ['ok', 'busy', 'unknown', 'warn', 'bad'];

function showStatus() {
  const all = { ads: adsStatus(), link: linkStatus(), card: cardStatus() };
  let worst = null;
  for (const [name, status] of Object.entries(all)) {
    const tile = byId(`status-${name}`);
    tile.dataset.level = status.level;
    // The color says it. The words are there for the mouse and for screen readers.
    const details = [t(status.text), status.note].filter(Boolean).join(', ');
    tile.title = details;
    tile.setAttribute('aria-description', details);
    if (!worst || LEVELS.indexOf(status.level) > LEVELS.indexOf(worst.level)) worst = status;
  }
  const isTrouble = worst.level === 'warn' || worst.level === 'bad';
  document.querySelector('[data-do=settings]').dataset.level = isTrouble ? worst.level : '';
  const trouble = byId('trouble');
  trouble.hidden = !isTrouble;
  if (!isTrouble) return;
  trouble.dataset.level = worst.level;
  trouble.firstElementChild.textContent = t(worst.help);
  const button = trouble.lastElementChild;
  button.hidden = !worst.action;
  if (worst.action) {
    button.textContent = t(worst.label);
    button.onclick = worst.action;
  }
}

// The numbers run up to their value when the settings open.
let numbersFrame;
function showNumbers(from = 1) {
  cancelAnimationFrame(numbersFrame);
  const { songs, seconds } = saved.stats;
  const startedAt = performance.now();
  const isStill = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const draw = (now) => {
    const part = isStill ? 1 : Math.min(1, from + (1 - from) * (1 - (1 - Math.min(1, (now - startedAt) / 900)) ** 3));
    byId('count-songs').textContent = Math.round(songs * part).toLocaleString('en');
    byId('count-time').textContent = clock(seconds * part);
    if (part < 1) numbersFrame = requestAnimationFrame(draw);
  };
  draw(startedAt);
}

function openStatus() {
  if (Date.now() - ads.at > 10 * MINUTE || ads.result !== 'works') check();
  ping();
  showStatus();
  showNumbers(0);
}

function startStatus() {
  byId('status-ads').addEventListener('click', check);
  byId('status-link').addEventListener('click', ping);
  byId('status-card').addEventListener('click', () => setPanel('sound'));
  for (const change of ['online', 'offline']) window.addEventListener(change, () => (showStatus(), ping()));
  setInterval(() => !document.hidden && ping(), MINUTE);
  setInterval(() => isOpen('settings') && showStatus(), 5000);
}

;
// Small tips that come at the right moment, each only once, and a short tour for the first
// time. Whoever already did the thing by themselves is never told about it.

const HAS_TIPS = false;
const REST = 50_000; // between one tip and the next
let tipShown = '';
let tipAt = Date.now() - REST + 9000; // not in the first seconds
let tourAt = -1; // which part of the tour is open

const know = (name) => {
  if (!saved.tips.includes(name)) save({ tips: [...saved.tips, name] });
  if (tipShown === name) hideTip();
};

// --- The little drawings, which show the thing itself ---

const DRAWINGS = {
  wheel: '<svg viewBox="0 0 44 44"><rect x="12" y="5" width="20" height="34" rx="10"/><path class="roll" d="M22 11v7"/></svg>',
  arrows: '<svg viewBox="0 0 44 44"><rect class="tap a" x="3" y="14" width="17" height="17" rx="5"/><rect class="tap b" x="24" y="14" width="17" height="17" rx="5"/><path d="M13.500 19l-4 3.500 4 3.500M30.500 19l4 3.500-4 3.500"/></svg>',
  type: '<svg viewBox="0 0 44 44"><rect x="4" y="13" width="36" height="19" rx="9.500"/><path class="caret" d="M31 18v9"/><path d="M13 22.500h11"/></svg>',
  twice: '<svg viewBox="0 0 44 44"><rect x="5" y="9" width="34" height="22" rx="4"/><path class="grow" d="M12 20v-5h5M32 20v5h-5"/><path d="M16 37h12"/></svg>',
  words: '<svg viewBox="0 0 44 44"><path d="M9 13h26M15 22h20M9 31h26" opacity=".45"/><path class="sweep" d="M35 22H15"/></svg>',
  drag: '<svg viewBox="0 0 44 44"><rect x="5" y="9" width="34" height="26" rx="4"/><path class="slide" d="M13 28h18"/></svg>',
  queue: '<svg viewBox="0 0 44 44"><path d="M9 13h26M9 22h26M9 31h12"/><path class="pop" d="M31 26v10M26 31h10"/></svg>',
  paste: '<svg viewBox="0 0 44 44"><path d="M17 27l10-10M15 21l-3 3a6 6 0 0 0 8.500 8.500l3-3M29 23l3-3a6 6 0 0 0-8.500-8.500l-3 3"/></svg>',
  down: '<svg viewBox="0 0 44 44"><path class="slide" d="M15 9v17M15 26l6 9c2.500 0 4-1.500 4-4v-5h7a3 3 0 0 0 3-3.600l-2-10A3 3 0 0 0 30 9H15M9 9h6v17H9z"/></svg>',
  mini: '<svg viewBox="0 0 44 44"><rect x="5" y="9" width="34" height="26" rx="4"/><rect class="pop" x="9" y="22" width="13" height="9" rx="2"/></svg>',
};

// --- When each one is right ---

const isInSong = (seconds) => view === 'now' && isStarted && state.isPlaying && state.isReady && Date.now() - startedAt > seconds * 1000;
const TIPS = [
  { name: 'type', drawing: 'type', text: 'לחפש? פשוט תתחיל להקליד, מכל מקום', when: () => view === 'home' && Boolean(hero) },
  { name: 'wheel', drawing: 'wheel', text: 'גלגלת בעכבר מחליפה שיר', when: () => isInSong(6) && queue.length > index + 1 },
  { name: 'words', drawing: 'words', text: 'יש מילים מסונכרנות לשיר הזה', do: 'להציג', run: () => setSing(true), when: () => isInSong(10) && words === 'timed' && !saved.sing },
  { name: 'arrows', drawing: 'arrows', text: 'החצים במקלדת זזים 5 שניות בשיר', when: () => isInSong(20) },
  { name: 'subs', drawing: 'drag', text: 'אפשר לגרור את הכתוביות. גלגלת עליהן משנה את הגודל', when: () => isInSong(5) && saved.subs && !byId('sub').hidden },
  { name: 'big', drawing: 'twice', text: 'לחיצה כפולה על הסרטון פותחת מסך גדול', when: () => isInSong(30) && saved.recent.length > 1 },
  { name: 'queue', drawing: 'queue', text: 'Shift + Enter מוסיף לתור, בלי לעצור את השיר', when: () => view === 'search' && isStarted && !isIdeas() && found.length > 0 },
  { name: 'import', drawing: 'paste', text: 'העתקת קישור לפלייליסט מ־YouTube? לחץ כאן Ctrl + V', when: () => view === 'library' && !playlists.length },
  { name: 'dislike', drawing: 'down', text: '״לא אהבתי״ מדלג, ולא מביא את השיר הזה שוב', when: () => isInSong(25) && saved.recent.length > 2 },
  { name: 'dock', drawing: 'drag', text: 'את החלון הקטן אפשר לגרור לכל מקום', when: () => view !== 'now' && isStarted && state.isPlaying && !classList.contains('undocked') },
  { name: 'mini', drawing: 'mini', text: 'הנגן הקטן נשאר מעל כל החלונות', do: 'לנסות', run: () => setMini(true), when: () => isInSong(40) && saved.recent.length > 4 },
];

function showTip(tip) {
  tipShown = tip.name;
  tipAt = Date.now();
  const picture = h('i', { 'aria-hidden': 'true' });
  picture.selahHtml = DRAWINGS[tip.drawing];
  const act = tip.do && h('button', { type: 'button' }, t(tip.do));
  act?.addEventListener('click', () => {
    know(tip.name);
    tip.run();
  });
  const close = h('button', { type: 'button', className: 'got' }, t('הבנתי'));
  close.addEventListener('click', () => know(tip.name));
  byId('tip').replaceChildren(picture, h('span', {}, t(tip.text)), ...(act ? [act] : []), close);
  byId('tip').hidden = false;
}
function hideTip() {
  tipShown = '';
  tipAt = Date.now();
  byId('tip').hidden = true;
}
setInterval(() => {
  if (!HAS_TIPS) return;
  const isBusy = panel || tourAt >= 0 || isMini() || isBig() || isAway || !byId('toast').hidden || classList.contains('offering');
  if (tipShown) {
    const { when } = TIPS.find(({ name }) => name === tipShown);
    if (Date.now() - tipAt > 11_000) know(tipShown); // there was time to read it
    else if (isBusy || !when()) hideTip(); // another moment will come
    return;
  }
  if (isBusy || typingNow() || Date.now() - tipAt < REST) return;
  const tip = TIPS.find(({ name, when }) => !saved.tips.includes(name) && when());
  if (tip) showTip(tip);
}, 1000);
const typingNow = () => view === 'search' && !found.length;

// --- The tour ---

const TOUR = [
  { scene: '<div class="t-field"><b></b><u></u></div><div class="t-line"></div><div class="t-line"></div><div class="t-line"></div>', name: 'typing', title: 'מקלידים, והשיר מתנגן', text: 'מכל מקום באפליקציה, בלי ללחוץ על כלום קודם. Enter מנגן' },
  { scene: '<div class="t-screens"><i></i><i></i><i></i><i></i></div><div class="t-mouse"><b></b></div>', name: 'wheeling', title: 'גלגלת מחליפה שיר', text: 'למטה לשיר הבא, למעלה לקודם' },
  { scene: '<div class="t-track"><b></b></div><div class="t-caps"><kbd></kbd><kbd></kbd></div>', name: 'seeking', title: 'החצים זזים בתוך השיר', text: '5 שניות בכל לחיצה. למעלה ולמטה זו העוצמה, ורווח עוצר' },
  { scene: '<div class="t-room"><b></b><i></i><i></i><i></i></div>', name: 'leaving', title: 'חוזרים, והסרטון נשאר איתך', text: 'החץ למעלה מחזיר אותך לאותו מקום, והשיר ממשיך בפינה' },
];
function openTour(at = 0) {
  if (at >= TOUR.length) return closeTour();
  setPanel('');
  hideTip();
  tourAt = at;
  const { scene, name, title, text } = TOUR[at];
  const picture = h('div', { className: `scene ${name}`, 'aria-hidden': 'true' });
  picture.selahHtml = scene;
  const caps = picture.querySelectorAll('kbd');
  if (caps.length) [caps[0].textContent, caps[1].textContent] = isEnglish ? ['←', '→'] : ['→', '←'];
  const next = h('button', { type: 'button', className: 'main' }, t(at === TOUR.length - 1 ? 'יאללה, מוזיקה' : 'הבא'));
  next.addEventListener('click', () => openTour(at + 1));
  const skip = h('button', { type: 'button' }, t('דילוג'));
  skip.addEventListener('click', closeTour);
  const dots = h('p', { className: 't-dots', 'aria-hidden': 'true' }, ...TOUR.map((_, i) => h('i', { className: i === at ? 'on' : '' })));
  byId('tour').replaceChildren(h('div', { className: 'tour-card' }, picture, h('h1', {}, t(title)), h('p', {}, t(text)), h('div', { className: 't-steps' }, next, dots, at < TOUR.length - 1 ? skip : h('span', {}))));
  byId('tour').hidden = false;
}
function closeTour() {
  tourAt = -1;
  byId('tour').hidden = true;
  tipAt = Date.now();
  save({ tips: [...new Set([...saved.tips, 'tour', 'type', 'wheel', 'arrows'])] }); // it told them already
}
// While it is open, the keys are its own.
document.addEventListener('keydown', (event) => {
  if (tourAt < 0) return;
  event.stopPropagation();
  event.preventDefault();
  const forward = isEnglish ? 'ArrowRight' : 'ArrowLeft';
  const backward = isEnglish ? 'ArrowLeft' : 'ArrowRight';
  if (event.key === 'Escape') closeTour();
  else if (event.key === 'Enter' || event.key === ' ' || event.key === forward) openTour(tourAt + 1);
  else if (event.key === backward && tourAt) openTour(tourAt - 1);
}, true);
function startTips() {
  if (HAS_TIPS && !saved.recent.length && !saved.tips.includes('tour')) setTimeout(() => tourAt < 0 && view === 'home' && openTour(), 3000); // after the lights
}
function againTips() {
  save({ tips: [] });
  openTour();
}

;
// The room. Shows what the player (../src/player-page.js) tells, and sends it orders.

const byId = (id) => document.getElementById(id);
const root = document.documentElement;
const { classList } = byId('selah');

function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name in element && name !== 'dir') element[name] = value;
    else element.setAttribute(name, value);
  }
  element.append(...children);
  return element;
}
const clock = (seconds) => {
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  const rest = String(Math.floor(seconds % 60)).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
};

// --- What is kept between uses ---

const saved = {
  queue: [], index: 0, time: 0, liked: [], disliked: [], recent: [], volume: 70, preset: 'flat', device: '', sing: false, language: 'he', keepsRunning: true, knowsTray: false,
  quality: 1080, subs: false, subsPlace: null, subsSize: 1, dockPlace: null, breathe: true, skipping: true, offers: true, stats: { songs: 0, seconds: 0 },
  heard: {}, // how many times each song was heard
  ideas: { at: 0, key: '', songs: [] }, moves: {}, places: [], tips: [], // moves: how much to move the words of a song, in seconds
  ...JSON.parse(localStorage.getItem('room') ?? '{}'),
};
const save = (changes) => {
  Object.assign(saved, changes);
  localStorage.setItem('room', JSON.stringify(saved));
};

let { queue, index } = saved;
let state = { time: 0, length: 0, isPlaying: false, isReady: false };
let isAway = false; // nobody sees the window, so nothing has to move in it
let isStarted = false; // false until the last song from the previous time is played again
const current = () => queue[index];

// "Artist - Song (Official Video)" is a file name. This is what people call the song.
function names({ title, author }) {
  const { artist, track } = LyricsText.guessSong({ title, author });
  return { track: track || title, artist: artist || author };
}

// --- The player ---

const player = makePlayer();
introIsStill.then(() => byId('stage').append(player));
player.addEventListener('dom-ready', () => (playerCameAt = performance.now()), { once: true });

// The page in it has the size of the whole monitor, always (see style.css).
const PAGE = Math.max(1280, Math.min(3840, screen.width));
root.style.setProperty('--page', `${PAGE}px`);
new ResizeObserver(([{ contentRect }]) => player.style.setProperty('--scale', contentRect.width / PAGE)).observe(byId('stage'));

const waiting = []; // orders given before the page can hear them
let canHear = false;
const order = (type, data) => {
  if (canHear) player.send('do', { type, ...data });
  else waiting.push([type, data]);
};

const SOUNDS = {
  flat: { label: 'רגיל', bands: [0, 0, 0, 0, 0, 0] },
  bass: { label: 'בס חזק', bands: [8, 4, -2, -1, 0, 1] },
  vocal: { label: 'ווקאל', bands: [-4, -2, -1, 3, 4, 1] },
  party: { label: 'מסיבה', bands: [6, 3, -2, 0, 2, 4] },
  soft: { label: 'רך', bands: [2, 1, 0, -1, -3, -4] },
  night: { label: 'לילה', bands: [-5, -2, 0, 2, 2, -1] },
};
const isOpen = (name) => panel === name;
function sendSound() {
  const live = isAway ? '' : isOpen('sound') ? 'bars' : saved.breathe ? 'bass' : '';
  order('sound', { bands: SOUNDS[saved.preset].bands, night: saved.preset === 'night', live });
}

const hears = {
  hello({ id }) {
    canHear = true;
    order('quality', { to: saved.quality });
    order('volume', { to: saved.volume });
    if (saved.device) order('device', { name: saved.device });
    sendSound();
    for (const [type, data] of waiting.splice(0)) order(type, data);
    // The page was loaded again, and does not know what we are in the middle of.
    if (isStarted && current() && id !== current().id) order('play', { id: current().id, at: state.time });
    if (view === 'search' && asked && !found.length) order('search', { text: asked });
  },
  state(next) {
    if (!isStarted || next.id !== current()?.id) return;
    state = next;
    showState();
  },
  light: ({ pixels }) => takeLight(pixels),
  ended: ({ id }) => {
    if (id !== current()?.id) return;
    save({ places: saved.places.filter((place) => place.id !== id) });
    step(1);
  },
  next: () => step(1),
  previous: () => step(-1),
  failed({ id }) {
    if (id !== current()?.id) return;
    toast(t('השיר הזה לא זמין, עוברים לבא'));
    step(1);
  },
  results: showResults,
  heard,
  words: takeWords,
  checked: showChecked,
  watched: (video) => setTimeout(() => watched?.(video), 300),
  ad: adPassed,
  pong,
  mix: addMix,
  row: takeRow,
  page: takePage,
  playlist: takePlaylist,
  subtitles: takeSubs,
  devices: showDevices,
};
player.addEventListener('ipc-message', ({ args }) => {
  const { type, ...data } = JSON.parse(args[0]);
  hears[type]?.(data);
});
player.addEventListener('did-start-navigation', ({ isMainFrame, isInPlace }) => {
  if (isMainFrame && !isInPlace) canHear = false;
});

// If a song does not start in time, it is asked for again, and in the end skipped.
let startedAt = 0;
let attempts = 0;
let isCounted = false;
let isHeard = false;
setInterval(() => {
  if (!isStarted || state.isReady || state.isLost || !state.isPlaying) return (startedAt = Date.now());
  if (Date.now() - startedAt < 12_000) return;
  startedAt = Date.now();
  if (!navigator.onLine) return toast(t('אין אינטרנט. השיר ימשיך כשהחיבור יחזור'));
  attempts++;
  if (attempts < 3) return order('play', { id: current().id, at: state.time });
  toast(t('השיר הזה לא נטען, עוברים לבא'));
  step(1);
}, 1000);

// --- Songs ---

const slim = ({ id, title, author, length }) => ({ id, title, author, length });

function playAt(at, from) {
  if (!queue[at]) return;
  const place = from ?? placeOf(queue[at].id);
  if (!from && place) toast(t('ממשיכים מ־{0}', clock(place)), t('מההתחלה'), () => seek(0));
  from = place;
  index = at;
  queue[at] = slim(queue[at]); // it was wanted, and here it is
  isStarted = true;
  classList.remove('undocked');
  isCounted = isHeard = false;
  startedAt = Date.now();
  attempts = 0;
  const song = current();
  state = { time: from, length: song.length, isPlaying: true, isReady: false };
  order('play', { id: song.id, at: from });
  save({ queue, index, time: from, recent: [{ ...slim(song), at: Date.now() }, ...saved.recent.filter(({ id }) => id !== song.id)].slice(0, 60) });
  showSong();
}
function step(by) {
  if (by < 0 && (state.time > 4 || index === 0)) return seek(0);
  playAt(index + by);
}
function toggle() {
  if (!current()) return;
  if (!isStarted) return playAt(index, saved.time > 10 ? saved.time : 0);
  order('toggle');
  state.isPlaying = !state.isPlaying;
  if (state.isPlaying) classList.remove('undocked');
  showState();
}
function seek(to) {
  if (!isStarted) return;
  state.time = to;
  order('seek', { to });
  showState();
}
// The songs that go well with this one, so the music never stops. Asked for once a song
// plays, because the first one opens a new page and anything asked before that is lost.
let mixAskedAt = 0;
function askForMix() {
  if (index < queue.length - 3 || Date.now() - mixAskedAt < 6000) return;
  mixAskedAt = Date.now();
  order('mix', { id: queue.at(-1).id });
}
function addMix({ id, songs, purpose }) {
  if (purpose === 'ideas') return takeIdeas(songs);
  if (purpose === 'fit') return takeFitting(songs);
  if (id !== queue.at(-1)?.id) return;
  queue = [...queue, ...freshOf(wanted(songs)).map(slim)];
  if (index > 40) {
    queue = queue.slice(index - 20);
    index = 20;
  }
  queueChanged();
}

// --- Now playing ---

function cover(id) {
  const image = h('img', { crossOrigin: 'anonymous', alt: '', draggable: false });
  // Old videos have no large picture. YouTube then sends a gray one, 120 wide.
  const useSmall = () => (image.src = `https://i.ytimg.com/vi/${id}/mqdefault.jpg`);
  image.addEventListener('load', () => image.naturalWidth <= 120 && useSmall(), { once: true });
  image.addEventListener('error', useSmall, { once: true });
  image.src = `https://i.ytimg.com/vi/${id}/hq720.jpg`;
  return image;
}

// In a long list: a small picture, and only when it comes near
const smallCover = (id) => h('img', { loading: 'lazy', crossOrigin: 'anonymous', alt: '', draggable: false, src: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` });

// Black bars in the picture of a song. Only looks at the top: logos are put on the lower one.
const strip = new OffscreenCanvas(24, 90).getContext('2d', { willReadFrequently: true });
function barsOf(image) {
  strip.drawImage(image, 0, 0, 24, 90);
  const { data } = strip.getImageData(0, 0, 24, 90);
  let rows = 0;
  while (rows < 22 && data.slice(rows * 96, (rows + 1) * 96).every((value, i) => i % 4 === 3 || value < 20)) rows++;
  return rows === 22 ? 0 : rows / 90;
}
const setBars = (element, bars) => element.style.setProperty('--bars', `${(bars && bars * 100 + 0.7).toFixed(1)}%`); // a little more, for the soft edge

const screens = new Map(); // place in the queue + id -> element
function showScreens() {
  const used = new Set();
  for (let pos = -2; pos <= 2; pos++) {
    const song = queue[index + pos];
    if (!song) continue;
    used.add(song.id);
    let screen = screens.get(song.id);
    if (!screen) {
      const image = cover(song.id);
      screen = h('div', { className: 'tv' }, image);
      const cut = screen;
      image.addEventListener('load', () => image.naturalWidth > 120 && setBars(cut, barsOf(image)));
      screen.addEventListener('click', () => {
        const at = queue.findIndex(({ id }) => id === song.id);
        if (at === index) clickScreen();
        else playAt(at);
      });
      screen.dataset.pos = pos < 0 ? -2 : 2; // comes in from the side
      byId('wall').append(screen);
      screen.getBoundingClientRect();
      screens.set(song.id, screen);
    }
    screen.dataset.pos = pos;
    screen.classList.remove('live');
  }
  for (const [id, screen] of screens) {
    if (used.has(id)) continue;
    screen.remove();
    screens.delete(id);
  }
}

function showNext() {
  const next = queue[index + 1];
  byId('upnext').hidden = !next;
  if (!next) return;
  const mine = upcoming().filter(isMine).length;
  byId('upnext').firstChild.textContent = mine ? t('השיר הבא · {0} בתור', mine) : t('השיר הבא');
  byId('upnext').lastChild.textContent = names(next).track;
}

function showSong() {
  const song = current();
  classList.toggle('empty', !song);
  if (!song) return;
  const { track, artist } = names(song);
  for (const [id, text] of [['title', track], ['artist', artist], ['small-title', track], ['small-artist', artist], ['dock-title', track], ['dock-artist', artist]]) {
    const element = byId(id);
    element.textContent = text;
    element.classList.remove('swap');
    void element.offsetWidth;
    element.classList.add('swap');
  }
  document.title = `${track} · ${artist}`;
  fitTitle();
  byId('stage').classList.remove('live');
  showScreens();
  showNext();
  showLike();
  showState();
  if (view === 'library' && shownList === QUEUE && !dragged) showLibrary(true);
  if (view === 'search') showPicked();
  findLyrics(song);
  findSegments(song);
  findSubs();
}

// A long name gets smaller letters, down to half. Only then is it cut.
function fitTitle() {
  const title = byId('title');
  title.style.setProperty('--fit', 1);
  title.style.setProperty('--fit', Math.max(0.5, Math.min(1, (title.clientWidth / title.scrollWidth) * 0.99)));
}
window.addEventListener('resize', fitTitle);
byId('names').addEventListener('transitionend', ({ target }) => target.id === 'names' && fitTitle()); // the panel took some of its room
document.fonts.addEventListener('loadingdone', fitTitle);

let lastSaved = 0;
function showState() {
  const { time, isPlaying, isReady, isLost } = state;
  const length = state.length || current()?.length || 0;
  classList.toggle('playing', isPlaying);
  classList.toggle('waiting', isStarted && isPlaying && !isReady);
  classList.toggle('started', isStarted);
  if (isReady && isStarted) {
    byId('stage').classList.add('live');
    screens.get(current().id)?.classList.add('live');
    setBars(byId('stage'), state.bars ?? 0);
    setBars(byId('floor'), state.bars ?? 0);
    setBars(byId('offers'), state.bars ?? 0);
    setBars(byId('subs'), state.bars ?? 0);
    askForMix();
    if (!isCounted) {
      isCounted = true;
      songStarted();
    }
  }
  byId('passed').textContent = clock(time);
  byId('total').textContent = clock(length);
  const bar = byId('seek');
  if (!bar.matches(':active')) {
    bar.max = Math.max(1, Math.round(length));
    bar.value = time;
    bar.style.setProperty('--fill', `${length ? (time / length) * 100 : 0}%`);
  }
  if (!isHeard && isReady && isPlaying && time > 30) {
    isHeard = true;
    countHeard();
  }
  updateTray();
  showLost(isLost);
  followLyrics();
  skip();
  showOffers();
  if (Date.now() - lastSaved > 5000) {
    lastSaved = Date.now();
    save({ time });
    if (isStarted) rememberPlace();
  }
}

// --- The light of the room: the song's own colors ---

const light = byId('light').getContext('2d', { willReadFrequently: true });
const floor = byId('floor').getContext('2d');
let liveLight = null; // the picture of the video right now
let liveAt = 0;

function takeLight(pixels) {
  liveLight = new ImageData(Uint8ClampedArray.from(atob(pixels), (letter) => letter.charCodeAt(0)), 32, 18);
  liveAt = Date.now();
}
const frame = new OffscreenCanvas(32, 18).getContext('2d');
let hue = 40;
let lastHueAt = 0;
let framed = null; // the picture that is in the small frame now

// Before the first song: a warm light that wanders slowly.
function paintDusk() {
  const time = performance.now() / 4000;
  frame.fillStyle = '#2a0f1c';
  frame.fillRect(0, 0, 32, 18);
  for (const [x, y, size, color] of [
    [9 + Math.sin(time) * 5, 5, 15, '#ff7a3c'],
    [24 + Math.cos(time * 0.8) * 5, 8 + Math.sin(time * 0.6) * 3, 14, '#c22a63'],
  ]) {
    const glow = frame.createRadialGradient(x, y, 0, x, y, size);
    glow.addColorStop(0, color);
    glow.addColorStop(1, 'transparent');
    frame.fillStyle = glow;
    frame.fillRect(0, 0, 32, 18);
  }
}

// At home the picture hides the light, and only its color is needed: once for each picture.
// Changing it little by little would repaint every button on every frame.
function shineHome() {
  const picture = document.querySelector('#hero-picture .on');
  if (!picture?.naturalWidth || picture === framed) return;
  framed = picture;
  frame.drawImage(picture, 0, 0, 32, 18);
  light.globalAlpha = 1;
  light.drawImage(frame.canvas, 0, 0);
  hue = mainHue(light, 32, 18) ?? hue;
  root.style.setProperty('--hue', hue.toFixed(0));
}
function shine() {
  if (document.hidden || isAway || classList.contains('big')) return;
  if (view === 'home' && classList.contains('pictured') && !classList.contains('nothing')) return shineHome();
  // The place you are looking at gives the light: a search result, a list, or the song.
  const looked = classList.contains('away') ? document.querySelector('#results :is(:hover, [aria-selected=true]) > img, #library:not([inert]) #songs img, #home:not([inert]) #hero-picture .on') : null;
  const picture = looked ?? screens.get(current()?.id)?.querySelector('img');
  const isLive = !looked && liveLight && byId('stage').classList.contains('live');
  if (isLive) frame.putImageData(liveLight, 0, 0);
  else if (picture?.complete && picture.naturalWidth) {
    if (picture !== framed) frame.drawImage(picture, 0, 0, 32, 18); // a large one takes time, so only once
  }
  else if (!current()) paintDusk();
  else return;
  framed = isLive || !picture ? null : picture;
  light.globalAlpha = 0.16; // fades from one light to the next
  light.drawImage(frame.canvas, 0, 0);
  if (!looked) floor.drawImage(frame.canvas, 0, 0);
  if (Date.now() - lastHueAt < 400) return;
  lastHueAt = Date.now();

  // Dark pictures light the room more and bright ones less, so the text is always readable.
  const { data } = light.getImageData(0, 0, 32, 18);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum += data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11;
  const brightness = sum / (data.length / 4) / 255;
  byId('light').style.setProperty('--glow', Math.min(1.35, 0.34 / Math.max(0.05, brightness)).toFixed(2));

  const target = mainHue(light, 32, 18);
  if (target === null) return;
  hue += ((((target - hue) % 360) + 540) % 360) - 180; // the short way around the color wheel
  root.style.setProperty('--hue', hue.toFixed(0));
}
setInterval(shine, 70);

// --- Lyrics ---

let lines = [];
let active = -1;

// The words with times were timed by the album, and a clip begins later or stops in the
// middle. So first what is heard in this video is asked for, and they are moved to it (see
// ../src/fitting.js). Without them: captions made by people, or plain words, which get their
// times from what a machine heard, or from the same words elsewhere.
async function findLyrics(song) {
  lines = [];
  active = -1;
  words = 'looking';
  isByHand = false;
  showLines('none', [t('מחפש את המילים…')]);
  const isStill = () => song.id === current()?.id;
  const { track, artist } = names(song);
  const results = await bridge.lyrics({ track, artist });
  if (!isStill()) return;
  let versions = versionsOf(results ?? [], { track, artist });
  // To read, until it is known when they are sung.
  const early = setTimeout(() => isStill() && words === 'looking' && versions.length && useWords('plain', versions[0].lines), 1500);
  const length = song.length || state.length;
  const about = { track, artist, length };
  const exact = await askWords(song, 'exact');
  const auto = isStill() ? await askWords(song, 'auto') : null;
  if (!isStill()) return clearTimeout(early);
  if (!versions.length) {
    const times = await askWords(song, 'song', { ...about, anyLength: Boolean(exact || auto) });
    if (times?.length > 4) versions = [{ lines: times, lengths: [length] }];
  }
  clearTimeout(early);
  if (!isStill()) return;
  const parts = auto?.flatMap((line) => line.parts);
  let best = { share: 0 };
  for (const sung of [parts, exact]) {
    if (!sung) continue;
    for (const { lines: timed } of versions) {
      const fit = fitTimes(timed, sung);
      if (fit.share > best.share + (sung === exact ? 0.15 : 0)) best = fit; // the machine knows the moment of every word
    }
  }
  if (best.share >= 0.3) return useWords('timed', best.lines);
  if (exact) return useWords('timed', exact);
  // Nobody wrote and no machine heard what is sung here. The times are right when the clip is
  // as long as the song they were made for. If not, one click on the right line is enough.
  const byAlbum = () => {
    const own = versions.find(({ lengths }) => Math.abs(lengths.sort((a, b) => a - b)[lengths.length >> 1] - length) <= 2.5);
    useWords(own || shift() ? 'timed' : 'untimed', (own ?? versions[0]).lines);
    if (!own) isByHand = true;
    showAbout(words);
  };
  if (versions.length && !auto) return byAlbum();
  let plain = await askWords(song, 'described');
  const written = results && LyricsText.pickBest(results, { track, artist }, song.length);
  if (!plain && versions.length) plain = versions[0].lines.map(({ words: text }) => ({ words: text }));
  if (!plain && written?.plain) plain = written.plain.split('\n').map((text) => ({ words: text }));
  if (!plain && isStill()) plain = await askWords(song, 'plain');
  if (!isStill()) return;
  if (!plain) return useWords(auto ? 'auto' : 'none', auto ?? []);
  useWords('plain', plain); // to read, until the times are here
  const sameName = bridge.lyrics({ track });
  const texts = plain.map(({ words: text }) => text);
  const none = { lines: [], share: 0 };
  const heard = auto ? giveTimes(texts, parts, length) : none;
  let timed = heard;
  // Some days YouTube gives only half of what it heard. The same words with times are better
  // then, also when the artist's name is written in another way.
  if (heard.share < 0.75) {
    const others = ((await sameName) ?? []).filter((item) => item.synced).sort((a, b) => Math.abs(a.duration - length) - Math.abs(b.duration - length)).slice(0, 5);
    for (const item of others) {
      const same = LyricsText.parseSynced(item.synced).filter(({ words: text }) => text);
      if (giveTimes(texts, same, item.duration || length).share < 0.5) continue; // another song of that name
      const fit = auto ? fitTimes(same, parts) : none;
      if (fit.share >= 0.3) timed = fit;
      else if (Math.abs(item.duration - length) <= 2.5 && heard.share < 0.35) timed = giveTimes(texts, same, length);
      else continue;
      break;
    }
  }
  if (!isStill()) return;
  if (timed.share >= 0.2) useWords('timed', timed.lines);
  else if (versions.length) byAlbum();
}
// The same song is in the database many times. Those with the same times are one version:
// { lines, lengths }, lengths: of the recordings it was sent with.
function versionsOf(results, { track, artist }) {
  const { similar, parseSynced } = LyricsText;
  const versions = [];
  for (const item of results) {
    const isSame = (similar(item.track, track) && similar(item.artist, artist)) || (similar(item.track, artist) && similar(item.artist, track));
    if (!item.synced || !isSame) continue;
    const timed = parseSynced(item.synced).filter(({ words: text }) => text);
    if (timed.length < 5) continue;
    const near = ({ lines: other }) => Math.abs(other.length - timed.length) < 4 && other.slice(0, 12).every(({ time }, i) => Math.abs(time - timed[i]?.time) < 0.7);
    const known = versions.find(near);
    if (known) known.lengths.push(item.duration);
    else if (versions.length < 8) versions.push({ lines: timed, lengths: [item.duration] });
  }
  return versions.sort((a, b) => b.lengths.length - a.lengths.length);
}

let words = 'none'; // 'looking', 'timed', 'auto', 'plain', 'none', or 'untimed': only how far they are from each other is known
let untimed = [];
let isByHand = false; // the words of this song wait for a click, or got their place by one
let wordsAnswer = null; // { id, kind, done }: the question the player is working on
async function askWords({ id }, kind, song) {
  // The captions can be read only once the song plays.
  for (let i = 0; i < 60 && !(state.isReady && state.id === id); i++) {
    await new Promise((done) => setTimeout(done, 250));
    if (id !== current()?.id) return null;
  }
  return new Promise((done) => {
    wordsAnswer = { id, kind, done };
    order('words', { id, kind, song });
    setTimeout(() => done(null), 9000);
  });
}
function takeWords({ id, kind, lines: found }) {
  if (wordsAnswer?.id === id && wordsAnswer.kind === kind) wordsAnswer.done(found);
}
function useWords(kind, found) {
  words = kind;
  lines = kind === 'timed' || kind === 'auto' ? found : [];
  untimed = kind === 'untimed' ? found : [];
  active = -1;
  showLines({ auto: 'timed', untimed: 'plain untimed' }[kind] ?? kind, found.map(({ words: text }) => text));
  found.forEach(({ isNew }, i) => isNew && (byId('lines').children[i].dataset.part = ''));
  showAbout(kind);
  if (kind === 'none' && saved.sing && !classList.contains('mini')) toast(t('לא מצאתי מילים לשיר הזה'));
  showAside();
  followLyrics();
  if (saved.subs) takeLyricsForSubs();
}
function showAbout(kind) {
  const about = { auto: 'מילים אוטומטיות של YouTube, ייתכנו טעויות', plain: 'המילים בלי תזמון. אפשר לגלול', untimed: 'לחץ על השורה ששרים עכשיו, והמילים יסתנכרנו', timed: 'המילים לא בזמן?' }[kind];
  byId('about').firstChild.textContent = about ? t(about) : '';
  for (const button of byId('about').querySelectorAll('button')) button.hidden = !lines.length || (button.dataset.do === 'wordsAgain' && !isByHand);
}
function showLines(kind, texts) {
  // The words start at the side their language is read from, whatever language the app is in.
  const all = texts.join('');
  const count = (letters) => all.match(letters)?.length ?? 0;
  const side = count(/[\u0590-\u08ff]/g) * 2 > count(/\p{L}/gu) ? 'right' : 'left';
  byId('lines').style.setProperty('--text-side', kind === 'none' ? '' : side);
  byId('lyrics').className = kind;
  byId('lyrics').scrollTop = 0;
  byId('lines').style.transform = '';
  byId('lines').replaceChildren(...texts.map((text) => h('p', { dir: 'auto' }, text || '\u00a0')));
}
const shift = () => saved.moves[current()?.id] ?? 0;
function moveWords(to) {
  save({ moves: { ...saved.moves, [current().id]: to } });
  active = -2;
  followLyrics();
  if (saved.subs) takeLyricsForSubs();
}
function shiftWords(by) {
  const to = Math.round((shift() + by) * 10) / 10;
  moveWords(to);
  const text = to > 0 ? 'המילים מאוחרות ב־{0} שניות' : to < 0 ? 'המילים מוקדמות ב־{0} שניות' : 'המילים בתזמון המקורי';
  toast(t(text, Math.abs(to)));
}
function followLyrics() {
  if (!lines.length) return;
  const at = lines.findLastIndex(({ time }) => time + shift() <= state.time + 0.25);
  if (at === active) return;
  active = at;
  const rows = [...byId('lines').children];
  rows.forEach((row, i) => (row.className = i === at ? 'on' : i < at ? 'past' : ''));
  const row = rows[Math.max(0, at)];
  byId('lines').style.transform = `translateY(${byId('lyrics').clientHeight * 0.38 - row.offsetTop - row.offsetHeight / 2}px)`;
}
// The screen steps aside for the words or for the panel. Without words it stays in the middle.
function showAside() {
  const sing = saved.sing && words !== 'none' && !classList.contains('big');
  classList.toggle('sing', sing);
  classList.toggle('open', Boolean(panel));
  classList.toggle('aside', sing || Boolean(panel));
}
function setSing(sing) {
  if (sing && !saved.sing) know('words');
  save({ sing });
  if (sing && panel) setPanel('');
  if (sing && words === 'none' && current()) toast(t('לא מצאתי מילים לשיר הזה'));
  showAside();
  document.querySelector('[data-do=sing]').setAttribute('aria-pressed', sing);
}

// --- Parts that are not music ---

const PARTS = { sponsor: 'חסות', selfpromo: 'קידום עצמי', interaction: 'בקשת לייק', intro: 'פתיח', outro: 'סיום', music_offtopic: 'קטע בלי מוזיקה' };
let segments = [];

async function findSegments({ id }) {
  segments = [];
  const found = await bridge.segments(id);
  if (id === current()?.id) segments = found ?? [];
}
function skip() {
  if (!saved.skipping || !state.isPlaying || !state.isReady) return;
  const part = segments.find(({ start, end, isDone }) => !isDone && state.time >= start && state.time < end - 0.5);
  if (!part) return;
  part.isDone = true; // going back into it means it is wanted
  const seconds = part.end - state.time;
  addSkipped(seconds);
  if (part.end > state.length - 1.5) return step(1);
  seek(part.end);
  toast(t('דילגנו על {0}', t(PARTS[part.category])), t('חזרה'), () => {
    seek(part.start);
    addSkipped(-seconds);
  });
}

// --- Places ---

let view = 'home';

// Where the song was picked, as it was left: the same search, the same place in the list.
let origin = { view: 'home', spots: [] };
function rememberOrigin() {
  const spots = [...document.querySelectorAll('#results, #songs, #rows, #rows ul, #page, #page ul')]
    .filter(({ scrollTop, scrollLeft }) => scrollTop || scrollLeft)
    .map((list) => [list, list.scrollTop, list.scrollLeft]);
  origin = { view, spots };
  showReturn();
}
function showReturn() {
  const playlist = origin.view === 'library' && playlistOf(shownList);
  const name = playlist ? nameOf(playlist) : t({ home: 'בית', library: 'הספרייה', search: 'חיפוש' }[origin.view]);
  byId('return').lastElementChild.textContent = (origin.view === 'search' && (openedPage()?.name || byId('query').value.trim())) || name;
}
function goBack() {
  goTo(origin.view, !origin.isOld);
  for (const [list, top, left] of origin.spots) list.scrollTo({ top, left, behavior: 'instant' });
}

function goTo(next, asItWas) {
  if (next === 'now' && view !== 'now') rememberOrigin();
  classList.toggle('leaving', view === 'now' && next !== 'now');
  view = next;
  for (const id of ['home', 'now', 'search', 'library']) byId(id).inert = id !== next;
  for (const button of document.querySelectorAll('nav button')) {
    if (button.dataset.view === next) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  classList.toggle('away', next !== 'now');
  classList.toggle('at-home', next === 'home');
  root.classList.toggle('steady', next === 'home');
  setPanel('');
  if (next !== 'search') byId('query').blur();
  if (next === 'search') {
    if (!asItWas) closePages();
    if (!pages.length) {
      byId('query').focus();
      byId('query').select();
    }
    if (!byId('query').value && !asItWas) showRecent();
    showPicked();
  }
  if (next === 'now') classList.remove('undocked');
  if (next === 'library') showLibrary();
  if (next === 'home' && !asItWas) showHome();
}

const songText = ({ track, artist }) => h('div', {}, h('b', { dir: 'auto' }, track), h('span', {}, artist));

let found = [];
let picked = 0;
let asked = '';
let answered = false;
let playWhenFound = false;
let askTimer;

function ask(isSameText) {
  const text = byId('query').value.trim();
  clearTimeout(askTimer);
  playWhenFound = false;
  closePages();
  if (playlistIn(text)) {
    byId('query').value = '';
    showRecent();
    return importPlaylist(playlistIn(text));
  }
  if (!text) return showRecent();
  const request = { text, kind };
  if (isSameText === true) byId('results').classList.add('waiting');
  askTimer = setTimeout(() => {
    asked = text;
    answered = false;
    order('search', request);
    // Once more if nothing came back at all.
    askTimer = setTimeout(() => asked === text && request.kind === kind && !answered && order('search', request), 5000);
  }, isSameText === true ? 0 : 260);
}
function showRecent() {
  setKind('all', true);
  showWho();
  showIdeas();
  askForIdeas();
}
function showResults({ text, songs, purpose, kind: askedKind = 'all', artist }) {
  if (purpose === 'ideas') return takeIdeas(songs);
  if (text !== asked || askedKind !== kind || (answered && (!songs || found.length))) return; // a late good answer still counts
  if (!songs && !answered) askTimer = setTimeout(() => order('search', { text, kind }), 1500);
  answered = true;
  showWho(artist);
  showFound(songs ?? [], songs ? t('לא מצאתי כלום על ״{0}״', text) : t('אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב'));
  if (playWhenFound && found.length) choose(0);
}
function showFound(songs, hint) {
  found = songs;
  picked = 0;
  byId('results').className = songs[0]?.page ? 'to-pages' : '';
  byId('results').scrollTop = 0;
  byId('results').replaceChildren(
    ...found.map((song, i) => {
      const row = song.page ? pageRow(song) : h('li', { role: 'option' }, cover(song.id), songText(names(song)), extras(song, ['next', 'add', 'keep']), h('span', {}, clock(song.length)));
      row.addEventListener('click', () => choose(i));
      return row;
    }),
    ...(found.length ? [] : [h('li', { id: 'hint' }, hint)])
  );
  pick(0);
}
function pick(i) {
  picked = Math.max(0, Math.min(found.length - 1, i));
  showPicked();
  byId('results').children[picked]?.scrollIntoView({ block: 'nearest' });
}
// The one that Enter plays carries the button. The song that plays now shows that it does.
function showPicked() {
  if (isIdeas()) return;
  [...byId('results').children].forEach((row, at) => {
    if (row.id === 'hint') return;
    const isPicked = at === picked;
    const isPlaying = isStarted && found[at].id === current()?.id;
    row.setAttribute('aria-selected', isPicked);
    const sign = h('i', { className: isPlaying ? 'sign sounds' : 'sign' });
    if (found[at].page) return row.lastChild.replaceWith(isPicked ? arrow() : h('span', {}));
    sign.selahHtml = isPlaying ? '<b></b><b></b><b></b>' : drawing('<path d="M8.500 5.500v13l10-6.500z" />');
    row.lastChild.replaceWith(isPicked || isPlaying ? sign : h('span', {}, clock(found[at].length)));
  });
}
function choose(i) {
  if (!found[i]) return;
  if (found[i].page) return openPage(found[i]);
  if (isStarted && found[i].id === current()?.id) {
    if (!state.isPlaying) toggle();
    return goTo('now'); // it plays already, and goes on
  }
  save({ heard: { ...saved.heard, [found[i].id]: (saved.heard[found[i].id] ?? 0) + 1 } }); // picked by hand
  playNow(found[i]); // the songs that follow come from the mix
  if (isIdeas()) pickIdea(i);
  else pick(i);
  goTo('now');
}

const QUEUE = 2; // its place in the lists
let shownList = 0; // its place in the lists, or the id of a playlist
const songCount = (count) => (count === 1 ? t('שיר אחד') : t('{0} שירים', count));
const lists = () => [
  { name: isEnglish ? t('השירים שאהבתי') : 'אהבתי', songs: saved.liked, hint: t('לחיצה על הלב ליד שיר שומרת אותו כאן') },
  { name: t('שמעתי'), songs: saved.recent, hint: t('כאן יופיעו השירים ששמעת') },
  { name: t('בהמשך'), songs: queue.slice(index + 1), hint: t('כאן יופיעו השירים הבאים') },
];
function showLibrary(isSamePlace) {
  const all = lists();
  const playlist = playlistOf(shownList);
  if (!playlist && !all[shownList]) shownList = 0;
  const place = isSamePlace ? byId('songs').scrollTop : 0;
  const listsPlace = document.querySelector('#mine ul')?.scrollTop ?? 0;
  byId('lists').replaceChildren(
    ...all.map(({ name, songs }, i) => {
      const button = h('button', { type: 'button', 'aria-pressed': i === shownList }, name, h('small', {}, songCount(songs.length)));
      button.addEventListener('click', () => {
        shownList = i;
        showLibrary();
      });
      return button;
    }),
    playlistPart()
  );
  document.querySelector('#mine ul').scrollTop = listsPlace;
  readAccount();
  if (playlist && !isOwn(playlist) && Date.now() - playlist.at > STALE) updatePlaylist(playlist);
  const { songs, hint } = playlist
    ? { songs: playlist.songs ?? [], hint: t(isOwn(playlist) ? 'עוד אין כאן שירים. הסימן של הפלייליסט ליד כל שיר מוסיף אותו לכאן' : playlist.songs ? 'אין בפלייליסט הזה שירים שאפשר לנגן' : 'מביא את השירים…') }
    : all[shownList];
  const isQueue = shownList === QUEUE;
  const rows = songs.map((song, i) => {
    const kinds = playlist?.id === DISLIKED ? ['restore'] : isOwn(playlist) ? ['next', 'add', 'drop'] : shownList === 0 ? ['next', 'add', 'keep', 'unlike'] : !isQueue ? ['next', 'add', 'keep'] : i ? ['next', 'keep', 'remove'] : ['remove'];
    const row = h('li', { 'data-id': song.id }, smallCover(song.id), songText(names(song)), extras(song, kinds), h('span', {}, clock(song.length)));
    row.addEventListener('click', () => {
      if (wasDragged) return;
      if (isQueue) playFromQueue(song);
      else playList(songs, i);
      goTo('now');
    });
    if (isQueue) canDrag(row);
    else if (isOwn(playlist)) canDrag(row, takeOwnOrder);
    return row;
  });
  const mine = isQueue ? songs.filter(isMine).length : 0;
  if (mine) {
    if (mine < rows.length) rows.splice(mine, 0, h('li', { className: 'title', 'data-part': 'rest' }, t('ואחר כך, מההמלצות')));
    rows.unshift(h('li', { className: 'title' }, t('בחרת')));
  }
  if (playlist || (shownList === 0 && songs.length > 1)) rows.unshift(listBar(playlist ? nameOf(playlist) : all[0].name, songs, playlist));
  if (playlist?.id === DISLIKED) rows[0].querySelector('.do').remove(); // nobody wants to play these
  byId('songs').classList.toggle('queue', isQueue || isOwn(playlist));
  byId('songs').replaceChildren(...rows, ...(songs.length ? [] : [h('li', { id: 'hint' }, hint)]), ...(isOwn(playlist) ? suggestionRows(playlist) : []));
  byId('songs').scrollTop = place;
}
const isLiked = () => saved.liked.some(({ id }) => id === current()?.id);
const showLike = () => {
  document.querySelector('[data-do=like]').setAttribute('aria-pressed', isLiked());
  document.querySelector('[data-do=dislike]').setAttribute('aria-pressed', isDisliked(current()));
};
function like() {
  const song = slim(current());
  save({ liked: isLiked() ? saved.liked.filter(({ id }) => id !== song.id) : [song, ...saved.liked] });
  if (isLiked() && isDisliked(song)) saveDisliked(saved.disliked.filter(({ id }) => id !== song.id));
  showLike();
}

// From its list, without going back to the song
function unlike(song) {
  const place = saved.liked.findIndex(({ id }) => id === song.id);
  if (place < 0) return;
  const show = (liked) => {
    save({ liked });
    showLike();
    drawPlaylists();
  };
  const isAtRow = Boolean(document.activeElement?.closest('#songs li')); // with the keys, and not with the mouse
  show(saved.liked.filter(({ id }) => id !== song.id));
  // The next song stands there now, and the keys go on from it.
  if (isAtRow) [...document.querySelectorAll('#songs [data-kind=unlike]')].at(Math.min(place, saved.liked.length - 1))?.focus({ focusVisible: true });
  toast(t('{0} הוסר מ״אהבתי״', names(song).track), t('ביטול'), () => {
    const others = saved.liked.filter(({ id }) => id !== song.id);
    show([...others.slice(0, place), song, ...others.slice(place)]);
  }, 8000);
}

// --- Sound ---

let panel = ''; // 'sound', 'settings' or closed
let panelPath = []; // where its back button leads: another panel, or the place it was opened from
function setPanel(name) {
  if (name === panel) return;
  if (!name) panelPath = [];
  else if (view !== 'now') {
    goTo('now');
    panelPath = ['place'];
  } else if (panel) panelPath = panelPath.includes(name) ? panelPath.slice(0, panelPath.indexOf(name)) : [...panelPath, panel];
  panel = name;
  if (name) {
    byId('panel-title').textContent = t({ sound: 'צליל', settings: 'הגדרות' }[name]);
    byId('sound').hidden = name !== 'sound';
    byId('settings').hidden = name !== 'settings';
    byId('panel').scrollTop = 0;
    setDevicesOpen(false);
  }
  if (name) showSettings();
  if (name === 'settings') openStatus();
  if (name) {
    // The parts come in one after the other.
    byId(name).classList.remove('enter');
    void byId(name).offsetWidth;
    byId(name).classList.add('enter');
  }
  for (const button of document.querySelectorAll('[data-do=sound], [data-do=settings]')) button.setAttribute('aria-expanded', button.dataset.do === name);
  byId('panel').inert = !name;
  showAside();
  fitTitle();
  sendSound();
}
function leavePanel() {
  const last = panelPath.at(-1);
  if (last && last !== 'place') return setPanel(last);
  setPanel('');
  if (last) goBack();
}

// Each sound has a small drawing: low notes on the left, high on the right.
function curve(bands) {
  const points = bands.map((gain, i) => [4 + i * 8.8, 12 - gain * 1.15]);
  let path = `M${points[0]}`;
  for (let i = 1; i < points.length; i++) {
    const middle = (points[i - 1][0] + points[i][0]) / 2;
    path += `C${middle},${points[i - 1][1]} ${middle},${points[i][1]} ${points[i]}`;
  }
  return path;
}
function showPresets() {
  byId('presets').replaceChildren(
    ...Object.entries(SOUNDS).map(([key, { label, bands }]) => {
      const button = h('button', { type: 'button', 'aria-pressed': key === saved.preset });
      button.insertAdjacentHTML('beforeend', trust(`<svg viewBox="0 0 52 24" aria-hidden="true"><path d="${curve(bands)}" /></svg>`));
      button.append(t(label));
      button.addEventListener('click', () => {
        save({ preset: key });
        sendSound();
        showPresets();
        byId('presets').children[Object.keys(SOUNDS).indexOf(key)].focus();
      });
      return button;
    })
  );
}

// The room and the drawing move with what is heard.
let beat = 0;
let heardAt = 0;
let bars = new Array(28).fill(0);
function heard({ beat: next, bars: heights }) {
  heardAt = Date.now();
  beat = next > beat ? next : beat * 0.82 + next * 0.18; // up at once, down slowly
  if (heights) bars = bars.map((old, i) => Math.max(heights[i] / 255, old * 0.86));
  breathe();
  if (isOpen('sound')) drawWave();
}
function breathe() {
  const strength = saved.breathe ? beat : 0;
  byId('light').style.opacity = (0.78 + strength * 0.22).toFixed(3);
  byId('orb').setAttribute('r', (3 + strength * 2.4).toFixed(2));
  byId('light').style.scale = (1 + strength * 0.035).toFixed(4);
  byId('halo').style.opacity = classList.contains('playing') && byId('stage').classList.contains('live') ? (strength * 0.5).toFixed(3) : 0;
}
// When nothing is heard, everything settles down.
setInterval(() => {
  if (Date.now() - heardAt < 200 || (beat < 0.01 && Math.max(...bars) < 0.01)) return;
  beat *= 0.8;
  bars = bars.map((bar) => bar * 0.8);
  breathe();
  if (isOpen('sound')) drawWave();
}, 60);

function drawWave() {
  const canvas = byId('wave');
  const [width, height] = [canvas.clientWidth, canvas.clientHeight];
  const ratio = window.devicePixelRatio;
  if (canvas.width !== Math.round(width * ratio)) [canvas.width, canvas.height] = [width * ratio, height * ratio];
  const paint = canvas.getContext('2d');
  paint.setTransform(ratio, 0, 0, ratio, 0, 0);
  paint.clearRect(0, 0, width, height);
  const x = (i) => (i / (bars.length - 1)) * width;
  const y = (i) => height - 3 - bars[i] ** 1.7 * (height - 8);
  paint.beginPath();
  paint.moveTo(0, y(0));
  for (let i = 1; i < bars.length; i++) {
    const middle = (x(i - 1) + x(i)) / 2;
    paint.bezierCurveTo(middle, y(i - 1), middle, y(i), x(i), y(i));
  }
  const { color } = getComputedStyle(canvas);
  paint.lineWidth = 3;
  paint.strokeStyle = paint.fillStyle = color;
  paint.stroke();
  paint.lineTo(width, height);
  paint.lineTo(0, height);
  paint.globalAlpha = 0.22;
  paint.fill();
  paint.globalAlpha = 1;
}

let devices = { names: [], usual: '' };
const shortName = (name) => name.match(/\((.+)\)$/)?.[1].replace(/\s*\((R|TM)\)/gi, '') ?? name; // "Speakers (Focusrite USB Audio)"
function setDevicesOpen(open) {
  byId('devices').hidden = !open;
  if (open) byId('devices').scrollIntoView({ block: 'nearest' });
  byId('device').setAttribute('aria-expanded', open);
  byId('device').lastChild.textContent = open ? t('סגירה') : t('החלפה');
}
function showDevices(next = devices) {
  if (next !== devices) hasDevices = true;
  devices = next;
  byId('device').children[1].textContent = shortName(saved.device || devices.usual) || t('ברירת המחדל');
  const choices = [...devices.names.map((name) => [name, shortName(name), '']), ['', t('מה ש־Windows בוחר'), '']];
  if (saved.device && !devices.names.includes(saved.device)) choices.unshift([saved.device, shortName(saved.device), t('מנותק')]);
  byId('devices').replaceChildren(
    ...choices.map(([name, label, note]) => {
      const isChosen = name === saved.device;
      const button = h('button', { type: 'button', 'aria-pressed': isChosen }, h('span', {}, h('bdi', {}, label), note && h('small', {}, note)));
      button.insertAdjacentHTML('beforeend', trust('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.500 4.500 4.500L19 7.500" /></svg>'));
      button.addEventListener('click', () => {
        save({ device: name });
        order('device', { name });
        showDevices();
        setDevicesOpen(false);
      });
      return button;
    })
  );
  showLost(state.isLost);
  showStatus();
}
byId('device').addEventListener('click', () => setDevicesOpen(byId('devices').hidden));
function showLost(isLost) {
  byId('lost').hidden = !isLost;
  if (classList.contains('lost') === Boolean(isLost)) return;
  classList.toggle('lost', Boolean(isLost));
  showStatus();
}

let flashTimer;
function setVolume(to, isQuiet) {
  save({ volume: Math.round(Math.max(0, Math.min(100, to))) });
  const text = `${saved.volume}%`;
  byId('volume').value = saved.volume;
  byId('volume').style.setProperty('--fill', text);
  byId('percent').textContent = text;
  classList.toggle('silent', saved.volume === 0);
  order('volume', { to: saved.volume });
  if (!isQuiet) flash(text);
}
function flash(text) {
  byId('flash').textContent = text;
  byId('flash').classList.add('on');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => byId('flash').classList.remove('on'), 700);
}
let loudBefore = 50;
function mute() {
  if (saved.volume) loudBefore = saved.volume;
  setVolume(saved.volume ? 0 : loudBefore);
}

// --- The icon next to the clock (../src/tray.js) ---

let trayKey = '';
function updateTray(hint) {
  const song = current() ? Object.values(names(current())).join(' · ') : '';
  const isPlaying = isStarted && state.isPlaying;
  const key = [song, isPlaying, saved.language, saved.keepsRunning].join('|');
  if (key === trayKey && !hint) return;
  trayKey = key;
  const words = { name: 'EasyTube', play: t('נגן'), pause: t('עצירה'), next: t('הבא'), back: t('הקודם'), open: t('פתיחה'), quit: t('יציאה') };
  bridge.tray({ song, isPlaying, keepsRunning: saved.keepsRunning, words, hint });
}
bridge.onOrder((order) => {
  if (order === 'hiding' || order === 'shown') {
    isAway = order === 'hiding';
    if (isAway) {
      setMini(false);
      setBig(false, true);
      if (!saved.knowsTray) {
        save({ knowsTray: true });
        updateTray(t('עדיין כאן, ליד השעון. ליציאה: לחיצה ימנית על האייקון'));
      }
    }
    return sendSound();
  }
  actions[order]?.();
});

// --- Settings ---

const QUALITIES = [[720, '720p'], [1080, '1080p'], [2160, '4K']];
function showSettings() {
  byId('panel-title').title = t('גרסה {0}', version);
  byId('help').hidden = !isOpen('settings');
  byId('language').replaceChildren(
    ...[['he', 'עברית'], ['en', 'EN']].map(([language, label]) => {
      const button = h('button', { type: 'button', lang: language, 'aria-pressed': language === saved.language }, label);
      button.addEventListener('click', () => setLanguage(language));
      return button;
    })
  );
  byId('quality').replaceChildren(
    ...QUALITIES.map(([quality, label]) => {
      const button = h('button', { type: 'button', 'aria-pressed': quality === saved.quality }, label);
      button.addEventListener('click', () => {
        save({ quality });
        order('quality', { to: quality });
        showSettings();
        toast(t('האיכות תשתנה מהשיר הבא'));
      });
      return button;
    })
  );
  byId('breathe').checked = saved.breathe;
  byId('skipping').checked = saved.skipping;
  byId('offering').checked = saved.offers;
  byId('closing').replaceChildren(
    ...[[true, 'ליד השעון', 'המוזיקה ממשיכה, והאפליקציה מחכה ליד השעון'], [false, 'סגירה מלאה', 'המוזיקה נעצרת והאפליקציה נסגרת']].map(([keepsRunning, label, help]) => {
      const button = h('button', { type: 'button', title: t(help), 'aria-pressed': keepsRunning === saved.keepsRunning }, t(label));
      button.addEventListener('click', () => {
        save({ keepsRunning });
        updateTray();
        showSettings();
        toast(t(help));
      });
      return button;
    })
  );
  byId('key-next').textContent = isEnglish ? '→' : '←';
  byId('key-back').textContent = isEnglish ? '←' : '→';
  byId('key-type').textContent = isEnglish ? 'A–Z' : 'א–ת';
  showStatus();
  showAccount();
  byId('heard-count').textContent = saved.recent.length;
}
function setLanguage(language) {
  save({ language });
  useLanguage(language);
  if (panel) byId('panel-title').textContent = t({ sound: 'צליל', settings: 'הגדרות' }[panel]);
  showPresets();
  showDevices();
  setDevicesOpen(false);
  showSettings();
  showAbout(words);
  if (words === 'looking') showLines('none', [t('מחפש את המילים…')]);
  setKind(kind, true);
  if (view === 'library') showLibrary();
  if (view === 'search' && isIdeas()) showIdeas();
  if (view === 'home') showHome();
  origin.isOld = true; // written in the other language
  showReturn();
  updateTray();
  showNext();
  fitTitle();
  active = -2;
  followLyrics();
}

byId('breathe').addEventListener('change', ({ target }) => {
  save({ breathe: target.checked });
  sendSound();
  breathe();
  showSettings();
});
byId('rows').addEventListener('scroll', () => (movedAt = performance.now()), { capture: true, passive: true }); // also a row that moves sideways
byId('offering').addEventListener('change', ({ target }) => {
  save({ offers: target.checked });
  showOffers();
});
byId('skipping').addEventListener('change', ({ target }) => {
  save({ skipping: target.checked });
  showSettings();
});
let version = '';
bridge.version().then((number) => {
  version = number;
  showSettings();
});

function forget() {
  const { recent, places } = saved;
  if (!recent.length) return;
  save({ recent: [], places: [] });
  showSettings();
  toast(t('הרשימה נוקתה'), t('ביטול'), () => {
    save({ recent, places });
    showSettings();
  });
}

// --- Messages ---

let toastTimer;
function toast(text, label, run, time = 5000) {
  const button = label && h('button', { type: 'button' }, label);
  button?.addEventListener('click', () => {
    run();
    byId('toast').hidden = true;
  });
  byId('toast').replaceChildren(h('span', {}, text), ...(button ? [button] : []));
  byId('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (byId('toast').hidden = true), time);
}

// --- Big screen and small player ---

let quietTimer;
function wake() {
  classList.remove('quiet');
  clearTimeout(quietTimer);
  if (classList.contains('big')) quietTimer = setTimeout(() => classList.add('quiet'), 2600);
}
// On the big screen the buttons leave at once, so what was put down is seen in its place.
let restedAt = 0;
function rest() {
  if (!classList.contains('big')) return;
  clearTimeout(quietTimer);
  restedAt = performance.now();
  classList.add('quiet');
}
let wantsBig = false;
const isBig = () => wantsBig;
const isMini = () => classList.contains('mini');
const pause = (time) => new Promise((done) => setTimeout(done, time));

// The size of the window changes behind a short dark moment, and everything in it takes its
// new place there too. Nobody sees the steps in between, and the music doesn't notice.
async function setBig(on, atOnce) {
  if (on === wantsBig || (on && !current())) return;
  wantsBig = on;
  if (on) know('big');
  if (on) goTo('now');
  noteChange(on);
  if (atOnce) {
    bridge.window('big', on);
    return placeBig();
  }
  classList.add('veiled');
  await pause(130);
  if (on !== wantsBig) return;
  bridge.window('big', on);
  const until = Date.now() + 700;
  while (Date.now() < until && false) await pause(16);
  if (on !== wantsBig) return;
  placeBig();
}
function placeBig() {
  classList.toggle('big', wantsBig);
  showAside();
  wake();
  order('light', { isWanted: !wantsBig });
  requestAnimationFrame(() => requestAnimationFrame(() => classList.remove('veiled')));
}
bridge.onBig((on) => !on && wantsBig && classList.contains('big') && setBig(false, true));

// Measures the four seconds after a change, so that a stall on some computer can be found.
function noteChange(on) {
  const startedAt = performance.now();
  const gaps = [];
  let last = startedAt;
  const from = state.time;
  order('watch', { time: 4000 });
  (function look(now) {
    if (now - last > 40) gaps.push([Math.round(last - startedAt), Math.round(now - last)]);
    last = Math.max(last, now);
    if (now - startedAt < 4000) return requestAnimationFrame(look);
    watched = (video) =>
      bridge.note({ at: new Date().toLocaleString('he'), version, on, ours: gaps, video, song: Number((state.time - from).toFixed(1)), isPlaying: state.isPlaying });
  })(startedAt);
}
let watched = null;
function setMini(on) {
  if (on && !current()) return;
  setBig(false, true);
  if (on) goTo('now');
  setPanel('');
  if (on) know('mini');
  classList.toggle('mini', on);
  bridge.window('mini', on);
}
// One click stops or plays, two open the big screen.
let clickTimer;
function clickScreen() {
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = null;
    return setBig(!isBig());
  }
  clickTimer = setTimeout(() => {
    clickTimer = null;
    toggle();
  }, 230);
}

byId('stage').addEventListener('click', clickScreen); // on the big screen no picture lies over it

// --- Buttons and keys ---

const actions = {
  play: toggle,
  next: () => step(1),
  back: () => step(-1),
  like,
  keep: () => openKeeper(current()),
  dislike: () => current() && dislike(),
  sing: () => setSing(!saved.sing),
  subs: () => setSubs(!saved.subs),
  sound: () => (isOpen('sound') ? leavePanel() : setPanel('sound')),
  settings: () => (isOpen('settings') ? leavePanel() : setPanel('settings')),
  closePanel: leavePanel,
  keys: () => {
    byId('keys').hidden = !byId('keys').hidden;
    byId('help').setAttribute('aria-expanded', !byId('keys').hidden);
    byId('keys').scrollIntoView({ block: 'nearest' });
  },
  otherDevice: () => {
    setPanel('sound');
    setDevicesOpen(true);
  },
  mute,
  forget,
  tips: againTips,
  account: () => (account.isConnected && !isConnecting ? disconnectAccount() : connectAccount()),
  openSong: () => wasDockMoved || goTo('now'),
  return: goBack,
  closeDock,
  playHero: () => hero && playFromHome(hero),
  againHome: () => showHome(),
  wordsSooner: () => shiftWords(-0.2),
  wordsLater: () => shiftWords(0.2),
  wordsAgain: () => {
    const { [current().id]: _, ...moves } = saved.moves;
    save({ moves });
    useWords('untimed', lines);
    if (saved.subs) subs = { id: '', cues: [] };
  },
  big: () => setBig(!isBig()),
  mini: () => setMini(!isMini()),
  minimize: () => bridge.window('minimize'),
  maximize: () => bridge.window('maximize'),
  close: () => bridge.window('close'),
};
// A click anywhere outside the panel closes it, and does nothing else. A button outside does
// its own work too, and the lines of the song and of the volume leave the panel open.
document.addEventListener('click', (event) => {
  const { target } = event;
  if (!panel || target.closest('#panel, #sheet, #toast, #tip, #tour, #lost, .win, input, [data-do=sound]')) return;
  if (target.closest('button')) return setPanel('');
  event.stopPropagation();
  const isFromElsewhere = panelPath.includes('place');
  setPanel('');
  if (isFromElsewhere) goBack();
}, true);
document.addEventListener('click', ({ target }) => {
  const button = target.closest('[data-do]');
  if (button) actions[button.dataset.do]();
});
document.querySelector('nav').addEventListener('click', ({ target }) => {
  const button = target.closest('button');
  if (button) goTo(button.dataset.view);
});
byId('seek').addEventListener('input', ({ target }) => {
  target.style.setProperty('--fill', `${(target.value / target.max) * 100}%`);
  byId('passed').textContent = clock(target.value);
});
byId('seek').addEventListener('change', ({ target }) => seek(Number(target.value)));
byId('volume').addEventListener('input', ({ target }) => setVolume(Number(target.value), true));
byId('lines').addEventListener('click', ({ target }) => {
  const at = [...byId('lines').children].indexOf(target);
  if (untimed[at]) {
    const { time } = untimed[at];
    useWords('timed', untimed);
    return moveWords(Math.round((exactTime() - time - 0.3) * 10) / 10); // the hand comes a little after the ear
  }
  const line = lines[at];
  if (line) seek(line.time + shift());
});
byId('query').addEventListener('input', ask);
document.addEventListener('pointermove', () => performance.now() - restedAt > 700 && wake());

// After the mouse, the keys belong to the song again. Otherwise the space bar would press the
// last button once more. Those who move with the Tab key keep their place.
document.addEventListener('pointerup', () => {
  setTimeout(() => !document.activeElement?.matches('input[type=text], #sheet *') && document.activeElement?.blur());
});
byId('upnext').addEventListener('click', () => {
  shownList = QUEUE;
  goTo('library');
});

// Backspace and the button on the side of the mouse
function stepOut() {
  if (isSheetOpen()) closeSheet();
  else if (panel) leavePanel();
  else if (isBig()) setBig(false);
  else if (view === 'now' && !isMini()) goBack();
  else if (view === 'search') closePage();
}
document.addEventListener('mouseup', (event) => {
  if (event.button !== 3) return;
  event.preventDefault();
  stepOut();
});

// The arrows move in the song. One after the other they add up, also before the player has moved.
let jump = { to: 0, at: 0, id: '' };
function jumpBy(seconds, isHeld) {
  if (!isStarted || !state.length) return;
  const now = performance.now();
  if (isHeld && now - jump.at < 90) return;
  const from = jump.id === current().id && now - jump.at < 900 ? jump.to : exactTime();
  know('arrows');
  jump = { to: Math.max(0, Math.min(state.length - 2, from + seconds)), at: now, id: current().id };
  seek(jump.to);
  flash(clock(jump.to));
  wake();
}

// The wheel goes from song to song, except over something that scrolls, and over the volume.
// One turn is one song, however long it rolls on. Whoever turned it by mistake and comes back
// is again in the middle of the song.
let roll = { at: 0, steppedAt: 0, sum: 0, isUsed: false, isOurs: false };
let leftSong = { id: '', time: 0, at: 0 };
document.addEventListener('wheel', (event) => {
  const now = performance.now();
  const isNew = now - roll.at > 160 || (roll.sum && Math.sign(roll.sum) !== Math.sign(event.deltaY));
  if (isNew) roll = { ...roll, sum: 0, isUsed: false, isOurs: view === 'now' }; // it may have begun in a list
  roll.at = now;
  if (view !== 'now' || !current() || event.ctrlKey || !event.deltaY || event.target.closest('#panel, #lyrics.plain')) return;
  if (event.target.closest('.volume')) return setVolume(saved.volume - Math.sign(event.deltaY) * 3);
  roll.sum += event.deltaY;
  if (!roll.isOurs || Math.abs(roll.sum) < 40 || now - roll.steppedAt < (roll.isUsed ? 500 : 250)) return;
  if (roll.isUsed && Math.abs(event.deltaY) < 80) return; // a touchpad glides on by itself
  roll = { at: now, steppedAt: now, sum: 0, isUsed: true, isOurs: true };
  rollTo(index + Math.sign(event.deltaY));
}, { passive: true });
function rollTo(at) {
  if (!queue[at]) return;
  know('wheel');
  const { id } = current();
  const { time } = state;
  const [last, ...before] = saved.recent;
  if (isStarted && Date.now() - startedAt < 4000 && last?.id === id) save({ recent: before }); // only passed by
  const isBack = queue[at].id === leftSong.id && Date.now() - leftSong.at < 20_000;
  playAt(at, isBack ? leftSong.time : undefined);
  leftSong = { id, time, at: Date.now() };
  wake();
}

document.addEventListener('keydown', (event) => {
  const { key, target } = event;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (isSheetOpen()) return key === 'Escape' && closeSheet();
  if (key === 'Escape') {
    if (isMini()) return setMini(false);
    if (isBig()) return setBig(false);
    if (panel) return leavePanel();
    if (view === 'search' && pages.length) return closePage();
    return view === 'now' ? setSing(false) : goTo('now');
  }
  if (view === 'search' && pages.length && target !== byId('query')) {
    if (target.closest('button') && key === 'Enter') return;
    if (key === 'ArrowDown' || key === 'ArrowUp') byId('page').scrollBy({ top: key === 'ArrowDown' ? 160 : -160, behavior: 'smooth' });
    else if (key === 'Enter') document.querySelector('#page .main')?.click();
    else if (key === 'Backspace') closePage();
    else if (/^[\p{L}\p{N}]$/u.test(key)) {
      byId('query').value = '';
      return byId('query').focus(); // the letter itself lands in the field, and closes the page
    } else return;
    return event.preventDefault();
  }
  if (view === 'search') {
    // Above the first song stands the artist.
    const isAtWho = byId('who').classList.contains('at');
    if (who && ((key === 'ArrowUp' && !picked) || (isAtWho && (key === 'ArrowDown' || key === 'Enter')))) {
      event.preventDefault();
      byId('who').classList.toggle('at', key === 'ArrowUp');
      byId('results').classList.toggle('waits', key === 'ArrowUp');
      return key === 'Enter' && openPage(who);
    }
    if (isIdeas() && !byId('query').value && key.startsWith('Arrow')) {
      event.preventDefault();
      const next = isEnglish ? 'ArrowRight' : 'ArrowLeft';
      pickIdea(picked + (key === 'ArrowDown' ? inRow() : key === 'ArrowUp' ? -inRow() : key === next ? 1 : -1));
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      pick(picked + (key === 'ArrowDown' ? 1 : -1));
    }
    if (key === 'Enter' && target === byId('query')) {
      const isAnswer = byId('query').value.trim() === asked || !byId('query').value.trim();
      if (event.shiftKey) return isAnswer && found[picked] && !found[picked].page && addSong(found[picked], true);
      if (isAnswer) choose(picked);
      else playWhenFound = true;
      if (!found.length) playWhenFound = true;
    }
    return;
  }
  if (target.matches('input')) return;
  if (view === 'home' && (key.startsWith('Arrow') || (key === 'Enter' && !target.closest('button')))) {
    event.preventDefault();
    return homeKey(key);
  }
  if (key === ' ') {
    if (target.closest('button')) return;
    event.preventDefault();
    toggle();
    wake();
  } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const way = (key === 'ArrowRight') === isEnglish ? 1 : -1; // as the line under the song runs
    if (!event.shiftKey) jumpBy(way * 5, event.repeat);
    else if (!event.repeat) step(way);
  }
  else if (key === 'ArrowUp') setVolume(saved.volume + 5);
  else if (key === 'ArrowDown') setVolume(saved.volume - 5);
  else if (key === 'Backspace') {
    event.preventDefault(); // it would delete the search that comes back
    stepOut();
  }
  else if (/^[\p{L}\p{N}]$/u.test(key) && !isMini()) {
    setBig(false);
    byId('query').value = '';
    know('type');
    goTo('search'); // the letter itself lands in the field
  }
});

// --- Start ---


state = { ...state, time: saved.time, length: current()?.length ?? 0 };
setLanguage(saved.language);
setSing(saved.sing);
canHoldSubs();
canMoveDock();
setSubs(saved.subs);
setVolume(saved.volume, true);
byId('panel').inert = true;
goTo('home');
showPresets();
showDevices();
showSong();
startStatus();
startPages();
startTips();
bridge.google('state').then(({ answer }) => {
  account = answer;
  showAccount();
});

// A new version is in place and waits for a restart. The song goes on from the same second.
bridge.onUpdate((kind) => {
  if (kind === 'file') return toast(t('יש גרסה חדשה'), t('להורדה'), () => bridge.download(), 20_000);
  toast(t('יש גרסה חדשה'), t('להפעיל עכשיו'), () => {
    if (isStarted) save({ time: state.time });
    bridge.restart();
  }, 20_000);
});
bridge.alive();

;
// The remote. Everything the mouse does on the computer, with four arrows, OK and Back.
// The pointer of the Magic Remote is a mouse, and works as there.

const BACK = 461;
const MEDIA = { 415: 'play', 19: 'pause', 10252: 'toggle', 413: 'stop', 417: 'forward', 412: 'rewind', 425: 'next', 424: 'previous', 33: 'next', 34: 'previous' };
const COLORS = { 403: 'like', 404: 'sing', 405: 'subs', 406: 'big' };
const typing = () => document.activeElement === byId('query') || document.activeElement?.matches?.('#mine input, #sheet input');
const focused = () => (document.activeElement && document.activeElement !== document.body && document.activeElement.closest('#app') ? document.activeElement : null);

const isSeen = (element) => {
  if (element.disabled || element.closest('[inert], [hidden]')) return false;
  const { width, height } = element.getBoundingClientRect();
  return width > 0 && height > 0 && getComputedStyle(element).visibility !== 'hidden';
};
const STOPS = 'button, input[type="checkbox"], #mine input, #songs li[data-id], #page li[data-id], #sheet input';
function stops() {
  const places = isSheetOpen() ? ['#sheet'] : panel ? ['#panel'] : ['#toast', '#lost', 'nav', 'header > .win:last-of-type', '#return', '#dock', `#${view}`];
  return places.flatMap((place) => [...document.querySelectorAll(place)]).flatMap((place) => [...(place.matches('button') ? [place] : []), ...place.querySelectorAll(STOPS)]).filter(isSeen);
}
function focusOn(element) {
  if (!element) return false;
  if (element.tabIndex < 0) element.tabIndex = -1;
  element.focus({ preventScroll: true, focusVisible: true });
  element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  return true;
}

// The nearest one on that side. What stands straight ahead comes before what is off to the side.
function nearest(from, way) {
  const isAcross = way === 'left' || way === 'right';
  let best = null;
  let least = Infinity;
  for (const element of stops()) {
    if (element === document.activeElement) continue;
    const to = element.getBoundingClientRect();
    const ahead = { left: from.left - to.right, right: to.left - from.right, up: from.top - to.bottom, down: to.top - from.bottom }[way];
    if (ahead < -8) continue;
    const aside = isAcross ? Math.max(0, to.top - from.bottom, from.top - to.bottom) : Math.max(0, to.left - from.right, from.left - to.right);
    const off = isAcross ? Math.abs(to.top + to.height / 2 - from.top - from.height / 2) : Math.abs(to.left + to.width / 2 - from.left - from.width / 2);
    const far = Math.max(0, ahead) + aside * 3 + off * 0.25;
    if (far < least) [best, least] = [element, far];
  }
  return best;
}
function move(way) {
  const at = focused();
  if (!at) return focusOn(panel || isSheetOpen() ? stops()[0] : null);
  // In a list the neighbour is known, however long it is.
  const row = at.closest('#songs li[data-id], .tracks li[data-id]');
  if (row && (way === 'up' || way === 'down')) {
    const next = way === 'up' ? row.previousElementSibling : row.nextElementSibling;
    if (next?.matches('li[data-id]')) return focusOn(next);
  }
  if (row === at && way === endSide()) return focusOn(row.querySelector('.extras button'));
  if (row && at !== row && way !== endSide() && !at.previousElementSibling) return focusOn(row);
  return focusOn(nearest(at.getBoundingClientRect(), way));
}
const endSide = () => (isEnglish ? 'right' : 'left');
// A question that is on the screen comes before the tabs.
const toTabs = () => focusOn([...document.querySelectorAll('#toast button')].find(isSeen) ?? document.querySelector(`nav [data-view="${view}"]`));

let restTimer;
function restLater() {
  clearTimeout(restTimer);
  restTimer = setTimeout(() => view === 'now' && !panel && focused()?.blur(), 7000);
}

// --- Every place in its own way ---

const arrows = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
const PLACES = {
  // The rows of the home know the arrows already.
  home(key) {
    if (key === 'ArrowUp' && pointed.row === 0) toTabs();
    else homeKey(key);
  },
  now(key, way, isHeld) {
    if (key === 'Enter') return toggle();
    if (way === 'up') return toTabs();
    if (way === 'down') return focusOn(document.querySelector('#deck .play'));
    jumpBy((way === 'right') === isEnglish ? 10 : -10, isHeld);
  },
  search(key, way) {
    if (pages.length) return focusOn(document.querySelector('#page .main') ?? document.querySelector('#page .leave'));
    const step = isIdeas() ? inRow() : 1;
    const isAcross = way === 'left' || way === 'right';
    if (key === 'Enter') return found.length && choose(picked);
    if (way === 'up' && picked < step) return isIdeas() ? byId('query').focus() : focusOn(who ? byId('who') : document.querySelector('#kinds [aria-pressed=true]'));
    if (isIdeas()) pickIdea(picked + (isAcross ? (way === endSide() ? 1 : -1) : way === 'down' ? step : -step));
    else if (isAcross) way === endSide() && focusOn(byId('results').children[picked]?.querySelector('.extras button'));
    else pick(picked + (way === 'down' ? 1 : -1));
  },
  library: () => focusOn(document.querySelector('#songs li[data-id]') ?? document.querySelector('#lists button')),
};

function press(event) {
  const { keyCode } = event;
  const key = event.key === 'Enter' || keyCode === 13 ? 'Enter' : ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'][keyCode - 37] ?? event.key;
  const way = arrows[key];
  wake();
  restLater();
  if (keyCode === BACK || key === 'GoBack' || key === 'Escape') return goOut();
  if (MEDIA[keyCode]) return media(MEDIA[keyCode]);
  if (COLORS[keyCode]) return current() && actions[COLORS[keyCode]]();
  if (typing()) {
    if (key === 'Enter' && isSheetOpen()) return document.querySelector('#sheet .main').click();
    if (way === 'down' || (key === 'Enter' && view === 'search')) {
      if (key === 'Enter' && !answered) playWhenFound = false;
      if (isSheetOpen()) return move('down');
      document.activeElement.blur();
      return view === 'library' && focusOn(document.querySelector('#mine li button') ?? document.querySelector('#songs li[data-id]'));
    }
    if (way === 'up') {
      if (isSheetOpen()) return move('up');
      document.activeElement.blur();
      return toTabs();
    }
    return false; // the letters belong to the field
  }
  const at = focused();
  if (key === 'Enter' && at) return at.click();
  if (way && isSheetOpen()) return move(way);
  if (way && (at || panel)) {
    // Down from the tabs goes back into the place itself.
    if (at?.closest('nav, header > .win, #return') && way === 'down' && !panel) {
      at.blur();
      if (view === 'search') return pages.length ? PLACES.search(key, way) : byId('query').focus();
      return view === 'library' ? PLACES.library() : view === 'now' ? PLACES.now('ArrowDown', 'down') : undefined;
    }
    // Above the results: the kinds, and the artist
    if (view === 'search' && at.closest('#kinds, #who') && (way === 'up' || way === 'down')) {
      const isKinds = at.closest('#kinds');
      if (way === 'up') return isKinds ? byId('query').focus() : focusOn(document.querySelector('#kinds [aria-pressed=true]'));
      return isKinds && who ? focusOn(byId('who')) : at.blur();
    }
    // Up and down out of the buttons under the song
    if (view === 'now' && !panel && at.closest('.controls') && way === 'up') return focusOn(document.querySelector('.feel button'));
    if (view === 'now' && !panel && at.closest('.feel') && way === 'up') return toTabs();
    if (view === 'now' && !panel && at.closest('.feel') && way === 'down') return focusOn(document.querySelector('#deck .play'));
    if (view === 'now' && !panel && way === 'down' && at.closest('#deck')) return at.blur();
    if (view === 'search' && at.closest('#results') && (way !== endSide() || !at.nextElementSibling)) return at.blur();
    return move(way);
  }
  if (way || key === 'Enter') return PLACES[view](key, way, event.repeat);
  return false;
}
function media(what) {
  if (what === 'forward' || what === 'rewind') return jumpBy(what === 'forward' ? 10 : -10);
  if (what === 'next' || what === 'previous') return rollTo(index + (what === 'next' ? 1 : -1));
  if (what === 'toggle' || state.isPlaying === (what !== 'play')) toggle();
}

// One place back each time. From the home, a second time closes the app.
let askedToLeave = 0;
function goOut() {
  if (isSheetOpen()) return closeSheet();
  if (typing()) return document.activeElement.blur();
  if (panel) return leavePanel();
  if (isBig()) return setBig(false);
  if (view === 'now') {
    goBack();
    return document.activeElement?.blur();
  }
  if (view === 'search' && pages.length) {
    closePage();
    return document.activeElement?.blur();
  }
  if (view !== 'home') return goTo('home');
  if (Date.now() - askedToLeave < 4000) return bridge.window('close');
  askedToLeave = Date.now();
  toast(t('עוד לחיצה אחת לסגירה'));
}

// Nothing of the remote reaches the hidden page of YouTube.
for (const type of ['keydown', 'keyup', 'keypress']) {
  window.addEventListener(type, (event) => {
    event.stopImmediatePropagation();
    if (type === 'keydown' && press(event) !== false) event.preventDefault();
  }, true);
}
window.addEventListener('popstate', (event) => event.stopImmediatePropagation(), true);

document.dispatchEvent(new Event('selah-room'));

}
document.body ? openRoom() : document.addEventListener('DOMContentLoaded', openRoom);
})