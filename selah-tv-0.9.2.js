(function (boot, policy) { // Selah 0.9.2 for LG TVs. Made by tools/tv/build.js
const VERSION = "0.9.2";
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

  async function search(text, purpose) {
    const songs = await ask('search', { query: text, params: ONLY_VIDEOS })
      .then((data) => find(data, 'videoRenderer').map(toSong).filter(({ id, length }) => id && length), () => null);
    say('results', { text, songs, purpose });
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
  async function listSongs(id) {
    return find(await browse({ browseId: id }), 'musicResponsiveListItemRenderer').map((item) => {
      const [title = '', author = ''] = (item.flexColumns ?? []).map((part) => textOf(part.musicResponsiveListItemFlexColumnRenderer?.text));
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
    search: ({ text, purpose }) => search(text, purpose),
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
document.head.append(Object.assign(document.createElement('style'), { textContent: "/* A dark room lit by the song. Every color comes from one hue: that of the picture. */\n@property --hue { syntax: '<number>'; inherits: true; initial-value: 40; }\n:root {\n  --hue: 40;\n  --room: oklch(0.15 0.03 var(--hue));\n  --raised: oklch(0.27 0.045 var(--hue));\n  --lifted: oklch(0.36 0.06 var(--hue));\n  --light: oklch(0.85 0.14 var(--hue));\n  --on-light: oklch(0.2 0.05 var(--hue));\n  --text: oklch(0.975 0.01 var(--hue));\n  --soft: oklch(0.82 0.035 var(--hue));\n  --move: 0.7s cubic-bezier(0.25, 0.9, 0.25, 1);\n  --screen: min(66vw, calc((100vh - 495px) * 16 / 9));\n  --text-side: right; /* also for a name in the other language */\n  --panel: min(38vw, 660px);\n  --deck: max(var(--screen), min(930px, calc(100vw - 60px)));\n  --peek: clamp(315px, 19vw, 450px); /* the small window in the corner */\n  --side: 1; /* the side the room is read from: 1 is right, -1 is left */\n  color-scheme: dark;\n  transition: --hue 1s;\n}\n.steady { transition: none; }\n[dir='ltr'] { --side: -1; --text-side: left; }\n* { box-sizing: border-box; min-width: 0; }\n#selah { overflow: hidden; background: #000; color: var(--text); font: 400 24px/1.45 'Noto Sans Hebrew', 'Segoe UI', sans-serif; user-select: none; }\nbutton, input { font: inherit; color: inherit; }\nbutton { padding: 0; border: 0; background: none; cursor: pointer; }\nh1, h2, p, ul { margin: 0; padding: 0; list-style: none; }\ncanvas { display: block; }\nsvg { display: block; width: 36px; height: 36px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }\n:focus-visible { outline: 3px solid var(--text); outline-offset: 4.5px; }\n[hidden] { display: none !important; }\n\n/* --- Opening: the two lights of the icon go on, one after the other. The app is already\n   working behind them. --- */\n#splash { direction: ltr; position: fixed; z-index: 99; inset: 0; display: flex; align-items: center; justify-content: center; gap: 69px; padding-bottom: 9vh; background: #0b0c10; pointer-events: none; animation: splash 0.55s 1.35s both ease-in; }\n#splash i { position: relative; width: 123px; height: 324px; border-radius: 148.5px; background: linear-gradient(#ffcf4d, #ff8f45 45%, #ff1f3d); box-shadow: inset -9px 0 18px -7px #ff8ad8, 0 0 135px #ff5a3a88; animation: lamp-on 0.7s 0.12s both; }\n#splash i::after { content: ''; position: absolute; top: calc(100% + 27px); left: -4px; right: -4px; height: 100%; border-radius: 148.5px; background: inherit; transform: scaleY(-1); filter: blur(12px); opacity: 0.55; mask: linear-gradient(transparent 48%, #000); }\n#splash i + i { background: linear-gradient(#86eaff, #49a8ff 45%, #1a2cff); box-shadow: inset 13.5px 0 18px -7px #d79bff, 0 0 135px #2f6bff88; animation-delay: 0.42s; }\n@keyframes lamp-on { 0% { opacity: 0.05; } 14% { opacity: 0.75; } 24% { opacity: 0.2; } 45%, to { opacity: 1; } }\n@keyframes splash { from { opacity: 1; } to { opacity: 0; transform: scale(1.12); visibility: hidden; } }\n\n/* The dark moment while the window changes its size */\n#veil { position: fixed; z-index: 90; inset: 0; background: #000; opacity: 0; pointer-events: none; transition: opacity 0.26s; }\n.veiled #veil { opacity: 1; transition-duration: 0.11s; }\n.veiled :is(#wall, .tv, #deck, .view, #names) { transition: none; }\n\n/* --- The window --- */\n#app { position: absolute; inset: 0; overflow: clip; background: var(--room); }\n/* Blurred while small and then enlarged: the same look for a fraction of the work. */\n#light { position: absolute; top: -12%; left: -12%; width: 15.5%; height: 15.5%; transform: scale(8); transform-origin: 0 0; filter: blur(18px) saturate(1.5) brightness(var(--glow, 1)); opacity: 0.85; }\n#shade { position: absolute; inset: 0; background: linear-gradient(color-mix(in oklch, var(--room) 62%, transparent), transparent 165px), radial-gradient(ellipse 90% 75% at 50% 34%, transparent 35%, color-mix(in oklch, var(--room) 55%, transparent) 100%), linear-gradient(transparent 46%, color-mix(in oklch, var(--room) 84%, transparent) 84%); transition: background-color 0.5s; }\n.away #shade { background-color: color-mix(in oklch, var(--room) 74%, transparent); }\n\n/* The window is moved by its top edge. */\nheader { -webkit-app-region: drag; position: absolute; z-index: 5; inset: 0 0 auto; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; height: 90px; padding: 0 33px; transition: opacity 0.4s; }\nheader button { -webkit-app-region: no-drag; }\nnav { display: flex; gap: 9px; }\nnav button { min-height: 66px; padding: 0 24px; border-radius: 148.5px; color: var(--soft); font-size: 25.5px; transition: color 0.2s, background 0.2s; }\nnav button:hover { color: var(--text); }\nnav button[aria-current] { color: var(--text); font-weight: 700; background: rgb(255 255 255 / 0.1); }\n.win { display: flex; gap: 3px; margin-inline: -12px; }\n.win:last-child { justify-self: end; }\n.win button { display: grid; place-items: center; width: 66px; height: 60px; border-radius: 15px; color: var(--soft); }\n.win button:hover { background: rgb(255 255 255 / 0.12); color: var(--text); }\n.win .close:hover { background: #d13438; color: #fff; }\n.win svg { width: 25.5px; height: 25.5px; }\n/* From the song back to the search or the list it was picked from */\n#return { position: absolute; top: 12px; inset-inline-start: 237px; display: flex; align-items: center; gap: 13.5px; max-width: min(420px, calc(50vw - 495px)); height: 66px; padding-inline: 9px 27px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 24px; font-weight: 600; transition: background 0.2s, color 0.2s, opacity 0.3s, transform var(--move), visibility 0s; }\n#return svg { flex: none; width: 48px; height: 48px; padding: 10.5px; border-radius: 50%; background: var(--light); color: var(--on-light); stroke-width: 2.4; transition: transform 0.25s; }\n#return span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#return:hover { background: rgb(255 255 255 / 0.2); }\n#return:hover svg { transform: translateX(calc(4.5px * var(--side))); }\n.away #return { visibility: hidden; opacity: 0; transform: translateX(calc(-14px * var(--side))); transition: opacity 0.2s, transform var(--move), visibility 0s 0.2s; }\n[dir='ltr'] #return { inset-inline-start: 168px; }\n[dir='ltr'] #return svg { scale: -1 1; }\n\n/* In English the room is mirrored, but Windows keeps its buttons on the right. */\n[dir='ltr'] .win:first-child { flex-direction: row-reverse; justify-self: end; order: 3; }\n[dir='ltr'] nav { order: 2; }\n[dir='ltr'] .win:last-child { justify-self: start; }\n[dir='ltr'] :is([data-do='back'], [data-do='next']) svg { transform: scaleX(-1); }\n\n/* --- Now playing: screens hanging in the room --- */\n.view { position: absolute; inset: 90px 0 0; transition: opacity 0.4s, transform var(--move), visibility 0s; }\n.view[inert] { visibility: hidden; opacity: 0; transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s; }\n#now[inert] { transform: scale(0.94); }\n/* It fades only when it is left. Coming from the corner of the home it would show up large for a moment. */\n#selah:not(.leaving) #now[inert] { transition: none; }\n#wall { position: absolute; top: 9px; left: 50%; width: var(--screen); aspect-ratio: 16 / 9; margin-left: calc(var(--screen) / -2); perspective: 2250px; transition: transform var(--move); }\n.tv { position: absolute; inset: 0; overflow: hidden; border-radius: 27px; background: var(--raised); cursor: pointer; transition: transform var(--move), opacity 0.6s, filter 0.6s; }\n.tv img { display: block; width: 100%; height: 100%; object-fit: cover; }\n/* The real video waits under the picture of the song, and is uncovered once it plays. */\n#stage { position: absolute; z-index: 2; inset: 0; overflow: hidden; border-radius: 27px; background: #000; box-shadow: 0 45px 135px rgb(0 0 0 / 0.5); opacity: 0; }\n/* The page in it always keeps one size and is only scaled. When its size changed, YouTube\n   laid everything out again and the video stood still for a moment. */\n#stage webview { position: absolute; top: 0; left: 0; width: var(--page); height: calc(var(--page) * 0.5625); transform: scale(var(--scale, 1)); transform-origin: 0 0; pointer-events: none; } /* the mouse belongs to this window, not to the page */\n#stage.live { opacity: 1; }\n/* Films come with black bars above and below. The screen on the wall is cut to the picture. */\n#selah:not(.big, .mini) :is(#stage, .tv) { clip-path: inset(var(--bars, 0%) 0 round 27px); }\n.tv[data-pos='0'].live { opacity: 0; transition: transform var(--move), opacity 0.35s; }\n.tv[data-pos='0'] { z-index: 3; box-shadow: 0 45px 135px rgb(0 0 0 / 0.5); }\n.tv[data-pos='1'] { transform: translateX(calc(-89% * var(--side))) rotateY(calc(26deg * var(--side))) scale(0.66); filter: brightness(0.5); }\n.tv[data-pos='-1'] { transform: translateX(calc(89% * var(--side))) rotateY(calc(-26deg * var(--side))) scale(0.66); filter: brightness(0.5); }\n.tv:is([data-pos='1'], [data-pos='-1']):hover { filter: brightness(0.85); }\n.tv[data-pos='2'] { transform: translateX(calc(-150% * var(--side))) scale(0.5); opacity: 0; pointer-events: none; }\n.tv[data-pos='-2'] { transform: translateX(calc(150% * var(--side))) scale(0.5); opacity: 0; pointer-events: none; }\n/* The light behind the screen, moved by the bass */\n#halo { position: absolute; z-index: 1; inset: calc(6% + var(--bars, 0%) * 0.56) 3%; border-radius: 90px; background: var(--light); filter: blur(69px); opacity: 0; }\n#floor { position: absolute; top: calc(100% + 7.5px); translate: 0 calc(var(--bars, 0%) / -0.46); left: 0; width: 100%; height: 46%; transform: scaleY(-1); filter: blur(18px); opacity: 0.5; mask: linear-gradient(transparent 20%, #000) no-repeat, linear-gradient(to right, transparent, #000 12% 88%, transparent) no-repeat; mask-composite: intersect; }\n\n#deck { position: absolute; left: 50%; bottom: 30px; width: var(--screen); min-width: min(930px, calc(100vw - 60px)); transform: translateX(-50%); transition: opacity 0.4s, transform var(--move); }\n/* Next to an open panel the names move over, so the panel may use the whole height. */\n#names { transition: padding var(--move); }\n.open:not(.big) #names { padding-inline-start: max(0px, calc(4vw + var(--panel) + 39px - (100vw - var(--deck)) / 2)); }\n#title { text-align: var(--text-side); font-size: calc(clamp(60px, 5.6vw, 123px) * var(--fit, 1)); font-weight: 900; font-stretch: 62.5%; line-height: 0.95; letter-spacing: -0.01em; text-shadow: 0 3px 45px rgb(0 0 0 / 0.35); margin-bottom: -0.14em; padding-bottom: 0.2em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#artist { margin-top: 6px; overflow: hidden; color: var(--text); font-size: 33px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }\n.swap { animation: swap 0.6s cubic-bezier(0.2, 0.9, 0.3, 1); }\n@keyframes swap { from { opacity: 0; transform: translateY(27px); } }\n.line { appearance: none; display: block; width: 100%; height: 36px; margin: 0; background: linear-gradient(to left, var(--light) var(--fill, 0%), rgb(255 255 255 / 0.22) var(--fill, 0%)) center / 100% 6px no-repeat; cursor: pointer; }\n[dir='ltr'] .line { background-image: linear-gradient(to right, var(--light) var(--fill, 0%), rgb(255 255 255 / 0.22) var(--fill, 0%)); }\n.line::-webkit-slider-thumb { appearance: none; width: 22.5px; height: 22.5px; border-radius: 50%; background: var(--text); transform: scale(0); transition: transform 0.15s; }\n.line:is(:hover, :focus-visible)::-webkit-slider-thumb { transform: none; }\n.time { display: grid; grid-template-columns: auto 1fr auto; gap: 21px; align-items: center; margin-top: 18px; color: var(--soft); font-size: 21px; font-variant-numeric: tabular-nums; }\n.controls { display: grid; grid-template-columns: 1fr auto 1fr; gap: 24px; align-items: center; margin-top: 12px; }\n.tools [data-do='like'][aria-pressed='true'] { background: none; color: var(--light); }\n[data-do='like'][aria-pressed='true'] svg { fill: currentColor; }\n.transport { display: flex; align-items: center; gap: 27px; }\n.transport button { display: grid; place-items: center; width: 72px; height: 72px; border-radius: 50%; transition: background 0.15s, color 0.15s, transform 0.15s; }\n.transport button:not(.play):hover { background: rgb(255 255 255 / 0.13); }\n.transport svg { width: 45px; height: 45px; fill: currentColor; stroke: none; }\n.transport .play { width: 99px; height: 99px; background: var(--light); color: var(--on-light); }\n.play:hover { transform: scale(1.06); }\n.play:active { transform: scale(0.95); }\n.playing .if-paused, #selah:not(.playing) .if-playing { display: none; }\n.tools { display: flex; gap: 3px; margin-inline-start: -10px; }\n.tools button { display: grid; justify-items: center; gap: 6px; min-width: 93px; padding: 12px 9px 10.5px; border-radius: 24px; color: var(--soft); font-size: 19.5px; line-height: 1.1; transition: background 0.15s, color 0.15s; }\n.tools button:hover { background: rgb(255 255 255 / 0.12); color: var(--text); }\n.tools button:is([aria-pressed='true'], [aria-expanded='true']) { color: var(--light); }\n\n/* The volume: always in sight, with its number */\n.volume { display: flex; align-items: center; gap: 15px; justify-self: end; width: min(345px, 100%); }\n.volume button { display: grid; flex: none; place-items: center; width: 66px; height: 66px; border-radius: 50%; }\n.volume button:hover { background: rgb(255 255 255 / 0.12); }\n.volume output { flex: none; width: 3.1em; font-size: 25.5px; font-weight: 700; font-variant-numeric: tabular-nums; text-align: end; }\n.silent .if-heard, #selah:not(.silent) .if-silent { display: none; }\n/* and large for a moment while it changes */\n#flash { position: absolute; z-index: 4; top: 50%; left: 50%; padding: 6px 51px 15px; border-radius: 51px; background: rgb(0 0 0 / 0.55); font-size: 126px; font-weight: 900; font-stretch: 75%; line-height: 1.15; opacity: 0; transform: translate(-50%, -50%) scale(0.92); transition: opacity 0.35s, transform 0.35s; pointer-events: none; }\n#flash.on { opacity: 1; transform: translate(-50%, -50%); transition-duration: 0.08s; }\n\n/* What comes next, under the screen on the side */\n#upnext { position: absolute; top: calc(var(--screen) * 0.5625 * 0.845 + 33px); inset-inline-end: 36px; display: grid; gap: 3px; width: calc((100vw - var(--screen)) / 2 - 84px); text-align: start; transition: opacity 0.3s; }\n#upnext small { color: var(--soft); font-size: 21px; }\n#upnext b { text-align: var(--text-side); display: -webkit-box; overflow: hidden; font-size: 25.5px; line-height: 1.25; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n/* Subtitles: what was said already is bright, and the rest waits. #subs is the part of the\n   picture that is seen, and they stay whole in it wherever they were dragged and whatever\n   their size: --x is the place of their middle, --y is 0 at the top and 1 at the bottom. */\n#subs { --room: 0px; position: absolute; z-index: 4; inset: var(--bars, 0%) 0; container-type: size; pointer-events: none; }\n#sub { --size: 1; --low: calc(100cqh - 100% - var(--screen) * 0.028); --want: var(--low); position: absolute; top: 0; left: 0; width: max-content; max-width: 88cqw; padding: 0.22em 0.7em 0.32em; border-radius: 0.5em; background: rgb(8 9 12 / 0.8); font-size: max(18px, calc(clamp(25.5px, var(--screen) * 0.0275, 87px) * var(--size))); font-weight: 600; line-height: 1.32; text-align: center; translate: clamp(1cqw, var(--x, 0.5) * 100cqw - 50%, 99cqw - 100%) max(0px, min(var(--want), 100cqh - 100% - var(--room))); pointer-events: auto; cursor: grab; touch-action: none; transition: translate 0.35s cubic-bezier(0.2, 0.8, 0.2, 1); }\n#sub.placed { --want: calc((100cqh - 100%) * var(--y)); }\n#sub p { text-wrap: balance; }\n#sub span { color: rgb(255 255 255 / 0.46); }\n#sub .said { color: #fff; }\n/* Under the mouse they show that they can be moved, and made larger from every corner */\n#sub::after { content: ''; position: absolute; inset: 0; border-radius: inherit; box-shadow: 0 0 0 2.25px rgb(255 255 255 / 0.55); opacity: 0; transition: opacity 0.15s; pointer-events: none; }\n#sub i { position: absolute; z-index: 1; width: 39px; height: 39px; margin: -13px; opacity: 0; transition: opacity 0.15s; cursor: nwse-resize; }\n#sub i::after { content: ''; position: absolute; inset: 10.5px; border-radius: 50%; background: #fff; box-shadow: 0 1.5px 9px rgb(0 0 0 / 0.5); transition: transform 0.15s; }\n#sub i:hover::after { transform: scale(1.25); }\n#sub i:nth-of-type(1) { top: 0; left: 0; }\n#sub i:nth-of-type(2) { top: 0; left: 100%; cursor: nesw-resize; }\n#sub i:nth-of-type(3) { top: 100%; left: 100%; }\n#sub i:nth-of-type(4) { top: 100%; left: 0; cursor: nesw-resize; }\n#sub:hover::after, #sub:hover i, .holding #sub::after, .holding #sub i { opacity: 1; }\n.big.quiet:not(.holding) #sub { cursor: none; }\n.big.quiet:not(.holding) #sub::after, .big.quiet:not(.holding) #sub i { opacity: 0; }\n.holding #sub { cursor: grabbing; transition: none; }\n/* a line down the middle, when they are exactly on it */\n#subs::before { content: ''; position: absolute; inset: 0 calc(50% - 1.13px); background: linear-gradient(transparent, rgb(255 255 255 / 0.5) 20% 80%, transparent); opacity: 0; }\n.holding.centred #subs::before { opacity: 1; }\n.offering #subs { --room: calc(var(--screen) * 0.228); }\n.big #subs { inset: calc((var(--screen) * 0.5625 - 100vh) / 2) calc((var(--screen) - 100vw) / 2); }\n.big #sub { --low: calc(94cqh - 100%); }\n.big:not(.quiet) #subs { --room: calc(393px + 6vh); }\n.big.offering #subs { --room: calc(375px + 22vw * 0.5625 + 6vh); }\n.big.holding #subs { --room: 0px; }\n.big.holding #deck { opacity: 0; }\n.mini #subs { inset: 0; }\n.mini #sub { --x: 0.5 !important; --size: 1 !important; --want: calc(100cqh - 100% - 15px); pointer-events: none; }\n.mini:hover #subs { opacity: 0; }\n\n/* Before the end of a song: what comes next, and two other ways to go on */\n#offers { --gap: clamp(15px, calc(var(--screen) * 0.016), 36px); position: absolute; z-index: 4; inset: auto 0 var(--bars, 0%); display: flex; justify-content: center; gap: var(--gap); padding: calc(var(--screen) * 0.09) 5% calc(var(--screen) * 0.022); border-radius: 0 0 27px 27px; background: linear-gradient(transparent, rgb(0 0 0 / 0.86) 62%); opacity: 0; pointer-events: none; transition: opacity 0.5s; }\n.offering #offers { opacity: 1; pointer-events: auto; }\n#offers button { flex: 0 1 calc(var(--screen) * 0.2); text-align: start; opacity: 0.72; transform: translateY(39px); transition: opacity 0.3s, transform var(--move); }\n.offering #offers button { transform: none; }\n.offering #offers button:nth-child(2) { transition-delay: 0s, 0.07s; }\n.offering #offers button:nth-child(3) { transition-delay: 0s, 0.14s; }\n#offers button:is(:hover, :focus-visible, [aria-pressed='true']) { opacity: 1; }\n#offers i { position: relative; display: block; overflow: hidden; aspect-ratio: 16 / 9; margin-bottom: 13.5px; border-radius: 18px; box-shadow: 0 0 0 0 var(--light); transition: box-shadow 0.25s; }\n#offers button:not([aria-pressed='true']):hover i { box-shadow: 0 0 0 3px rgb(255 255 255 / 0.55); }\n#offers [aria-pressed='true'] i { box-shadow: 0 0 0 4.5px var(--light); }\n#offers img { display: block; width: 100%; height: 100%; object-fit: cover; }\n/* The time that is left, on the one that comes next */\n#offers i::after { content: ''; position: absolute; inset: auto 0 0; height: 7.5px; background: linear-gradient(var(--light) 0 0) right / var(--left, 0%) 100% no-repeat rgb(0 0 0 / 0.55); opacity: 0; transition: background-size 0.3s linear, opacity 0.25s; }\n[dir='ltr'] #offers i::after { background-position: left; }\n#offers [aria-pressed='true'] i::after { opacity: 1; }\n#offers :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#offers b { font-size: clamp(21px, calc(var(--screen) * 0.0165), 37.5px); line-height: 1.25; color: #fff; }\n#offers span { color: rgb(255 255 255 / 0.72); font-size: clamp(18.75px, calc(var(--screen) * 0.013), 28.5px); }\n\n#upnext:hover b { text-decoration: underline; text-underline-offset: 6px; }\n@media (max-width: 1620px) { #upnext { display: none; } }\n\n/* A song that is still loading */\n.waiting .play { animation: breathe 0.8s infinite alternate ease-in-out; }\n@keyframes breathe { to { opacity: 0.55; } }\n/* Lyrics: the screen steps aside */\n#lyrics { position: absolute; top: 0; inset-inline-start: 5vw; width: 37vw; height: calc(var(--screen) * 0.5625); overflow: hidden; opacity: 0; visibility: hidden; transform: translateX(calc(60px * var(--side))); mask: linear-gradient(transparent, #000 14% 82%, transparent); transition: opacity 0.4s, transform var(--move), visibility 0s 0.4s; }\n#lines { transition: transform 0.6s cubic-bezier(0.25, 0.9, 0.25, 1); }\n#lines p { text-align: var(--text-side); padding: 10.5px 0; font-size: clamp(36px, 3vw, 66px); font-weight: 800; font-stretch: 75%; line-height: 1.1; text-wrap: balance; color: rgb(255 255 255 / 0.32); transition: color 0.35s; cursor: pointer; }\n#lines p[data-part]:not(:first-child) { margin-top: 0.6em; }\n#lines p.past { color: rgb(255 255 255 / 0.5); }\n#lines p.on { color: var(--text); }\n#lyrics.plain { overflow-y: auto; scrollbar-width: none; }\n#lyrics.plain p { padding: 3px 0; font-size: 33px; font-weight: 500; font-stretch: 100%; color: var(--text); cursor: default; }\n#lyrics.untimed p { padding: 7.5px 0; font-size: 39px; cursor: pointer; }\n#lyrics.untimed p:hover { color: var(--light); }\n#lyrics.none p { margin-top: 20%; color: var(--soft); cursor: default; }\n#lyrics.none { mask: none; }\n#about { position: absolute; top: calc(var(--screen) * 0.5625 + 3px); inset-inline-start: 5vw; display: flex; align-items: center; gap: 6px; color: var(--soft); font-size: 20.25px; opacity: 0; visibility: hidden; }\n.sing #about { opacity: 1; visibility: visible; }\n#about button { min-height: 54px; padding: 0 18px; border-radius: 148.5px; }\n#about button:hover { background: rgb(255 255 255 / 0.12); color: var(--text); }\n.sing #lyrics { opacity: 1; visibility: visible; transform: none; transition: opacity 0.5s 0.15s, transform var(--move); }\n.aside #wall { transform: translateX(calc(-22vw * var(--side))) scale(0.74); }\n.aside :is(#floor, #upnext) { opacity: 0; pointer-events: none; }\n.aside.big #wall { transform: translateY(-50%); }\n.aside .tv:not([data-pos='0']) { opacity: 0; pointer-events: none; }\n\n/* Big screen */\n.big { --screen: max(100vw, calc(100vh * 16 / 9)); }\n.big #now { inset: 0; }\n.big #wall { top: 50%; transform: translateY(-50%); transition: none; }\n.big #stage { border-radius: 0; }\n.big .tv { border-radius: 0; }\n/* Here the picture of the song would cover everything for a moment, over a video that already\n   plays. So one video goes dark and the next one comes out of the dark. */\n.big.started .tv { display: none; }\n.big #stage.live { transition: opacity 0.3s; }\n.big .tv:not([data-pos='0']), .big :is(#floor, #upnext, #halo, #light, #shade) { display: none; }\n.big :is(#lyrics, #about) { visibility: hidden; }\n.big header { opacity: 0; pointer-events: none; }\n.big #deck { width: min(1650px, calc(100vw - 120px)); bottom: 51px; }\n.big.quiet { cursor: none; }\n.big.quiet #deck { opacity: 0; transform: translate(-50%, 45px); }\n.big #now::after { content: ''; position: absolute; pointer-events: none; inset: 40% 0 0; background: linear-gradient(transparent, rgb(0 0 0 / 0.7)); transition: opacity 0.4s; }\n.big.quiet #now::after { opacity: 0; }\n.big #deck { z-index: 2; }\n/* The ideas stand above the buttons, in one place whether the buttons are in sight or not. */\n.big #offers { inset: auto 0 calc((var(--screen) * 0.5625 - 100vh) / 2); padding: 16vh 5% 264px; border-radius: 0; }\n.big #offers button { flex-basis: min(450px, 21vw); }\n.big.offering #names { visibility: hidden; }\n.big.offering #now::after { display: none; } /* they bring their own shade */\n\n/* The panel for the sound and for the settings. It stands beside the screen, never on it. */\n/* Graphite and white, whatever song is playing. Color is kept for what the lights say. */\n#panel { --raised: #24262c; --lifted: #30333b; --light: #fff; --on-light: #15161a; --text: #f5f6f8; --soft: #9ea3ae; position: absolute; z-index: 6; top: 9px; inset-inline-start: 4vw; display: grid; gap: 21px; align-content: start; width: var(--panel); max-height: calc(100vh - 90px - 201px); padding: 24px 36px 24px; overflow-y: auto; scrollbar-width: none; border-radius: 42px; background: #15161a; color: var(--text); box-shadow: 0 36px 120px rgb(0 0 0 / 0.45), inset 0 0 0 1.5px rgb(255 255 255 / 0.06); opacity: 0; visibility: hidden; transform: translateX(calc(60px * var(--side))); transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s; }\n.open #panel { opacity: 1; visibility: visible; transform: none; transition: opacity 0.35s 0.08s, transform var(--move); }\n.open :is(#lyrics, #about) { opacity: 0; visibility: hidden; }\n#panel > header { all: unset; display: flex; align-items: center; gap: 3px; margin-bottom: -8px; }\n#panel h2 { flex: 1; font-size: 42px; font-weight: 900; font-stretch: 75%; line-height: 1.1; }\n#panel h3 { margin: 0 0 12px; color: var(--soft); font-size: 22.5px; font-weight: 500; }\n#panel > header button { display: grid; color: var(--soft); place-items: center; width: 66px; height: 66px; margin-inline-end: -10px; border-radius: 50%; }\n#panel > header button:is(:hover, [aria-expanded='true']) { color: var(--text); }\n#panel > header button:hover { background: rgb(255 255 255 / 0.14); }\n#panel > header .leave { width: 60px; height: 60px; margin-inline: -2px 18px; background: var(--light); color: var(--on-light); transition: background 0.2s; }\n#panel > header .leave:hover { background: #d9dce3; color: var(--on-light); }\n.leave svg { transition: transform 0.25s; }\n#panel .leave svg { width: 30px; height: 30px; stroke-width: 2.4; }\n#panel .leave:hover svg { transform: translateX(calc(4.5px * var(--side))); }\n[dir='ltr'] #panel .leave svg { scale: -1 1; }\n.open #return { visibility: hidden; opacity: 0; } /* the panel has its own */\n#panel section { display: grid; gap: 21px; }\n#wave { width: 100%; height: 144px; color: var(--light); }\n.presets { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }\n.presets button, .choices button { border-radius: 24px; background: var(--raised); transition: background 0.2s, color 0.2s; }\n.presets button { display: grid; justify-items: center; gap: 7.5px; padding: 16.5px 6px 13.5px; }\n.presets svg { width: 78px; height: 36px; stroke-width: 2.4; }\n:is(.presets, .choices) button:hover { background: #3b3f49; }\n:is(.presets, .choices) button[aria-pressed='true'] { background: var(--light); color: var(--on-light); font-weight: 700; }\n.choices { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 12px; }\n.choices button { min-height: 69px; }\n.device { display: flex; align-items: center; gap: 18px; width: 100%; min-height: 72px; text-align: start; }\n.device i { flex: none; width: 15px; height: 15px; border-radius: 50%; background: #54d08a; }\n.device b { flex: 1; overflow: hidden; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }\n.device span { color: var(--soft); }\n.device:hover span { color: var(--text); }\n.lost .device i { background: #ffb224; }\n#devices { display: grid; }\n#devices button { display: flex; align-items: center; justify-content: space-between; min-height: 69px; margin: 0 -10px; padding: 0 15px; border-radius: 19.5px; text-align: start; }\n#devices button:hover { background: var(--lifted); }\n#devices small { margin-inline-start: 15px; color: var(--soft); font-size: 21px; }\n#devices svg { width: 30px; height: 30px; color: var(--light); }\n#devices button:not([aria-pressed='true']) svg { display: none; }\n.row { display: flex; align-items: center; justify-content: space-between; gap: 24px; min-height: 81px; cursor: pointer; }\n.rows { display: grid; gap: 3px; }\ninput[role='switch'] { appearance: none; position: relative; flex: none; width: 69px; height: 40.5px; margin: 0; border-radius: 21px; background: rgb(255 255 255 / 0.25); cursor: pointer; transition: background 0.2s; }\ninput[role='switch']::before { content: ''; position: absolute; top: 4.5px; inset-inline-start: 4.5px; width: 31.5px; height: 31.5px; border-radius: 50%; background: #fff; transition: inset-inline-start 0.2s; }\ninput[role='switch']:checked { background: var(--light); }\ninput[role='switch']:checked::before { inset-inline-start: 33px; background: var(--on-light); }\n.keys { display: flex; flex-wrap: wrap; gap: 12px 21px; color: var(--soft); font-size: 21px; }\n.keys li { display: flex; align-items: center; gap: 10.5px; }\n.keys .credits { width: 100%; justify-content: center; font-size: 18.75px; opacity: 0.75; }\nkbd { font: inherit; }\n.keys kbd { display: grid; place-items: center; min-width: 45px; height: 42px; padding: 0 12px; border-radius: 12px; background: var(--lifted); box-shadow: inset 0 -3px 0 rgb(0 0 0 / 0.28); color: var(--text); font-size: 19.5px; font-weight: 600; }\n\n/* Three lights. Their colors always mean the same. */\n[data-level] { --lamp: #7b7f8a; }\n[data-level='ok'] { --lamp: #34d17c; }\n[data-level='warn'] { --lamp: #ffb224; }\n[data-level='bad'] { --lamp: #ff5a4f; }\n.status { display: grid; grid-template-columns: repeat(3, 1fr); padding: 9px 0 3px; }\n.status button { display: grid; justify-items: center; gap: 13.5px; border-radius: 27px; color: var(--soft); font-size: 21.75px; }\n.status button:hover { color: var(--text); }\n.status i { position: relative; display: grid; place-items: center; width: 90px; height: 90px; border-radius: 50%; background: color-mix(in srgb, var(--lamp) 15%, transparent); color: var(--lamp); transition: background 0.4s, color 0.4s, transform 0.2s; }\n.status button:hover i { transform: scale(1.06); }\n.status i svg { width: 40.5px; height: 40.5px; }\n.status i::after { content: ''; position: absolute; inset: 0; border: 3px solid var(--lamp); border-radius: 50%; opacity: 0; animation: lamp 3s infinite ease-out; }\n.status button:nth-child(2) i::after { animation-delay: 0.4s; }\n.status button:nth-child(3) i::after { animation-delay: 0.8s; }\n.status [data-level='bad'] i { background: var(--lamp); color: #fff; }\n.status [data-level='bad'] i::after { animation-duration: 1.1s; }\n.status [data-level='unknown'] i::after { animation: none; }\n.status [data-level='busy'] i { animation: breathe 0.5s infinite alternate ease-in-out; }\n@keyframes lamp { from { opacity: 0.6; transform: none; } 60%, to { opacity: 0; transform: scale(1.35); } }\n#trouble { display: flex; align-items: center; justify-content: space-between; gap: 21px; padding: 18px 24px; border-radius: 24px; background: color-mix(in srgb, var(--lamp) 16%, transparent); color: var(--text); font-size: 22.5px; line-height: 1.4; animation: swap 0.4s; }\n#trouble button { flex: none; min-height: 60px; padding: 0 24px; border-radius: 148.5px; background: var(--lamp); color: #16120a; font-weight: 700; }\n/* The same light on the button that opens the settings */\n[data-do='settings'] { position: relative; }\n[data-do='settings']:is([data-level='warn'], [data-level='bad'])::after { content: ''; position: absolute; top: 9px; inset-inline-end: 10.5px; width: 15px; height: 15px; border: 3px solid var(--room); border-radius: 50%; box-sizing: content-box; background: var(--lamp); }\n\n.row > svg { flex: none; width: 37.5px; height: 37.5px; color: var(--soft); transition: color 0.3s; }\n.row:has(input:checked) > svg { color: var(--text); }\n#orb { fill: currentColor; }\n.row > span { flex: 1; font-size: 25.5px; }\n.row > span small { display: block; overflow: hidden; color: var(--soft); font-size: 20.25px; line-height: 1.3; text-overflow: ellipsis; white-space: nowrap; }\n#account { cursor: default; }\n#account-do { flex: none; min-height: 60px; padding: 0 27px; border-radius: 18px; background: var(--raised); font-size: 21.75px; font-weight: 600; }\n#account-do:hover { background: var(--lifted); }\n.row .choices { flex: none; gap: 3px; padding: 4.5px; border-radius: 19.5px; background: var(--raised); }\n.row .choices button { min-height: 51px; padding: 0 19.5px; border-radius: 15px; background: none; color: var(--soft); font-size: 21.75px; }\n.row .choices button:hover { background: none; color: var(--text); }\n.row .choices button[aria-pressed='true'] { background: var(--light); color: var(--on-light); }\n\n/* The numbers, only with their signs */\n.numbers { display: grid; grid-template-columns: repeat(3, 1fr); padding-top: 21px; border-top: 1.5px solid var(--raised); }\n.numbers li { display: flex; align-items: center; justify-content: center; gap: 12px; min-height: 60px; }\n.numbers li + li { border-inline-start: 1.5px solid var(--raised); }\n.numbers svg { flex: none; width: 28.5px; height: 28.5px; color: var(--soft); }\n.numbers b { font-size: 27px; font-weight: 700; font-variant-numeric: tabular-nums; }\n.numbers button { display: grid; place-items: center; width: 54px; height: 54px; margin-inline: -4px -8px; border-radius: 50%; }\n.numbers button:hover { background: var(--lifted); }\n.numbers button:hover svg { color: var(--text); }\n\n.enter > *, .enter .row { animation: enter 0.5s backwards cubic-bezier(0.2, 0.9, 0.3, 1); }\n.enter > :nth-child(2) { animation-delay: 0.06s; }\n.enter > :nth-child(3) { animation-delay: 0.1s; }\n.enter > :nth-child(4) { animation-delay: 0.2s; }\n.enter > :nth-child(5) { animation-delay: 0.25s; }\n.enter > :nth-child(6) { animation-delay: 0.3s; }\n.enter .row:nth-child(2) { animation-delay: 0.14s; }\n.enter .row:nth-child(3) { animation-delay: 0.18s; }\n.enter .row:nth-child(4) { animation-delay: 0.22s; }\n@keyframes enter { from { opacity: 0; transform: translateY(24px); } }\n.big #panel { top: 6vh; max-height: 60vh; }\n\n/* --- Home: one large picture, and rows under it --- */\n#home { inset: 0; --side-room: max(5vw, 36px); --top: clamp(375px, 47vh, 780px); }\n#home[inert] { transform: scale(1.03); }\n#hero { position: absolute; z-index: 0; inset: 0; }\n/* The picture fills the whole window. It is darker where the words are, and under the rows. */\n#hero-picture { position: absolute; inset: 0; }\n#hero-picture img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 22%; opacity: 0; transform: scale(1.06); transition: opacity 0.6s, transform 1.8s cubic-bezier(0.2, 0.8, 0.2, 1); }\n#hero-picture .on { opacity: 1; transform: none; }\n#hero::before { --dark: color-mix(in oklch, var(--room) 72%, #000); content: ''; position: absolute; z-index: 1; inset: 0; background: linear-gradient(color-mix(in srgb, var(--dark) 62%, transparent), transparent 195px), linear-gradient(to left, color-mix(in srgb, var(--dark) 88%, transparent), color-mix(in srgb, var(--dark) 52%, transparent) 36%, transparent 66%), linear-gradient(transparent 22%, color-mix(in srgb, var(--dark) 74%, transparent) 54%, var(--dark) 84%); }\n[dir='ltr'] #hero::before { background: linear-gradient(color-mix(in srgb, var(--dark) 62%, transparent), transparent 195px), linear-gradient(to right, color-mix(in srgb, var(--dark) 88%, transparent), color-mix(in srgb, var(--dark) 52%, transparent) 36%, transparent 66%), linear-gradient(transparent 22%, color-mix(in srgb, var(--dark) 74%, transparent) 54%, var(--dark) 84%); }\n#hero-text { position: absolute; z-index: 2; inset-inline-start: var(--side-room); bottom: calc(100% - var(--top) + 21px); width: min(46vw, 960px); }\n#hero-label { display: block; margin-bottom: 12px; color: var(--light); font-size: 22.5px; font-weight: 600; }\n#hero-title { display: -webkit-box; overflow: hidden; padding-bottom: 0.1em; text-align: var(--text-side); font-size: clamp(57px, min(5.4vw, 9.500vh), 132px); font-weight: 900; font-stretch: 62.5%; line-height: 0.98; text-shadow: 0 3px 45px rgb(0 0 0 / 0.4); -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#hero-artist { margin-top: 3px; overflow: hidden; font-size: 30px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }\n#hero .row { justify-content: start; gap: 15px; margin-top: 18px; cursor: default; }\n#hero-play { display: flex; align-items: center; gap: 12px; height: 72px; padding: 0 36px 0 42px; border-radius: 148.5px; background: var(--light); color: var(--on-light); font-size: 27px; font-weight: 700; transition: transform 0.15s, background 0.5s; }\n#hero-play:hover { transform: scale(1.04); }\n#hero-play svg { fill: currentColor; stroke: none; margin-inline-start: -8px; }\n#hero-extras .extras { opacity: 1; gap: 9px; }\n#hero-extras .extras button { width: 72px; height: 72px; background: rgb(255 255 255 / 0.12); color: var(--text); }\n#hero-extras .extras button:hover { background: rgb(255 255 255 / 0.22); }\n/* Behind the picture nothing is seen. */\n.at-home.pictured:not(.nothing) :is(#light, #shade) { visibility: hidden; }\n\n#rows { position: absolute; z-index: 1; inset: calc(var(--top) + 3px) 0 0; overflow: hidden auto; scrollbar-width: none; padding: 12px 0 66px; mask: linear-gradient(transparent, #000 27px); }\n.started:not(.undocked) #rows { padding-bottom: 360px; }\n/* Only the rows in sight are worked on. */\n#rows { --card: clamp(285px, 17.500vw, 450px); --strip: calc((var(--card) - 27px) * 0.5625 + 42px); }\n#rows section { position: relative; margin-bottom: 18px; }\n#rows section:not(.genres) { content-visibility: auto; contain-intrinsic-block-size: calc(var(--strip) + 51px); }\n#rows h2 { display: flex; align-items: center; gap: 9px; min-height: 51px; padding-inline: var(--side-room); font-size: 28.5px; font-weight: 700; }\n#rows ul { min-height: var(--strip); display: flex; gap: 9px; overflow: auto hidden; scrollbar-width: none; padding: 6px calc(var(--side-room) - 13.5px) 9px; scroll-padding-inline: var(--side-room); }\n#rows li { position: relative; flex: none; width: var(--card); padding: 13.5px; border-radius: 30px; }\n#rows li i { position: relative; z-index: 0; display: block; overflow: hidden; aspect-ratio: 16 / 9; border-radius: 19.5px; background: rgb(255 255 255 / 0.07); }\n.card { cursor: pointer; }\n.card.at { background: rgb(255 255 255 / 0.11); }\n.card img { display: block; width: 100%; height: 100%; object-fit: cover; }\n.card i::after { content: ''; position: absolute; z-index: 2; inset: 0; border-radius: inherit; box-shadow: inset 0 0 0 3.75px var(--light); opacity: 0; }\n.card.at i::after { opacity: 1; }\n/* How much of it was played */\n.card em { position: absolute; z-index: 2; inset: auto 31.5px 25.5px; height: 6px; border-radius: 13.5px; background: linear-gradient(var(--light) 0 0) right / var(--done) 100% no-repeat rgb(0 0 0 / 0.6); }\n[dir='ltr'] .card em { background-position: left; }\n/* The name stands on the picture itself. */\n.card > div:not(.extras) { position: absolute; z-index: 1; inset: auto 13.5px 13.5px; overflow: hidden; padding: 57px 19.5px 13.5px; border-radius: 0 0 19.5px 19.5px; background: linear-gradient(transparent, rgb(0 0 0 / 0.84) 62%); }\n.card.half > div:not(.extras) { padding-bottom: 28.5px; }\n.card :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.card b { color: #fff; font-size: 24px; line-height: 1.25; }\n.card span { color: rgb(255 255 255 / 0.74); font-size: 19.5px; line-height: 1.35; }\n.card small { position: absolute; z-index: 2; top: 25.5px; inset-inline-start: 25.5px; padding: 4.5px 13.5px; border-radius: 12px; background: rgb(0 0 0 / 0.72); color: #fff; font-size: 19.5px; font-weight: 600; }\n.card .extras { position: absolute; z-index: 2; top: 24px; inset-inline-end: 24px; gap: 9px; }\n.card:is(:hover, :focus-within) .extras { opacity: 1; }\n.card .extras button { width: 54px; height: 54px; background: rgb(0 0 0 / 0.74); color: #fff; }\n.card .extras button:hover { background: var(--light); color: var(--on-light); }\n.ghost i { animation: breathe 0.9s infinite alternate ease-in-out; }\n.failed { display: none; }\n.all { display: grid; place-items: center; width: 51px; height: 51px; border-radius: 50%; color: var(--soft); opacity: 0; transition: opacity 0.2s, background 0.15s; }\nsection:hover > h2 .all, .all:focus-visible { opacity: 1; }\n.all:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.all svg { width: 28.5px; height: 28.5px; }\n.all .solid { fill: currentColor; stroke: none; }\n.turn { position: absolute; z-index: 3; top: calc(64.5px + clamp(258px, calc(17.500vw - 27px), 423px) * 0.28 - 34.5px + 13.5px); display: grid; place-items: center; width: 69px; height: 69px; border-radius: 50%; background: rgb(0 0 0 / 0.78); color: #fff; opacity: 0; pointer-events: none; transition: opacity 0.2s, background 0.15s; }\n.turn.after { inset-inline-end: 21px; }\n.turn.before { inset-inline-start: 21px; }\n.turn.before svg, [dir='ltr'] .turn.after svg { transform: scaleX(-1); }\n[dir='ltr'] .turn.before svg { transform: none; }\nsection.has-after:hover .turn.after, section.has-before:hover .turn.before { opacity: 1; pointer-events: auto; }\n.turn:hover { background: var(--light); color: var(--on-light); }\n.genres > div { display: flex; flex-wrap: wrap; gap: 10.5px; padding: 9px var(--side-room) 18px; }\n.genres button { min-height: 60px; padding: 0 21px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 22.5px; font-weight: 600; transition: background 0.15s, color 0.15s; }\n.genres button:hover { background: var(--light); color: var(--on-light); }\n#offline { position: absolute; inset: 0; display: none; align-content: center; justify-items: center; gap: 24px; color: var(--soft); font-size: 30px; text-align: center; }\n.nothing #offline { display: grid; }\n.nothing #rows { visibility: hidden; }\n#offline button { min-height: 72px; padding: 0 36px; border-radius: 148.5px; background: var(--light); color: var(--on-light); font-weight: 700; }\nnav [data-view='search'] { display: grid; place-items: center; padding: 0 19.5px; }\nnav [data-view='search'] svg { width: 31.5px; height: 31.5px; }\n\n/* The song that plays, small in the corner of every other place. It is the real video, moved there. */\n#dock { position: absolute; z-index: 4; bottom: 33px; inset-inline-end: 36px; display: none; grid-template-columns: 1fr auto auto; align-items: center; gap: 3px 6px; width: var(--peek); padding-bottom: 12px; border-radius: 30px; animation: swap 0.4s; }\n.away.started:not(.undocked) #dock { display: grid; }\n#dock .peek { grid-column: 1 / -1; width: 100%; aspect-ratio: 16 / 9; border-radius: 30px 30px 0 0; }\n#dock .leave { position: absolute; top: 12px; inset-inline-end: 12px; display: grid; place-items: center; width: 48px; height: 48px; border-radius: 50%; background: rgb(0 0 0 / 0.66); color: #fff; transition: background 0.15s; }\n#dock .leave:hover { background: #d13438; }\n#dock .leave svg { width: 25.5px; height: 25.5px; fill: none; stroke: currentColor; stroke-width: 2.4; }\n#dock p { overflow: hidden; padding-inline-start: 21px; }\n#dock :is(b, small) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#dock b { font-size: 23.25px; line-height: 1.3; }\n#dock small { color: var(--soft); font-size: 19.5px; }\n#dock :is(.play, .next) { display: grid; place-items: center; width: 60px; height: 60px; border-radius: 50%; }\n#dock .next { margin-inline-end: 9px; }\n#dock :is(.play, .next):hover { background: rgb(255 255 255 / 0.16); }\n#dock svg { fill: currentColor; stroke: none; }\n.away.started:not(.undocked) #now[inert] { z-index: 3; inset: 0; visibility: visible; opacity: 1; transform: none; transition: none; pointer-events: none; }\n.away #now > :not(#wall), .away #wall > :not(#stage, .tv[data-pos='0']) { opacity: 0 !important; visibility: hidden !important; transition: none; }\n.away.started:not(.undocked) #wall { --screen: var(--peek); top: auto; bottom: 33px; left: auto; inset-inline-end: 36px; margin: 0; padding-bottom: 90px; box-sizing: content-box; border-radius: 30px; background: #17181c; box-shadow: 0 30px 90px rgb(0 0 0 / 0.6), 0 0 0 1.5px rgb(255 255 255 / 0.08); opacity: 1; perspective: none; transform: none; transition: none; }\n.away.started:not(.undocked) :is(#stage, .tv) { inset: 0 0 90px; border-radius: 30px 30px 0 0; clip-path: none !important; box-shadow: none; }\n/* Beside the results and under the songs of a list, never over them */\n.away.started:not(.undocked) #search { padding-inline-end: calc(var(--peek) + 90px); }\n.away.started:not(.undocked) #songs { align-self: start; max-height: calc(100vh - 90px - 3vh - var(--peek) * 0.5625 - 90px - 60px); mask: linear-gradient(#000 calc(100% - 60px), transparent); }\n\n/* --- Search --- */\n#search { display: grid; grid-template-rows: auto 1fr; padding: 3vh max(7vw, 36px) 0; transform: none; }\n#search[inert] { transform: translateY(-24px); }\n#field { display: flex; align-items: center; gap: 21px; width: min(930px, 100%); height: 90px; margin-bottom: 21px; padding: 0 33px; border-radius: 30px; background: rgb(255 255 255 / 0.09); cursor: text; transition: background 0.2s; }\n#field:focus-within { background: rgb(255 255 255 / 0.14); }\n#field svg { flex: none; color: var(--soft); }\n#query { flex: 1; min-width: 0; padding: 0; border: 0; outline: 0; text-align: var(--text-side); background: none; font-size: 36px; font-weight: 700; line-height: 1.4; caret-color: var(--light); }\n/* An empty field has no language of its own, so it follows the page. */\n[dir='rtl'] :is(#query, #mine input):placeholder-shown { direction: rtl; }\n#query::selection { background: color-mix(in oklch, var(--light) 38%, transparent); }\n#query::placeholder { color: var(--soft); font-weight: 500; }\n#results { overflow-y: auto; scrollbar-width: none; margin: 0 -14px; padding-bottom: 45px; }\n#results li { display: grid; grid-template-columns: 186px 1fr auto auto; gap: 30px; align-items: center; padding: 13.5px 21px; border-radius: 30px; cursor: pointer; }\n#results img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 16.5px; }\n#results li > div, #songs li > div { overflow: hidden; text-align: start; }\n#small p { text-align: start; }\n:is(#results, #songs, #small, .device) b { text-align: var(--text-side); }\n#results b, #songs b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#results b { display: block; font-size: 33px; font-weight: 700; line-height: 1.2; }\n#results span { color: var(--soft); }\n#results li[aria-selected='true'] { grid-template-columns: 258px 1fr auto auto; background: rgb(255 255 255 / 0.11); }\n#results li[aria-selected='true'] b { font-size: 39px; font-weight: 800; }\n#results .sign { display: flex; align-items: center; justify-content: center; gap: 4.5px; width: 72px; height: 72px; border-radius: 50%; background: var(--light); color: var(--on-light); transition: transform 0.2s; }\n#results li:hover .sign { transform: scale(1.08); }\n#results .sign svg { width: 37.5px; height: 37.5px; fill: currentColor; }\n/* Three bars that move with nothing: only a sign that this song plays */\n#results .sounds { background: none; color: var(--light); }\n#results .sounds b { width: 7.5px; height: 33px; border-radius: 4.5px; background: currentColor; transform-origin: bottom; animation: sounds 0.9s infinite alternate ease-in-out; }\n#results .sounds b:nth-child(2) { animation-duration: 0.62s; }\n#results .sounds b:nth-child(3) { animation-duration: 0.78s; }\n#selah:not(.playing) .sounds b { animation-play-state: paused; }\n@keyframes sounds { from { transform: scaleY(0.25); } to { transform: none; } }\n#results #hint, #songs #hint { display: block; cursor: default; background: none; }\n/* What else can be done with a song: only on the one that is pointed at */\n.extras { display: flex; gap: 3px; opacity: 0; transition: opacity 0.15s; }\n:is(#results, #songs) li:is(:hover, :focus-within) .extras, #results:not(.ideas) li[aria-selected='true'] .extras { opacity: 1; }\n.extras button { display: grid; flex: none; place-items: center; width: 63px; height: 63px; border-radius: 50%; color: var(--soft); transition: background 0.15s, color 0.15s; }\n.extras button:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.extras svg { width: 34.5px; height: 34.5px; }\n.extras .solid { fill: currentColor; }\n[dir='ltr'] .extras svg { transform: scaleX(-1); }\n/* Ideas before anything was typed */\n#results.ideas { display: grid; grid-template-columns: repeat(auto-fill, minmax(345px, 1fr)); gap: 12px; align-content: start; }\n#results.ideas .title { display: block; grid-column: 1 / -1; padding: 21px 21px 3px; color: var(--soft); font-size: 28.5px; cursor: default; }\n#results.ideas li:not(.title, #hint), #results.ideas li[aria-selected='true'] { display: grid; grid-template-columns: 1fr; gap: 13.5px; align-content: start; padding: 15px 15px 21px; animation: enter 0.5s backwards cubic-bezier(0.2, 0.9, 0.3, 1); }\n#results.ideas li:not(.title, #hint):hover { background: rgb(255 255 255 / 0.07); }\n#results.ideas img { border-radius: 21px; }\n#results.ideas li > div { padding: 0 6px; }\n#results.ideas li { position: relative; }\n#results.ideas li > .extras { position: absolute; top: 27px; inset-inline-end: 27px; gap: 9px; padding: 0; }\n#results.ideas .extras button { width: 57px; height: 57px; background: rgb(0 0 0 / 0.72); color: #fff; }\n#results.ideas .extras button:hover { background: var(--light); color: var(--on-light); }\n#results.ideas li span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#results.ideas li b, #results.ideas li[aria-selected='true'] b { font-size: 27px; font-weight: 700; font-stretch: 100%; }\n#hint { padding: 36px 21px; color: var(--soft); font-size: 30px; }\n\n/* --- Library: names as large as the walls allow; pointing at one lights the room --- */\n#library { display: grid; grid-template-columns: 1.15fr 1fr; gap: 5vw; padding: 3vh max(7vw, 36px) 0; }\n#library[inert] { transform: translateY(36px); }\n#lists { display: grid; grid-template-rows: repeat(3, auto) minmax(0, 1fr); align-content: center; align-self: stretch; max-height: calc(100vh - 90px - 3vh); }\n#lists > button { display: flex; align-items: baseline; gap: 24px; width: 100%; padding: 4.5px 0; color: rgb(255 255 255 / 0.36); font-size: clamp(51px, min(5.6vw, 9.4vh), 126px); font-weight: 900; font-stretch: 62.5%; line-height: 1.02; text-align: start; white-space: nowrap; transition: color 0.3s; }\n#lists > button small { font-size: 24px; font-weight: 400; font-stretch: 100%; }\n#lists > button:hover { color: rgb(255 255 255 / 0.7); }\n#lists > button[aria-pressed='true'] { color: var(--text); }\n#lists > button:not([aria-pressed='true']) small { opacity: 0; }\n#mine { display: grid; grid-template-rows: auto minmax(0, 1fr); margin-top: 3.4vh; }\n#mine > header { all: unset; display: flex; align-items: center; justify-content: space-between; gap: 21px; min-height: 72px; padding-bottom: 12px; }\n#mine h2 { color: var(--soft); font-size: 25.5px; font-weight: 500; white-space: nowrap; }\n.import { display: flex; align-items: center; gap: 12px; min-height: 60px; padding-inline: 18px 25.5px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 22.5px; font-weight: 600; white-space: nowrap; transition: background 0.15s, color 0.15s; }\n.import:hover { background: var(--light); color: var(--on-light); }\n.import svg { width: 27px; height: 27px; stroke-width: 2.4; }\n#mine input { flex: 1; max-width: 540px; height: 60px; padding: 0 25.5px; border: 0; border-radius: 148.5px; outline: 3px solid var(--light); background: rgb(255 255 255 / 0.12); font-size: 22.5px; }\n#mine input::placeholder { color: var(--soft); }\n#mine ul { overflow-y: auto; scrollbar-width: none; padding-bottom: 45px; mask: linear-gradient(#000 calc(100% - 51px), transparent); }\n#mine li button { display: grid; grid-template-columns: 81px 1fr auto; gap: 21px; align-items: center; width: 100%; padding: 9px 18px 9px 9px; border-radius: 21px; text-align: start; transition: background 0.15s; }\n[dir='rtl'] #mine li button { padding: 9px 9px 9px 18px; }\n#mine li button:hover { background: rgb(255 255 255 / 0.08); }\n#mine li button[aria-pressed='true'] { background: rgb(255 255 255 / 0.15); }\n#mine i { display: grid; place-items: center; overflow: hidden; color: var(--soft); aspect-ratio: 1; border-radius: 15px; background: var(--raised); }\n#mine img { display: block; width: 100%; height: 100%; object-fit: cover; scale: 1.02; }\n#mine b { overflow: hidden; font-size: 25.5px; font-weight: 600; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#mine small { color: var(--soft); font-size: 21px; font-variant-numeric: tabular-nums; }\n#songs { position: relative; align-self: center; max-height: calc(100vh - 90px - 3vh); overflow-y: auto; scrollbar-width: none; padding-bottom: 6vh; }\n#songs li { display: grid; grid-template-columns: 168px 1fr auto; gap: 24px; align-items: center; padding: 12px; border-radius: 25.5px; cursor: pointer; }\n/* The buttons take the place of the length. */\n#songs li > :is(.extras, span) { grid-area: 1 / 3; justify-self: end; }\n#songs li > span { pointer-events: none; }\n#songs li:is(:hover, :focus-within) > span { opacity: 0; }\n#songs:not(.queue) li { content-visibility: auto; contain-intrinsic-size: auto 118.5px; } /* thousands of songs, and only those that are seen cost something */\n#songs li.bar { display: flex; justify-content: space-between; content-visibility: visible; padding: 6px 12px 21px; cursor: default; }\n#songs li.bar:hover { background: none; }\n#songs .bar b { display: -webkit-box; overflow: hidden; font-size: 36px; font-weight: 800; font-stretch: 75%; line-height: 1.15; white-space: normal; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#songs li.bar > div { overflow: visible; }\n.bar .do { display: flex; flex: none; gap: 6px; }\n.bar .do button { display: grid; place-items: center; width: 66px; height: 66px; border-radius: 50%; color: var(--soft); transition: background 0.15s, color 0.15s; }\n.bar .do button:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.bar .do .main { background: var(--light); color: var(--on-light); }\n.bar .do .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); color: var(--on-light); }\n.bar .solid { fill: currentColor; }\n#songs .title { display: block; padding: 21px 12px 6px; color: var(--soft); font-size: 24px; cursor: default; }\n#songs li.title:hover { background: none; }\n#songs li.dragged { position: relative; z-index: 2; background: var(--lifted); box-shadow: 0 24px 66px rgb(0 0 0 / 0.5); cursor: grabbing; }\n.dragged .extras { visibility: hidden; }\n#songs li:hover { background: rgb(255 255 255 / 0.11); }\n#songs img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 15px; }\n#songs b { display: block; font-size: 27px; line-height: 1.25; }\n#songs span { color: var(--soft); font-size: 22.5px; font-variant-numeric: tabular-nums; }\n\n/* --- When there is nothing to play yet --- */\n#empty { position: absolute; inset: 0; display: grid; align-content: center; justify-items: center; gap: 15px; padding-bottom: 90px; text-align: center; }\n#empty h1 { font-size: clamp(84px, 10vw, 210px); font-weight: 900; font-stretch: 62.5%; line-height: 1; }\n#empty p { color: var(--soft); font-size: 30px; }\n#selah:not(.empty) #empty { display: none; }\n.empty :is(#wall, #offers, #deck, #lyrics, #about, #upnext) { visibility: hidden; }\n\n#toast { position: absolute; z-index: 8; top: 117px; left: 50%; display: flex; gap: 24px; align-items: center; min-height: 72px; padding: 0 33px; border-radius: 148.5px; background: var(--text); color: var(--on-light); font-weight: 600; box-shadow: 0 18px 60px rgb(0 0 0 / 0.4); transform: translateX(-50%); animation: swap 0.35s; translate: 0 0; }\n#lost { position: absolute; z-index: 8; top: 111px; left: 50%; display: flex; align-items: center; gap: 27px; min-height: 78px; padding: 0 36px; border-radius: 148.5px; background: #ffb224; color: #2b1a00; font-weight: 700; box-shadow: 0 18px 60px rgb(0 0 0 / 0.4); transform: translateX(-50%); white-space: nowrap; }\n#lost button { min-height: 66px; text-decoration: underline; text-underline-offset: 6px; }\n#toast { max-width: calc(100vw - 72px); white-space: nowrap; }\n#toast span { overflow: hidden; text-overflow: ellipsis; }\n#toast button { flex: none; }\n/* In the other places the top belongs to the search field. */\n.away #toast { top: auto; bottom: 39px; }\n#toast button { min-height: 66px; text-decoration: underline; text-underline-offset: 6px; }\n\n/* --- The small player: the same window, shrunk --- */\n#small { position: absolute; z-index: 9; inset: 0; display: none; align-content: space-between; padding: 18px 21px; background: linear-gradient(rgb(0 0 0 / 0.5), transparent 40%, rgb(0 0 0 / 0.8)); opacity: 0; transition: opacity 0.25s; -webkit-app-region: drag; }\n.mini:hover #small, .mini:not(.playing) #small { opacity: 1; }\n#small .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }\n#small .row > p { overflow: hidden; }\n#small b, #small small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#small b { font-size: 31.5px; font-weight: 900; font-stretch: 75%; line-height: 1.15; }\n#small small { color: var(--soft); font-size: 21px; }\n#small button { -webkit-app-region: no-drag; display: grid; flex: none; place-items: center; width: 66px; height: 66px; border-radius: 50%; }\n#small button:hover { background: rgb(255 255 255 / 0.2); }\n#small .play { background: var(--light); color: var(--on-light); }\n#small :is(.play, .next) svg { fill: currentColor; stroke: none; }\n.mini { --screen: 100vw; }\n.mini #small { display: grid; }\n.mini :is(#home, #dock, header, #deck, #lyrics, #about, #floor, #halo, #toast, #tip, #tour, #lost, #panel, #upnext, #offers, #search, #library, .tv:not([data-pos='0'])) { display: none; }\n.mini #now { inset: 0; visibility: visible; opacity: 1; transform: none; transition: none; }\n.mini #wall { top: 0; transform: none; transition: none; }\n.mini :is(.tv, #stage) { border-radius: 0; }\n\n/* --- Tips at the right moment, and the tour --- */\n#tip { position: absolute; z-index: 7; top: 117px; left: 50%; display: flex; align-items: center; gap: 21px; max-width: calc(100vw - 72px); min-height: 93px; padding: 12px 15px 12px 33px; border: 1.5px solid rgb(255 255 255 / 0.14); border-radius: 33px; background: color-mix(in oklch, var(--room) 86%, transparent); backdrop-filter: blur(27px); box-shadow: 0 27px 90px rgb(0 0 0 / 0.5); font-size: 25.5px; font-weight: 600; transform: translateX(-50%); animation: tip 0.6s cubic-bezier(0.2, 0.9, 0.3, 1.2); }\n[dir='rtl'] #tip { padding: 12px 15px; }\n.away #tip { top: auto; bottom: 39px; }\n#tip > i { display: grid; flex: none; place-items: center; width: 69px; height: 69px; border-radius: 21px; background: var(--light); color: var(--on-light); }\n#tip svg { width: 54px; height: 54px; stroke-width: 2.6; }\n#tip button { flex: none; min-height: 63px; padding: 0 24px; border-radius: 148.5px; background: rgb(255 255 255 / 0.12); font-size: 22.5px; }\n#tip button:hover { background: rgb(255 255 255 / 0.22); }\n#tip button:not(.got) { background: var(--light); color: var(--on-light); font-weight: 700; }\n@keyframes tip { from { opacity: 0; transform: translate(-50%, -16px) scale(0.94); } }\n#tip :is(.roll, .tap, .caret, .grow, .sweep, .slide, .pop) { animation: 1.5s infinite ease-in-out; transform-box: fill-box; transform-origin: center; }\n#tip .roll { animation-name: roll; }\n@keyframes roll { from { transform: translateY(-3px); opacity: 0.2; } 40% { opacity: 1; } to { transform: translateY(7.5px); opacity: 0; } }\n#tip .tap { animation-name: tap; }\n#tip .tap.b { animation-delay: 0.75s; }\n@keyframes tap { 0%, 30%, to { fill: transparent; } 12% { fill: rgb(0 0 0 / 0.28); } }\n#tip .caret { animation: caret 1s infinite steps(2, jump-none); }\n@keyframes caret { from { opacity: 1; } to { opacity: 0; } }\n#tip .grow { animation-name: grow; }\n@keyframes grow { from { transform: scale(0.7); } 60%, to { transform: scale(1.25); } }\n#tip .sweep { stroke-dasharray: 20; animation-name: sweep; }\n@keyframes sweep { from { stroke-dashoffset: 20; } 70%, to { stroke-dashoffset: 0; } }\n#tip .slide { animation-name: slide; animation-direction: alternate; }\n@keyframes slide { to { transform: translateY(-11px); } }\n#tip .pop { animation-name: pop; }\n@keyframes pop { 0%, to { transform: scale(0.75); opacity: 0.6; } 45% { transform: scale(1.1); opacity: 1; } }\n\n#tour { position: absolute; z-index: 9; inset: 0; display: grid; place-items: center; background: color-mix(in oklch, var(--room) 70%, transparent); backdrop-filter: blur(39px); animation: swap 0.5s; }\n#tour .tour-card { display: grid; gap: 15px; width: min(840px, calc(100vw - 72px)); text-align: center; animation: tour 0.6s cubic-bezier(0.2, 0.9, 0.3, 1); }\n@keyframes tour { from { opacity: 0; transform: translateY(30px); } }\n#tour h1 { margin-top: 39px; font-size: 66px; font-weight: 900; font-stretch: 75%; line-height: 1.05; }\n#tour .tour-card > p { color: var(--soft); font-size: 27px; text-wrap: balance; }\n#tour .t-steps { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; margin-top: 33px; }\n#tour .t-steps > :first-child { justify-self: start; }\n#tour .t-steps > :last-child { justify-self: end; }\n#tour .t-steps button { min-height: 75px; padding: 0 36px; border-radius: 148.5px; color: var(--soft); font-size: 25.5px; font-weight: 600; }\n#tour .t-steps button:hover { color: var(--text); }\n#tour .t-steps .main { background: var(--light); color: var(--on-light); font-weight: 800; }\n#tour .t-steps .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); color: var(--on-light); }\n.t-dots { display: flex; gap: 12px; }\n.t-dots i { width: 12px; height: 12px; border-radius: 148.5px; background: rgb(255 255 255 / 0.25); transition: width 0.3s; }\n.t-dots .on { width: 39px; background: var(--light); }\n/* The scenes: the thing itself happens in them, again and again */\n.scene { position: relative; height: 405px; overflow: hidden; border-radius: 45px; background: radial-gradient(ellipse at 50% 120%, color-mix(in oklch, var(--light) 42%, transparent), transparent 70%), rgb(255 255 255 / 0.06); }\n.typing { display: grid; align-content: center; justify-items: center; gap: 18px; }\n.typing .t-field { display: flex; align-items: center; justify-content: flex-start; gap: 7.5px; width: 450px; height: 81px; margin-bottom: 12px; padding: 0 30px; border-radius: 27px; background: rgb(255 255 255 / 0.16); }\n.typing .t-field b { height: 19.5px; border-radius: 13.5px; background: var(--text); animation: typed 4s infinite steps(7); }\n.typing .t-field u { width: 4.5px; height: 39px; border-radius: 3px; background: var(--light); animation: caret 0.9s infinite steps(2, jump-none); }\n@keyframes typed { from { width: 0; } 32%, 92% { width: 192px; } to { width: 0; } }\n.typing .t-line { width: 450px; height: 51px; border-radius: 18px; background: linear-gradient(to var(--from, left), rgb(255 255 255 / 0.3) 78px, rgb(255 255 255 / 0.1) 78px); opacity: 0; animation: lines 4s infinite; }\n.typing .t-line:nth-child(2) { background: linear-gradient(to left, var(--on-light) 78px, var(--light) 78px); }\n[dir='ltr'] .typing .t-line { transform: scaleX(-1); }\n.typing .t-line:nth-child(3) { animation-delay: 0.1s; }\n.typing .t-line:nth-child(4) { animation-delay: 0.2s; }\n@keyframes lines { 0%, 34% { opacity: 0; translate: 0 18px; } 44%, 90% { opacity: 1; translate: 0 0; } to { opacity: 0; } }\n.wheeling .t-screens { position: absolute; inset: 0; }\n.wheeling .t-screens i { position: absolute; top: 69px; left: calc(50% - 157.5px); width: 315px; height: 177px; border-radius: 24px; background: linear-gradient(135deg, oklch(0.8 0.15 calc(var(--hue) + var(--turn))), oklch(0.45 0.13 calc(var(--hue) + var(--turn) + 40))); animation: screens 6s infinite cubic-bezier(0.6, 0, 0.2, 1); }\n.wheeling i:nth-child(1) { --turn: 0; }\n.wheeling i:nth-child(2) { --turn: 110; animation-delay: -4.5s !important; }\n.wheeling i:nth-child(3) { --turn: 200; animation-delay: -3s !important; }\n.wheeling i:nth-child(4) { --turn: 290; animation-delay: -1.5s !important; }\n@keyframes screens { 0%, 18% { transform: none; opacity: 1; z-index: 2; } 25%, 43% { transform: translateX(calc(285px * var(--side))) scale(0.62); opacity: 0.45; z-index: 1; } 50%, 68% { transform: translateX(calc(480px * var(--side))) scale(0.4); opacity: 0; } 69% { transform: translateX(calc(-320px * var(--side))) scale(0.4); opacity: 0; } 75%, 93% { transform: translateX(calc(-190px * var(--side))) scale(0.62); opacity: 0.45; z-index: 1; } to { transform: none; opacity: 1; z-index: 2; } }\n.t-mouse { position: absolute; bottom: 33px; left: calc(50% - 28.5px); width: 57px; height: 87px; border: 4.5px solid var(--text); border-radius: 30px; }\n.t-mouse b { position: absolute; top: 13.5px; left: calc(50% - 3.75px); width: 7.5px; height: 18px; border-radius: 4.5px; background: var(--light); animation: turned 1.5s infinite; }\n@keyframes turned { 0%, 55% { transform: none; opacity: 1; } 80% { transform: translateY(19.5px); opacity: 0; } 81% { transform: translateY(-5px); opacity: 0; } to { transform: none; opacity: 1; } }\n.seeking { display: grid; align-content: center; justify-items: center; gap: 60px; }\n.t-track { position: relative; width: 570px; height: 12px; border-radius: 13.5px; background: rgb(255 255 255 / 0.2); }\n.t-track b { position: absolute; inset-block: 0; inset-inline-start: 0; border-radius: 13.5px; background: var(--light); animation: moves 4s infinite cubic-bezier(0.3, 0, 0.2, 1); }\n.t-track b::after { content: ''; position: absolute; inset-inline-end: -11px; top: -7px; width: 33px; height: 33px; border-radius: 50%; background: var(--text); }\n@keyframes moves { 0%, 8% { width: 30%; } 16%, 24% { width: 44%; } 32%, 40% { width: 58%; } 48%, 60% { width: 72%; } 70%, 80% { width: 58%; } 90%, to { width: 30%; } }\n.t-caps { display: flex; gap: 21px; }\n.t-caps kbd { display: grid; place-items: center; width: 105px; height: 93px; border-radius: 24px; background: var(--raised); box-shadow: inset 0 -5px 0 rgb(0 0 0 / 0.3); font-size: 40.5px; font-weight: 800; animation: pressed 4s infinite; }\n.t-caps kbd:nth-child(2) { animation-name: pressedNext; }\n@keyframes pressedNext { 0%, 7%, 15%, 23%, 31%, 39%, 47%, to { background: var(--raised); color: var(--text); translate: 0 0; } 10%, 26%, 42% { background: var(--light); color: var(--on-light); translate: 0 4.5px; } }\n@keyframes pressed { 0%, 60%, 70%, 80%, 90%, to { background: var(--raised); color: var(--text); translate: 0 0; } 65%, 85% { background: var(--light); color: var(--on-light); translate: 0 4.5px; } }\n.t-room { position: absolute; inset: 51px 135px; border-radius: 27px; background: rgb(0 0 0 / 0.35); overflow: hidden; }\n.t-room b { position: absolute; z-index: 2; inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; border-radius: 18px; background: linear-gradient(135deg, var(--light), oklch(0.5 0.15 calc(var(--hue) + 40))); animation: shrink 4.5s infinite cubic-bezier(0.6, 0, 0.2, 1); }\n@keyframes shrink { 0%, 25% { inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; } 40%, 85% { inset-block-start: 201px; inset-inline-start: 411px; width: 138px; height: 81px; } to { inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; } }\n.t-room i { position: absolute; inset-inline-start: 33px; width: 330px; height: 57px; border-radius: 16.5px; background: rgb(255 255 255 / 0.17); opacity: 0; animation: lines 4.5s infinite; }\n.t-room i:nth-child(2) { top: 39px; }\n.t-room i:nth-child(3) { top: 117px; animation-delay: 0.08s; }\n.t-room i:nth-child(4) { top: 195px; animation-delay: 0.16s; }\n.keys .again { width: 100%; justify-content: center; }\n.keys .again button { min-height: 57px; padding: 0 27px; border-radius: 148.5px; background: var(--raised); color: var(--text); font-weight: 600; }\n.keys .again button:hover { background: var(--lifted); }\n\n@media (max-width: 1290px) {\n  header { grid-template-columns: auto 1fr auto; }\n  nav { justify-content: center; gap: 0; }\n  nav button { padding: 0 18px; }\n  #return { max-width: none; padding: 9px; }\n  #return span { display: none; }\n  :root { --screen: min(calc(100vw - 60px), calc((100vh - 495px) * 16 / 9)); }\n  .tv:not([data-pos='0']) { opacity: 0; pointer-events: none; }\n  .aside #wall { transform: none; opacity: 0.18; }\n  :root { --panel: min(660px, calc(100vw - 60px)); }\n  #panel { inset-inline-start: 30px; }\n  .open:not(.big) #names { padding: 0; }\n  #lyrics { inset-inline-start: 36px; width: calc(100vw - 72px); }\n  #library { grid-template: auto minmax(0, 1fr) / 1fr; gap: 21px; }\n  #lists { grid-template: auto minmax(0, 1fr) / repeat(3, auto); justify-content: start; gap: 0 42px; max-height: 44vh; }\n  #lists > button { font-size: 51px; }\n  #lists > button small { display: none; }\n  #mine { grid-column: 1 / -1; width: calc(100vw - 2 * max(7vw, 36px)); margin-top: 9px; }\n  #songs { align-self: stretch; max-height: none; }\n  .away.started:not(.undocked) #songs { align-self: stretch; max-height: none; padding-inline-end: calc(var(--peek) + 36px); mask: none; }\n  #results li, #results li[aria-selected='true'] { grid-template-columns: 165px 1fr auto; }\n  #results:not(.ideas) li > :last-child { display: none; }\n  #results.ideas { grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); }\n}\n/* In a low window the deck is as narrow as in a narrow one. */\n@media (max-width: 1290px), (max-height: 1140px) {\n  .tools { margin-inline-start: -6px; }\n  .tools button { min-width: 66px; padding-inline: 1.5px; font-size: 17.25px; }\n  .tools { gap: 1.5px; }\n  .transport { gap: 9px; }\n}\n@media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition: none !important; animation: none !important; } }\n\n/* Only what a TV has not, or has in another way. The rest is ui/style.css as it is. */\n#container, #app-background, body > div:not(#selah) { visibility: hidden !important; }\n#selah { position: fixed; z-index: 2147483000; inset: 0; color: var(--text); font: 400 24px/1.45 'Noto Sans Hebrew', sans-serif; text-align: start; user-select: none; } /* YouTube writes on the whole page */\n.win:first-child, [data-do='mini'] { display: none !important; }\n[dir='rtl'] #return { inset-inline-start: 33px; }\n#tv-player { position: absolute; inset: 0; }\n#tv-player video { position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important; margin: 0 !important; object-fit: contain !important; transform: none !important; }\nheader > nav { grid-column: 2; }\nheader > .win:last-of-type { grid-column: 3; }\n[dir='ltr'] header > .win:last-of-type { grid-column: 1; }\n/* Where the remote is, seen from the sofa */\n#app :focus-visible { outline: 4.5px solid var(--text); outline-offset: 6px; }\n#app #query:focus-visible { outline: none; }\n#field:focus-within { outline: 4.5px solid var(--text); outline-offset: 6px; }\n#songs li:focus-visible { outline-offset: -3px; background: rgb(255 255 255 / 0.13); }\n#songs li:focus > span { opacity: 1; }\n#lists > button { border-radius: 21px; }\n/* The TV has an older engine, which knows only this way to hide a scroll bar. */\n#selah ::-webkit-scrollbar { display: none; }\n/* A place that is not seen costs nothing, also while the light of the room changes. */\n:is(#home, #search, #library)[inert] { content-visibility: hidden; transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s, content-visibility 0.4s allow-discrete; }\n" }));
document.body.insertAdjacentHTML('beforeend', trust("<div id=\"selah\" class=\"empty\"><div id=\"veil\" aria-hidden=\"true\"></div>\n<div id=\"splash\" aria-hidden=\"true\"><i></i><i></i></div>\n\n<div id=\"app\">\n  <canvas id=\"light\" width=\"32\" height=\"18\" aria-hidden=\"true\"></canvas>\n  <div id=\"shade\"></div>\n\n  <header>\n    <div class=\"win\">\n      <button type=\"button\" class=\"close\" data-do=\"close\" aria-label=\"סגירה\" title=\"סגירה\"><svg viewBox=\"0 0 24 24\"><path d=\"M5 5l14 14M19 5L5 19\" /></svg></button>\n      <button type=\"button\" data-do=\"maximize\" aria-label=\"הגדלת החלון\" title=\"הגדלת החלון\"><svg viewBox=\"0 0 24 24\"><rect x=\"5\" y=\"5\" width=\"14\" height=\"14\" rx=\"2\" /></svg></button>\n      <button type=\"button\" data-do=\"minimize\" aria-label=\"מזעור\" title=\"מזעור\"><svg viewBox=\"0 0 24 24\"><path d=\"M5 12h14\" /></svg></button>\n    </div>\n    <button type=\"button\" id=\"return\" data-do=\"return\" aria-label=\"חזרה למקום שממנו באת\" title=\"חזרה למקום שממנו באת\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 12h13.500M12.500 5.500 19 12l-6.500 6.500\" /></svg><span dir=\"auto\"></span></button>\n    <nav aria-label=\"מקומות\">\n      <button type=\"button\" data-view=\"home\" aria-current=\"page\">בית</button>\n      <button type=\"button\" data-view=\"now\">מתנגן</button>\n      <button type=\"button\" data-view=\"library\">הספרייה</button>\n      <button type=\"button\" data-view=\"search\" aria-label=\"חיפוש\" title=\"חיפוש\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"11\" cy=\"11\" r=\"6.5\" /><path d=\"M16 16l4.500 4.500\" /></svg></button>\n    </nav>\n    <div class=\"win\">\n      <button type=\"button\" data-do=\"settings\" aria-expanded=\"false\" aria-label=\"הגדרות\" title=\"הגדרות\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 7h9M19 7h1M4 17h1M11 17h9\" /><circle cx=\"16\" cy=\"7\" r=\"2.600\" /><circle cx=\"8\" cy=\"17\" r=\"2.600\" /></svg></button>\n      <button type=\"button\" data-do=\"mini\" aria-label=\"נגן קטן\" title=\"נגן קטן\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"14\" rx=\"2\" /><path d=\"M7 12h5v4H7z\" /></svg></button>\n    </div>\n  </header>\n\n  <section id=\"home\" class=\"view\">\n    <div id=\"hero\">\n      <div id=\"hero-picture\" aria-hidden=\"true\"></div>\n      <div id=\"hero-text\">\n        <small id=\"hero-label\"></small>\n        <h1 id=\"hero-title\" dir=\"auto\"></h1>\n        <p id=\"hero-artist\"></p>\n        <div class=\"row\">\n          <button type=\"button\" id=\"hero-play\" data-do=\"playHero\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M8 5v14l11-7z\" /></svg><span>נגן</span></button>\n          <div id=\"hero-extras\"></div>\n        </div>\n      </div>\n    </div>\n    <div id=\"rows\"></div>\n    <div id=\"offline\"><p>אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב</p><button type=\"button\" data-do=\"againHome\">לנסות שוב</button></div>\n  </section>\n\n  <main id=\"now\" class=\"view\" inert>\n    <div id=\"empty\">\n      <h1>מה שומעים?</h1>\n      <p>פשוט תתחיל להקליד שם של שיר או אמן</p>\n    </div>\n    <div id=\"wall\">\n      <div id=\"halo\"></div>\n      <canvas id=\"floor\" width=\"32\" height=\"18\" aria-hidden=\"true\"></canvas>\n      <div id=\"stage\"></div>\n      <div id=\"subs\" aria-live=\"off\"><div id=\"sub\" hidden><p></p><i></i><i></i><i></i><i></i></div></div>\n      <div id=\"offers\" role=\"group\" aria-label=\"מה אחרי השיר הזה\" inert></div>\n      <output id=\"flash\" aria-hidden=\"true\"></output>\n    </div>\n    <button type=\"button\" id=\"upnext\" title=\"לתור\" hidden><small>השיר הבא</small><b dir=\"auto\"></b></button>\n    <div id=\"lyrics\" aria-label=\"מילים\"><div id=\"lines\"></div></div>\n    <div id=\"about\"><span></span><button type=\"button\" data-do=\"wordsSooner\">להקדים</button><button type=\"button\" data-do=\"wordsLater\">לאחר</button><button type=\"button\" data-do=\"wordsAgain\">לבחור שורה מחדש</button></div>\n    <section id=\"deck\" aria-label=\"מתנגן\">\n      <div id=\"names\">\n        <h1 id=\"title\" dir=\"auto\"></h1>\n        <p id=\"artist\"></p>\n      </div>\n      <div class=\"time\"><span id=\"passed\">0:00</span><input id=\"seek\" class=\"line\" type=\"range\" min=\"0\" step=\"1\" value=\"0\" aria-label=\"מיקום בשיר\"><span id=\"total\">0:00</span></div>\n      <div class=\"controls\">\n        <div class=\"tools\">\n          <button type=\"button\" data-do=\"like\"><svg viewBox=\"0 0 24 24\"><path d=\"M12 20S4 15 4 9.300A4.300 4.300 0 0 1 12 7a4.300 4.300 0 0 1 8 2.300C20 15 12 20 12 20z\" /></svg>אהבתי</button>\n          <button type=\"button\" data-do=\"sing\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 6h16M8 11h12M4 16h9\" /><circle cx=\"17.5\" cy=\"17\" r=\"2.2\" /><path d=\"M19.7 17v-5\" /></svg>מילים</button>\n          <button type=\"button\" data-do=\"subs\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"14\" rx=\"3\" /><path d=\"M7 15h3.500M13.500 15H17M7 11.500h6M16 11.500h1\" /></svg>כתוביות</button>\n          <button type=\"button\" data-do=\"sound\" aria-expanded=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 4v6M6 14v6M12 4v2M12 10v10M18 4v9M18 17v3M4 12h4M10 8h4M16 15h4\" /></svg>צליל</button>\n          <button type=\"button\" data-do=\"big\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"12\" rx=\"2\" /><path d=\"M8 21h8\" /></svg>מסך גדול</button>\n        </div>\n        <div class=\"transport\">\n          <button type=\"button\" data-do=\"back\" aria-label=\"הקודם\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 5.500v13l9-6.500zM16 5.500h2.400v13H16z\" /></svg></button>\n          <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n          <button type=\"button\" data-do=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n        </div>\n        <div class=\"volume\">\n          <button type=\"button\" data-do=\"mute\" aria-label=\"השתקה\" title=\"השתקה\"><svg viewBox=\"0 0 24 24\"><path d=\"M11 5 6.500 9H3v6h3.500L11 19z\" /><path class=\"if-heard\" d=\"M15 9a4.200 4.200 0 0 1 0 6M17.800 6.200a8.200 8.200 0 0 1 0 11.600\" /><path class=\"if-silent\" d=\"M16 9.500l5 5M21 9.500l-5 5\" /></svg></button>\n          <input id=\"volume\" class=\"line\" type=\"range\" min=\"0\" max=\"100\" aria-label=\"עוצמה\">\n          <output id=\"percent\" for=\"volume\"></output>\n        </div>\n      </div>\n    </section>\n    <aside id=\"panel\" aria-labelledby=\"panel-title\">\n      <header><button type=\"button\" class=\"leave\" data-do=\"closePanel\" aria-label=\"חזרה\" title=\"חזרה\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 12h13.500M12.500 5.500 19 12l-6.500 6.500\" /></svg></button><h2 id=\"panel-title\"></h2><button type=\"button\" id=\"help\" data-do=\"keys\" aria-expanded=\"false\" aria-controls=\"keys\" aria-label=\"מקשי קיצור\" title=\"מקשי קיצור\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"2.500\" y=\"6\" width=\"19\" height=\"12\" rx=\"2.500\" /><path d=\"M6.500 10h.01M10 10h.01M14 10h.01M17.500 10h.01M8 14h8\" /></svg></button></header>\n      <section id=\"sound\">\n        <canvas id=\"wave\" aria-hidden=\"true\"></canvas>\n        <div class=\"presets\" id=\"presets\" role=\"group\" aria-label=\"סוג הצליל\"></div>\n        <div>\n          <h3>מנגן דרך</h3>\n          <button type=\"button\" class=\"device\" id=\"device\" aria-expanded=\"false\" aria-controls=\"devices\"><i></i><b dir=\"auto\"></b><span>החלפה</span></button>\n          <div id=\"devices\" hidden></div>\n        </div>\n      </section>\n      <section id=\"settings\">\n        <div class=\"status\" role=\"group\" aria-label=\"מצב האפליקציה\">\n          <button type=\"button\" id=\"status-ads\" data-level=\"unknown\"><i><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 3l7.500 2.800V11c0 4.800-3 8.300-7.500 10-4.500-1.700-7.500-5.200-7.500-10V5.800z\" /></svg></i>פרסומות</button>\n          <button type=\"button\" id=\"status-link\" data-level=\"unknown\"><i><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"5.500\" width=\"18\" height=\"13\" rx=\"4\" /><path d=\"M10.200 9.200v5.600l4.600-2.800z\" /></svg></i>YouTube</button>\n          <button type=\"button\" id=\"status-card\" data-level=\"unknown\"><i><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M11 5 6.500 9H3v6h3.500L11 19zM15 9a4.200 4.200 0 0 1 0 6M17.800 6.200a8.200 8.200 0 0 1 0 11.600\" /></svg></i>סאונד</button>\n        </div>\n        <div id=\"trouble\" role=\"status\" hidden><p></p><button type=\"button\"></button></div>\n        <div class=\"rows\">\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"4\" id=\"orb\" /><path d=\"M12 2.500v2M12 19.500v2M2.500 12h2M19.500 12h2M5.300 5.300l1.400 1.400M17.300 17.300l1.400 1.400M18.700 5.300l-1.400 1.400M6.700 17.300l-1.400 1.400\" /></svg><span>אור נושם</span><input type=\"checkbox\" role=\"switch\" id=\"breathe\"></label>\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M4 6.500l7 5.500-7 5.500zM13 6.500l7 5.500-7 5.500z\" /></svg><span>דילוג אוטומטי</span><input type=\"checkbox\" role=\"switch\" id=\"skipping\"></label>\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"8\" y=\"4\" width=\"13\" height=\"9\" rx=\"2\" /><path d=\"M5 8v6a2 2 0 0 0 2 2h9M2.500 12v5a2 2 0 0 0 2 2H12\" /></svg><span>הצעות בסוף השיר</span><input type=\"checkbox\" role=\"switch\" id=\"offering\"></label>\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"4\" width=\"18\" height=\"16\" rx=\"3\" /><path d=\"M3 15.500h18M14.500 17.800h3\" /></svg><span>ממשיכה ברקע</span><input type=\"checkbox\" role=\"switch\" id=\"running\"></label>\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"12\" rx=\"2\" /><path d=\"M8 21h8\" /></svg><span>איכות</span><div class=\"choices\" id=\"quality\" role=\"group\" aria-label=\"איכות הווידאו\"></div></div>\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"8.500\" /><path d=\"M3.500 12h17M12 3.500c5 5 5 12 0 17M12 3.500c-5 5-5 12 0 17\" /></svg><span>שפה</span><div class=\"choices\" id=\"language\" role=\"group\" aria-label=\"שפה\"></div></div>\n          <div class=\"row\" id=\"account\" hidden><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"8.500\" r=\"4\" /><path d=\"M4.500 20c.8-4 3.700-6 7.500-6s6.700 2 7.500 6\" /></svg><span>חשבון Google<small id=\"account-name\" dir=\"auto\"></small></span><button type=\"button\" id=\"account-do\" data-do=\"account\"></button></div>\n        </div>\n        <ul class=\"numbers\">\n          <li title=\"שירים בלי פרסומות\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 3l7.500 2.800V11c0 4.800-3 8.300-7.500 10-4.500-1.700-7.500-5.200-7.500-10V5.800z\" /></svg><b id=\"count-songs\">0</b></li>\n          <li title=\"זמן שנחסך בדילוגים\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M4 6.500l7 5.500-7 5.500zM13 6.500l7 5.500-7 5.500z\" /></svg><b id=\"count-time\">0:00</b></li>\n          <li title=\"שירים ששמעת\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"8.500\" /><path d=\"M12 7.500V12l3 2\" /></svg><b id=\"heard-count\"></b><button type=\"button\" data-do=\"forget\" aria-label=\"ניקוי הרשימה\" title=\"ניקוי הרשימה\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 7h14M10 7V4.500h4V7M7 7l.8 12.500h8.400L17 7M10.500 11v5M13.500 11v5\" /></svg></button></li>\n        </ul>\n        <ul class=\"keys\" id=\"keys\" hidden><li><kbd>רווח</kbd>עצירה</li><li><kbd id=\"key-next\"></kbd>קדימה בשיר</li><li><kbd id=\"key-back\"></kbd>אחורה בשיר</li><li><kbd dir=\"ltr\">↑ ↓</kbd>עוצמה</li><li><kbd>Backspace</kbd>חזרה</li><li><kbd>גלגלת</kbd>שיר אחר</li><li><kbd dir=\"ltr\">Shift + ← →</kbd>שיר אחר</li><li><kbd>גלגלת על הכתוביות</kbd>הגודל שלהן</li><li><kbd id=\"key-type\"></kbd>חיפוש</li><li><kbd dir=\"ltr\">Shift + Enter</kbd>מהחיפוש לתור</li><li class=\"again\"><button type=\"button\" data-do=\"tips\">סיור קצר</button></li><li class=\"credits\" dir=\"ltr\">SponsorBlock · LRCLIB · uBlock Origin · Electron</li></ul>\n      </section>\n    </aside>\n  </main>\n\n  <div id=\"dock\">\n    <button type=\"button\" class=\"peek\" data-do=\"openSong\" aria-label=\"לשיר שמתנגן\" title=\"לשיר שמתנגן\"></button>\n    <button type=\"button\" class=\"leave\" data-do=\"closeDock\" aria-label=\"לעצור ולסגור\" title=\"לעצור ולסגור\"><svg viewBox=\"0 0 24 24\"><path d=\"M6.500 6.500l11 11M17.500 6.500l-11 11\" /></svg></button>\n    <p><b id=\"dock-title\" dir=\"auto\"></b><small id=\"dock-artist\"></small></p>\n    <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n    <button type=\"button\" data-do=\"next\" class=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n  </div>\n\n  <section id=\"search\" class=\"view\" inert>\n    <label id=\"field\"><svg viewBox=\"0 0 24 24\"><circle cx=\"11\" cy=\"11\" r=\"6.5\" /><path d=\"M16 16l4.5 4.5\" /></svg><input id=\"query\" type=\"text\" placeholder=\"מה שומעים?\" autocomplete=\"off\" spellcheck=\"false\" aria-label=\"חיפוש\" dir=\"auto\"></label>\n    <ul id=\"results\" role=\"listbox\" aria-label=\"תוצאות\"></ul>\n  </section>\n\n  <section id=\"library\" class=\"view\" inert>\n    <div id=\"lists\"></div>\n    <ul id=\"songs\"></ul>\n  </section>\n\n  <div id=\"tip\" role=\"status\" hidden></div>\n  <div id=\"tour\" role=\"dialog\" aria-label=\"סיור קצר\" hidden></div>\n  <div id=\"toast\" role=\"status\" hidden></div>\n  <div id=\"lost\" role=\"status\" hidden><span>כרטיס הקול התנתק. ממשיכים כשהוא חוזר</span><button type=\"button\" data-do=\"otherDevice\">לבחור אחר</button></div>\n\n  <div id=\"small\">\n    <div class=\"row\">\n      <button type=\"button\" data-do=\"mini\" aria-label=\"חזרה למסך המלא\" title=\"חזרה למסך המלא\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5\" /></svg></button>\n      <button type=\"button\" data-do=\"close\" aria-label=\"סגירה\" title=\"סגירה\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 6l12 12M18 6L6 18\" /></svg></button>\n    </div>\n    <div class=\"row\">\n      <p><b id=\"small-title\" dir=\"auto\"></b><small id=\"small-artist\"></small></p>\n      <div class=\"row\">\n        <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n        <button type=\"button\" data-do=\"next\" class=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n      </div>\n    </div>\n  </div>\n</div>\n\n</div>"));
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
  'סלה': 'Selah',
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
  'ממשיכה ברקע': 'Keep running',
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
  const all = [...known.values()];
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
  const { lists: found, key } = ideasWait;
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
  const ideas = saved.ideas.songs.slice(0, Math.max(1, Math.floor(Math.min(12, saved.ideas.songs.length) / row)) * row);
  const lately = saved.recent.slice(0, row);
  found = [...ideas, ...lately];
  picked = 0;
  const cards = (songs, from) =>
    songs.map((song, i) => {
      const card = h('li', { role: 'option', 'aria-selected': from + i === 0 }, cover(song.id), songText(names(song)), extras(song, ['next', 'add']));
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
  remove: { label: 'להוריד מהתור', path: '<path d="M6.500 6.500l11 11M17.500 6.500l-11 11" />', run: removeSong },
};
const drawing = (path) => `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
function extras(song, kinds) {
  return h('div', { className: 'extras' }, ...kinds.map((kind) => {
    const { label, path, run } = EXTRAS[kind];
    const button = h('button', { type: 'button', title: t(label), 'aria-label': t(label) });
    button.selahHtml = drawing(path);
    button.addEventListener('mousedown', (event) => event.preventDefault()); // the search field keeps the keyboard
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      run(song);
      button.selahHtml = drawing('<path d="m5 12.500 4.500 4.500L19 7.500" />');
      setTimeout(() => (button.selahHtml = drawing(path)), 1500);
    });
    return button;
  }));
}

// --- Dragging a song to another place in the queue ---

let dragged = null;
let wasDragged = false; // the click at the end of a drag is not a click
function canDrag(row) {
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
      takeOrder(list, row);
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
const playlistOf = (id) => playlists.find((list) => list.id === id);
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
    h('div', {}, h('b', { dir: 'auto' }, name), h('span', {}, `${songCount(songs.length)} · ${time}`)),
    h('div', { className: 'do' },
      ...(songs.length ? [
        button('לנגן הכול', '<path class="solid" d="M8 5v14l11-7z" />', () => start(songs), 'main'),
        button('לערבב', '<path d="M3 7h3.500c5.500 0 5.500 10 11 10H21M3 17h3.500c1.800 0 3-1 4-2.300M13.500 9.300c1-1.300 2.200-2.300 4-2.300H21M18.500 4.500 21 7l-2.500 2.500M18.500 14.500 21 17l-2.500 2.500" />', () => start(shuffled(songs))),
      ] : []),
      ...(list ? [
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
  add.append(t('ייבוא מ־YouTube'));
  add.addEventListener('click', () => {
    isPasting = true;
    showLibrary(true);
  });
  const rows = playlists.map((list) => {
    const first = list.songs?.[0]?.id ?? list.cover;
    const count = list.songs?.length ?? list.count;
    const button = h('button', { type: 'button', 'aria-pressed': list.id === shownList },
      h('i', {}, first ? h('img', { alt: '', draggable: false, loading: 'lazy', src: `https://i.ytimg.com/vi/${first}/mqdefault.jpg` }) : note()),
      h('b', { dir: 'auto' }, nameOf(list)), h('small', {}, coming.has(list.id) ? '…' : count === undefined ? '' : count.toLocaleString('en')));
    button.addEventListener('click', () => {
      shownList = list.id;
      showLibrary();
    });
    return h('li', {}, button);
  });
  return h('section', { id: 'mine' }, h('header', {}, h('h2', {}, t('הפלייליסטים שלי')), isPasting ? pasteField() : add), h('ul', {}, ...rows));
}
document.addEventListener('paste', (event) => {
  if (event.target.closest?.('input')) return;
  const id = playlistIn(event.clipboardData.getData('text'));
  if (id) importPlaylist(id);
});

;
// The home of the room: everything there is to play, in rows. One large picture shows the
// song that is pointed at.

const HOUR = 60 * 60_000;
const LONG = 8 * 60; // from here on, a video is something to go on with later
const ROWS = [
  { key: 'continue', title: () => t('להמשיך מאיפה שעצרת'), songs: unfinished, least: 1 },
  { key: 'you', title: () => t('בשבילך'), songs: () => (saved.ideas.key ? saved.ideas.songs : []) },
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
const lastHeard = () => saved.recent.find(({ id, length }) => saved.heard[id] && length < LONG);
function askForNew() {
  const artists = [...new Set([...seeds(), ...saved.recent.slice(0, 12)].map((song) => names(song).artist))].slice(0, 5);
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
    if (!element.querySelector('.extras')) element.append(extras(song, ['next', 'add'])); // only where they are needed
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
  byId('hero-extras').replaceChildren(extras(song, ['next', 'add']));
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
  if (HAS_TIPS && !saved.recent.length && !saved.tips.includes('tour')) setTimeout(() => tourAt < 0 && view === 'home' && openTour(), 2200); // after the lights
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
  queue: [], index: 0, time: 0, liked: [], recent: [], volume: 70, preset: 'flat', device: '', sing: false, language: 'he', keepsRunning: true, knowsTray: false,
  quality: 1080, subs: false, subsPlace: null, subsSize: 1, breathe: true, skipping: true, offers: true, stats: { songs: 0, seconds: 0 },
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
byId('stage').append(player);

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
  if (id !== queue.at(-1)?.id) return;
  queue = [...queue, ...freshOf(songs).map(slim)];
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
  const spots = [...document.querySelectorAll('#results, #songs, #rows, #rows ul')]
    .filter(({ scrollTop, scrollLeft }) => scrollTop || scrollLeft)
    .map((list) => [list, list.scrollTop, list.scrollLeft]);
  origin = { view, spots };
  showReturn();
}
function showReturn() {
  const playlist = origin.view === 'library' && playlistOf(shownList);
  const name = playlist ? nameOf(playlist) : t({ home: 'בית', library: 'הספרייה', search: 'חיפוש' }[origin.view]);
  byId('return').lastElementChild.textContent = (origin.view === 'search' && byId('query').value.trim()) || name;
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
    byId('query').focus();
    byId('query').select();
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

function ask() {
  const text = byId('query').value.trim();
  clearTimeout(askTimer);
  playWhenFound = false;
  if (playlistIn(text)) {
    byId('query').value = '';
    showRecent();
    return importPlaylist(playlistIn(text));
  }
  if (!text) return showRecent();
  askTimer = setTimeout(() => {
    asked = text;
    answered = false;
    order('search', { text });
    // Once more if nothing came back at all.
    askTimer = setTimeout(() => asked === text && !answered && order('search', { text }), 5000);
  }, 260);
}
function showRecent() {
  showIdeas();
  askForIdeas();
}
function showResults({ text, songs, purpose }) {
  if (purpose === 'ideas') return takeIdeas(songs);
  if (text !== asked || (answered && (!songs || found.length))) return; // a late good answer still counts
  if (!songs && !answered) askTimer = setTimeout(() => order('search', { text }), 1500);
  answered = true;
  showFound(songs ?? [], songs ? t('לא מצאתי כלום על ״{0}״', text) : t('אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב'));
  if (playWhenFound && found.length) choose(0);
}
function showFound(songs, hint) {
  found = songs;
  picked = 0;
  byId('results').className = '';
  byId('results').scrollTop = 0;
  byId('results').replaceChildren(
    ...found.map((song, i) => {
      const row = h('li', { role: 'option' }, cover(song.id), songText(names(song)), extras(song, ['next', 'add']), h('span', {}, clock(song.length)));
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
    sign.selahHtml = isPlaying ? '<b></b><b></b><b></b>' : drawing('<path d="M8.500 5.500v13l10-6.500z" />');
    row.lastChild.replaceWith(isPicked || isPlaying ? sign : h('span', {}, clock(found[at].length)));
  });
}
function choose(i) {
  if (!found[i]) return;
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
  if (playlist && Date.now() - playlist.at > STALE) updatePlaylist(playlist);
  const { songs, hint } = playlist
    ? { songs: playlist.songs ?? [], hint: t(playlist.songs ? 'אין בפלייליסט הזה שירים שאפשר לנגן' : 'מביא את השירים…') }
    : all[shownList];
  const isQueue = shownList === QUEUE;
  const rows = songs.map((song, i) => {
    const kinds = !isQueue ? ['next', 'add'] : i ? ['next', 'remove'] : ['remove'];
    const row = h('li', { 'data-id': song.id }, smallCover(song.id), songText(names(song)), extras(song, kinds), h('span', {}, clock(song.length)));
    row.addEventListener('click', () => {
      if (wasDragged) return;
      if (isQueue) playFromQueue(song);
      else playList(songs, i);
      goTo('now');
    });
    if (isQueue) canDrag(row);
    return row;
  });
  const mine = isQueue ? songs.filter(isMine).length : 0;
  if (mine) {
    if (mine < rows.length) rows.splice(mine, 0, h('li', { className: 'title', 'data-part': 'rest' }, t('ואחר כך, מההמלצות')));
    rows.unshift(h('li', { className: 'title' }, t('בחרת')));
  }
  if (playlist || (shownList === 0 && songs.length > 1)) rows.unshift(listBar(playlist ? nameOf(playlist) : all[0].name, songs, playlist));
  byId('songs').classList.toggle('queue', isQueue);
  byId('songs').replaceChildren(...rows, ...(songs.length ? [] : [h('li', { id: 'hint' }, hint)]));
  byId('songs').scrollTop = place;
}
const isLiked = () => saved.liked.some(({ id }) => id === current()?.id);
const showLike = () => document.querySelector('[data-do=like]').setAttribute('aria-pressed', isLiked());
function like() {
  const song = slim(current());
  save({ liked: isLiked() ? saved.liked.filter(({ id }) => id !== song.id) : [song, ...saved.liked] });
  showLike();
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
  const words = { name: t('סלה'), play: t('נגן'), pause: t('עצירה'), next: t('הבא'), back: t('הקודם'), open: t('פתיחה'), quit: t('יציאה') };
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
  byId('running').checked = saved.keepsRunning;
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
byId('running').addEventListener('change', ({ target }) => {
  save({ keepsRunning: target.checked });
  updateTray();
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
  openSong: () => goTo('now'),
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
  setTimeout(() => document.activeElement !== byId('query') && document.activeElement?.blur());
});
byId('upnext').addEventListener('click', () => {
  shownList = QUEUE;
  goTo('library');
});

// Backspace and the button on the side of the mouse
function stepOut() {
  if (panel) leavePanel();
  else if (isBig()) setBig(false);
  else if (view === 'now' && !isMini()) goBack();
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
  if (key === 'Escape') {
    if (isMini()) return setMini(false);
    if (isBig()) return setBig(false);
    if (panel) return leavePanel();
    return view === 'now' ? setSing(false) : goTo('now');
  }
  if (view === 'search') {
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
      if (event.shiftKey) return isAnswer && found[picked] && addSong(found[picked], true);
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

byId('splash').addEventListener('animationend', ({ target }) => target.id === 'splash' && target.remove());

state = { ...state, time: saved.time, length: current()?.length ?? 0 };
setLanguage(saved.language);
setSing(saved.sing);
canHoldSubs();
setSubs(saved.subs);
setVolume(saved.volume, true);
byId('panel').inert = true;
goTo('home');
showPresets();
showDevices();
showSong();
startStatus();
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
const typing = () => document.activeElement === byId('query') || document.activeElement?.matches?.('#mine input');
const focused = () => (document.activeElement && document.activeElement !== document.body && document.activeElement.closest('#app') ? document.activeElement : null);

const isSeen = (element) => {
  if (element.disabled || element.closest('[inert], [hidden]')) return false;
  const { width, height } = element.getBoundingClientRect();
  return width > 0 && height > 0 && getComputedStyle(element).visibility !== 'hidden';
};
const STOPS = 'button, input[type="checkbox"], #mine input, #songs li[data-id]';
function stops() {
  const places = panel ? ['#panel'] : ['#toast', '#lost', 'nav', 'header > .win:last-of-type', '#return', '#dock', `#${view}`];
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
  if (!at) return focusOn(panel ? stops()[0] : null);
  // In a list the neighbour is known, however long it is.
  const row = at.closest('#songs li[data-id]');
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
    const step = isIdeas() ? inRow() : 1;
    const isAcross = way === 'left' || way === 'right';
    if (key === 'Enter') return found.length && choose(picked);
    if (way === 'up' && picked < step) return byId('query').focus();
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
    if (way === 'down' || (key === 'Enter' && view === 'search')) {
      if (key === 'Enter' && !answered) playWhenFound = false;
      document.activeElement.blur();
      return view === 'library' && focusOn(document.querySelector('#mine li button') ?? document.querySelector('#songs li[data-id]'));
    }
    if (way === 'up') {
      document.activeElement.blur();
      return toTabs();
    }
    return false; // the letters belong to the field
  }
  const at = focused();
  if (key === 'Enter' && at) return at.click();
  if (way && (at || panel)) {
    // Down from the tabs goes back into the place itself.
    if (at?.closest('nav, header > .win, #return') && way === 'down' && !panel) {
      at.blur();
      if (view === 'search') return byId('query').focus();
      return view === 'library' ? PLACES.library() : view === 'now' ? PLACES.now('ArrowDown', 'down') : undefined;
    }
    // Up and down out of the buttons under the song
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
  if (typing()) return document.activeElement.blur();
  if (panel) return leavePanel();
  if (isBig()) return setBig(false);
  if (view === 'now') {
    goBack();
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